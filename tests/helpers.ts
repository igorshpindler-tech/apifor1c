import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import { createPortal } from '../src/portal.ts';
import type { PortalOptions } from '../src/portal.ts';

export const staffCredentials = { login: 'operator', password: 'test-only-strong-password' };
export const portalPassword = 'test-only-partner-password';
export const preparedCatalog = [
  { productId: 'fastener-01', variantId: null, name: 'Крепёж оцинкованный', unit: { id: 'piece', name: 'шт.' } },
  { productId: 'cable-02', variantId: null, name: 'Кабель монтажный', unit: { id: 'meter', name: 'м' } },
];

export async function startPortal(t: TestContext, options: PortalOptions = {}) {
  const server = await createPortal({ admin: staffCredentials, catalog: preparedCatalog, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const stop = () => new Promise<void>((resolve) => server.close(() => resolve()));
  t.after(stop);
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    stop,
    request(path: string, options: RequestInit = {}) {
      return fetch(origin + path, {
        ...options,
        redirect: 'manual',
        headers: { Origin: origin, ...options.headers },
      });
    },
  };
}

export function json(body: unknown, cookie = ''): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
  };
}

export function form(body: Record<string, string>, cookie = ''): RequestInit {
  return {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: new URLSearchParams(body).toString(),
  };
}

export function sessionCookie(response: Response) {
  const value = response.headers.get('set-cookie')?.split(';')[0];
  assert.ok(value, 'После входа сервер выдаёт cookie сеанса');
  return value;
}

export type TestPortal = Awaited<ReturnType<typeof startPortal>>;

export async function loginAs(app: TestPortal, credentials = staffCredentials) {
  const response = await app.request('/api/login', json(credentials));
  assert.equal(response.status, 200);
  return sessionCookie(response);
}

export async function addCounterparty(app: TestPortal, staff: string, name: string, verified = true) {
  const response = await app.request('/api/access/counterparties', json({ name, verified }, staff));
  assert.equal(response.status, 201);
  return (await response.json()).counterparty.id as string;
}

export async function addUser(app: TestPortal, staff: string, login: string, counterpartyId: string) {
  const response = await app.request('/api/access/users', json({ login, password: portalPassword, counterpartyId }, staff));
  assert.equal(response.status, 201);
  return (await response.json()).user.id as string;
}
