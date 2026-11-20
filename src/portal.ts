import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createAccessStore } from './access.ts';
import type { Credentials } from './access.ts';
import { prepareCatalog, retailCatalog, selectCatalogVariant, stockCatalog } from './catalog.ts';
import type { CatalogEntry, CatalogItem, CatalogVariantItem } from './catalog.ts';
import { RequestError } from './errors.ts';
import { createExchange } from './exchange.ts';
import type { ExchangeOptions } from './exchange.ts';
import { createCatalogStore } from './catalog-store.ts';
import type { CatalogStore } from './catalog-store.ts';
import { accessPage, catalogPage, errorPage, loginPage, productPage } from './pages.ts';

export interface PortalOptions {
  databasePath?: string;
  admin?: Credentials;
  catalog?: readonly CatalogEntry[];
  publicOrigin?: string;
  exchange?: ExchangeOptions;
  catalogStore?: CatalogStore;
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

function sendHtml(response: ServerResponse, status: number, html: string) {
  response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(html);
}

function redirect(response: ServerResponse, destination: string) {
  response.writeHead(303, { Location: destination, 'Cache-Control': 'no-store' }).end();
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 16_384) throw new RequestError(413, 'Слишком большой запрос');
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const contentType = request.headers['content-type']?.split(';')[0];
  if (contentType === 'application/x-www-form-urlencoded') return Object.fromEntries(new URLSearchParams(text));
  if (contentType !== 'application/json') throw new RequestError(415, 'Неподдерживаемый формат запроса');
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new RequestError(400, 'Неверный JSON'); }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new RequestError(400, 'Неверный запрос');
  return body as Record<string, unknown>;
}

