import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Credentials } from './access.ts';
import { RequestError } from './errors.ts';
import { parseCommerceMl } from './commerceml.ts';
import type { CommerceMlImport } from './commerceml.ts';
import type { CatalogStore } from './catalog-store.ts';

export interface ExchangeOptions {
  credentials: Credentials;
}

const sessionLifetime = 15 * 60 * 1000;
const fileLimit = 1024 * 1024;
// Фактический комплект: 164 файла, около 65 МиБ. Лимит общий для всех сеансов.
const uploadLimit = 128 * 1024 * 1024;
const hash = (value: string) => createHash('sha256').update(value).digest();

interface ExchangeSession {
  expiresAt: number;
  initialized: boolean;
  busy: boolean;
  bytes: number;
  files: Map<string, { parts: Buffer[]; parsed?: CommerceMlImport; imported: boolean }>;
}

function reply(response: ServerResponse, status: number, text: string) {
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(text + '\n');
}

export function createExchange(options: ExchangeOptions, catalog: CatalogStore) {
  const { login, password } = options.credentials;
  if (!login || login.includes(':') || password.length < 12 || password.length > 256) {
    throw new Error('Для обмена задайте отдельный логин и пароль длиной от 12 до 256 символов');
  }
  const expectedCredentials = hash(Buffer.from(`${login}:${password}`).toString('base64'));
  const sessions = new Map<string, ExchangeSession>();
  let bufferedBytes = 0;
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();

  return async function handleExchange(request: IncomingMessage, response: ServerResponse, url: URL) {
    try {
      if (url.searchParams.get('type') !== 'catalog') throw new RequestError(400, 'Поддерживается только обмен каталогом');
      const mode = url.searchParams.get('mode');
      if (request.method !== (mode === 'file' ? 'POST' : 'GET')) throw new RequestError(405, 'Метод не поддерживается');
      const now = Date.now();
      for (const [token, session] of sessions) {
        if (session.expiresAt <= now && !session.busy) {
          bufferedBytes -= session.bytes;
          sessions.delete(token);
        }
      }
      if (mode === 'checkauth') {
        for (const [address, attempts] of loginAttempts) if (attempts.resetAt <= now) loginAttempts.delete(address);
        const address = request.socket.remoteAddress ?? 'unknown';
        const attempts = loginAttempts.get(address) ?? { count: 0, resetAt: now + sessionLifetime };
        if (attempts.count >= 10 || loginAttempts.size >= 4096 && !loginAttempts.has(address)) {
          response.setHeader('Retry-After', Math.ceil((attempts.resetAt - now) / 1000));
          throw new RequestError(429, 'Слишком много попыток авторизации обмена');
        }
        const credentials = request.headers.authorization?.match(/^Basic +([^\s]+)$/i)?.[1] ?? '';
        if (!timingSafeEqual(hash(credentials), expectedCredentials)) {
          attempts.count++;
          loginAttempts.set(address, attempts);
          response.setHeader('WWW-Authenticate', 'Basic realm="CommerceML", charset="UTF-8"');
          throw new RequestError(401, 'Неверные учётные данные обмена');
        }
        loginAttempts.delete(address);
        if (sessions.size >= 8) throw new RequestError(429, 'Слишком много сеансов обмена');
        const token = randomBytes(32).toString('hex');
        sessions.set(hash(token).toString('hex'), {
          expiresAt: now + sessionLifetime, initialized: false, busy: false, bytes: 0, files: new Map(),
        });
        return reply(response, 200, `success\nunf_exchange\n${token}`);
      }
      const cookie = request.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith('unf_exchange='))?.slice(13);
      const session = cookie ? sessions.get(hash(cookie).toString('hex')) : undefined;
      if (!session) throw new RequestError(401, 'Требуется сеанс обмена');
      if (session.busy) throw new RequestError(409, 'Предыдущий запрос сеанса ещё выполняется');
      if (mode === 'init') {
        session.initialized = true;
        bufferedBytes -= session.bytes;
        session.bytes = 0;
        session.files.clear();
        return reply(response, 200, `zip=no\nfile_limit=${fileLimit}`);
      }
      if (mode !== 'file' && mode !== 'import') throw new RequestError(400, 'Неизвестный этап обмена');
      if (!session.initialized) throw new RequestError(409, 'Сначала выполните init');
      const filename = url.searchParams.get('filename');
      if (!filename || filename.length > 240 || !/^[\p{L}\p{N}_.\-/]+$/u.test(filename)
        || filename.split('/').some(part => !part || part === '.' || part === '..')) {
        throw new RequestError(400, 'Недопустимое имя файла обмена');
      }
      if (mode === 'file') {
        if (session.files.get(filename)?.parsed) throw new RequestError(409, 'Обработка файла уже начата; для новой загрузки выполните init');
        if (!session.files.has(filename) && session.files.size >= 1024) throw new RequestError(413, 'Слишком много файлов в сеансе');
        session.busy = true;
        let reservedBytes = 0;
        try {
          const chunks: Buffer[] = [];
          let bytes = 0;
          for await (const chunk of request) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buffer.length;
            if (bytes > fileLimit || bufferedBytes + buffer.length > uploadLimit) {
              throw new RequestError(413, 'Превышен размер части файла или общий объём загрузок');
            }
            bufferedBytes += buffer.length;
            reservedBytes += buffer.length;
            chunks.push(buffer);
          }
          if (bytes === 0) throw new RequestError(400, 'Пустая часть файла');
          if (session.expiresAt <= Date.now()) throw new RequestError(401, 'Сеанс обмена истёк');
          const file = session.files.get(filename) ?? { parts: [], imported: false };
          file.parts.push(Buffer.concat(chunks));
          session.files.set(filename, file);
          session.bytes += bytes;
          reservedBytes = 0;
          return reply(response, 200, 'success');
        } finally {
          bufferedBytes -= reservedBytes;
          session.busy = false;
        }
      }
      const file = session.files.get(filename);
      if (!file) throw new RequestError(404, 'Файл обмена не получен');
      if (file.imported) return reply(response, 200, 'success');
      if (!file.parsed) {
        file.parsed = parseCommerceMl(Buffer.concat(file.parts));
        return reply(response, 200, 'progress\nXML проверен; следующий запрос завершит обработку');
      }
      const images = new Map<string, Uint8Array>();
      const entries = file.parsed.kind === 'catalog' ? file.parsed.products : file.parsed.variants;
      for (const entry of entries) {
        for (const path of entry.imagePaths ?? []) {
          const image = session.files.get(path);
          if (image && !images.has(path)) images.set(path, Buffer.concat(image.parts));
        }
      }
      catalog.publish(file.parsed, images);
      file.imported = true;
      return reply(response, 200, 'success');
    } catch (error) {
      reply(response, error instanceof RequestError ? error.status : 500,
        `failure\n${error instanceof RequestError ? error.message : 'Ошибка обработки обмена'}`);
    }
  };
}