export async function createPortal(options: PortalOptions = {}) {
  const publicOrigin = options.publicOrigin ? new URL(options.publicOrigin).origin : null;
  if (publicOrigin && !/^https?:\/\//.test(publicOrigin)) throw new Error('PUBLIC_ORIGIN должен быть HTTP(S)-адресом');
  const secureCookie = publicOrigin?.startsWith('https://') ? '; Secure' : '';
  const access = await createAccessStore(options.databasePath ?? ':memory:', options.admin);
  const catalogStore = options.catalogStore ?? createCatalogStore(options.databasePath ?? ':memory:', prepareCatalog(options.catalog ?? []));
  let exchange: ReturnType<typeof createExchange> | null;
  try {
    exchange = options.exchange ? createExchange(options.exchange, catalogStore) : null;
  } catch (error) {
    access.close();
    if (!options.catalogStore) catalogStore.close();
    throw error;
  }
  const styles = await readFile(new URL('./styles.css', import.meta.url), 'utf8');
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();
  const server = createServer((request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    // no-referrer превращает Origin браузерной POST-формы в null, ломая проверку своего источника.
    response.setHeader('Referrer-Policy', 'same-origin');
    void handle(request, response).catch(error => {
      const status = error instanceof RequestError ? error.status : 400;
      const message = error instanceof RequestError ? error.message : 'Неверный запрос';
      if (request.url?.startsWith('/api/')) sendJson(response, status, { error: message });
      else sendHtml(response, status, errorPage(message));
    });
  });
  server.once('close', () => {
    access.close();
    if (!options.catalogStore) catalogStore.close();
  });
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname;
    if (path === '/1c_exchange.php') {
      if (exchange) return exchange(request, response, url);
      response.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('failure\nОбмен не настроен\n');
      return;
    }
    if (request.method === 'POST') {
      const address = server.address();
      const expectedOrigin = publicOrigin ?? (address && typeof address !== 'string' ? `http://127.0.0.1:${address.port}` : null);
      if (!expectedOrigin || request.headers.origin !== expectedOrigin) throw new RequestError(403, 'Запрос должен исходить со страницы портала');
    }
    if (path === '/styles.css' && request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }).end(styles);
      return;
    }
    if (path === '/login' && request.method === 'GET') return sendHtml(response, 200, loginPage());
    if ((path === '/api/login' || path === '/login') && request.method === 'POST') {
      const body = await readBody(request);
      if (typeof body.login !== 'string' || typeof body.password !== 'string' || body.password.length > 256) {
        return sendJson(response, 400, { error: 'Укажите логин и пароль' });
      }
      const now = Date.now();
      for (const [key, value] of loginAttempts) if (value.resetAt <= now) loginAttempts.delete(key);
      const address = request.socket.remoteAddress ?? 'unknown';
      const attempts = loginAttempts.get(address) ?? { count: 0, resetAt: now + 15 * 60 * 1000 };
      if (attempts.count >= 10 || loginAttempts.size >= 4096 && !loginAttempts.has(address)) {
        response.setHeader('Retry-After', Math.ceil((attempts.resetAt - now) / 1000));
        throw new RequestError(429, 'Слишком много попыток входа. Повторите позже.');
      }
      attempts.count++;
      loginAttempts.set(address, attempts);
      const token = await access.login({ login: body.login, password: body.password });
      if (!token) throw new RequestError(401, 'Неверный логин или пароль');
      loginAttempts.delete(address);
      response.setHeader('Set-Cookie', `portal_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secureCookie}`);
      if (path === '/login') return redirect(response, access.userForSession(token)?.role === 'staff' ? '/access' : '/catalog');
      return sendJson(response, 200, { ok: true });
    }
    const token = request.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith('portal_session='))?.slice(15);
    const user = token ? access.userForSession(token) : null;
    if (!user) return path.startsWith('/api/') ? sendJson(response, 401, { error: 'Требуется вход' }) : redirect(response, '/login');
    if (path === '/') return redirect(response, user.role === 'staff' ? '/access' : '/catalog');
    if ((path === '/logout' || path === '/api/logout') && request.method === 'POST') {
      access.logout(token!);
      response.setHeader('Set-Cookie', `portal_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookie}`);
      return path === '/logout' ? redirect(response, '/login') : sendJson(response, 200, { ok: true });
    }
    if (path === '/api/session') return sendJson(response, 200, { user, counterparty: access.counterpartyForUser(user) });
    if (path.startsWith('/api/catalog-images/')) {
      access.catalogContext(user);
      if (request.method !== 'GET') throw new RequestError(405, 'Метод не поддерживается');
      const id = path.slice('/api/catalog-images/'.length);
      const image = /^[a-f0-9]{64}$/.test(id) ? catalogStore.readImage(id) : null;
      if (!image) throw new RequestError(404, 'Изображение не найдено');
      response.writeHead(200, { 'Content-Type': image.contentType, 'Cache-Control': 'no-store' });
      response.end(image.data);
      return;
    }
    const resourcePath = path.replace(/^\/api(?=\/)/, '');
    if (resourcePath === '/access' || resourcePath.startsWith('/access/')) {
      if (user.role !== 'staff') throw new RequestError(403, 'Требуются права сотрудника');
      if (resourcePath === '/access' && request.method === 'GET') {
        const directory = access.directory();
        return path.startsWith('/api/') ? sendJson(response, 200, directory) : sendHtml(response, 200, accessPage(directory, user));
      }
      if (request.method !== 'POST') throw new RequestError(405, 'Метод не поддерживается');
      const body = await readBody(request);
      const mutation = (status: number, value: unknown) => path.startsWith('/api/') ? sendJson(response, status, value) : redirect(response, '/access');
      if (resourcePath === '/access/counterparties') {
        const verified = path.startsWith('/api/') ? body.verified : body.verified === 'on';
        if (typeof body.name !== 'string' || typeof verified !== 'boolean') throw new RequestError(400, 'Укажите название и результат проверки контрагента');
        return mutation(201, { counterparty: access.addCounterparty(body.name, verified) });
      }
      if (resourcePath === '/access/users') {
        if (typeof body.login !== 'string' || typeof body.password !== 'string' || typeof body.counterpartyId !== 'string') throw new RequestError(400, 'Укажите логин, пароль и контрагента');
        return mutation(201, { user: await access.addUser({ login: body.login, password: body.password }, body.counterpartyId) });
      }
      const verification = resourcePath.match(/^\/access\/counterparties\/([^/]+)\/verify$/);
      if (verification?.[1]) {
        access.verifyCounterparty(verification[1]);
        return mutation(200, { ok: true });
      }
      const change = resourcePath.match(/^\/access\/users\/([^/]+)\/(grant|revoke)$/);
      if (change?.[1]) {
        if (change[2] === 'grant') access.grant(change[1]);
        else access.revoke(change[1]);
        return mutation(200, { ok: true });
      }
    }
    if ((resourcePath === '/catalog' || resourcePath.startsWith('/catalog/')) && request.method === 'GET') {
      const counterparty = access.catalogContext(user);
      const pricing = catalogStore.readPricing();
      const stock = catalogStore.readStock();
      const catalog = stockCatalog(retailCatalog(catalogStore.read(), pricing), stock);
      const publishedVariants = catalogStore.readVariants();
      const isApi = path.startsWith('/api/');
      if (resourcePath === '/catalog') {
        return isApi ? sendJson(response, 200, { counterparty, items: catalog }) : sendHtml(response, 200, catalogPage(catalog, counterparty, user, publishedVariants));
      }
      const match = resourcePath.match(/^\/catalog\/([^/]+)(?:\/variants\/([^/]+))?$/);
      if (!match) throw new RequestError(404, 'Товар не найден');
      const productId = decodeURIComponent(match[1]!);
      const product = catalog.find(entry => entry.productId === productId);
      if (!product) throw new RequestError(404, 'Товар не найден');
      const variants = publishedVariants.filter(variant => variant.productId === productId);
      let item: CatalogItem | CatalogVariantItem = product;
      if (match[2]) {
        const variantId = decodeURIComponent(match[2]);
        const matches = variants.filter(variant => variant.variantId === variantId);
        if (matches.length !== 1) throw new RequestError(404, 'Вариант товара не найден');
        item = stockCatalog(retailCatalog([selectCatalogVariant(product, matches[0]!)], pricing), stock)[0]!;
      }
      const choices = variants.map(({ variantId, name, unit }) => ({ variantId, name, unit }));
      return isApi ? sendJson(response, 200, { counterparty, item, variants: choices })
        : sendHtml(response, 200, productPage(item, counterparty, user, choices));
    }
    return sendJson(response, 404, { error: 'Страница не найдена' });
  }
  return server;
}
