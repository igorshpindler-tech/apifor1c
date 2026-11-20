import assert from 'node:assert/strict';
import { test } from 'node:test';
import { json, sessionCookie, staffCredentials, startPortal } from './helpers.ts';

test('Сотрудник входит и получает свой контекст без секретов', async (t) => {
  const app = await startPortal(t);
  const login = await app.request('/api/login', json(staffCredentials));
  assert.equal(login.status, 200);
  const cookie = sessionCookie(login);
  const response = await app.request('/api/session', { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  const context = await response.json();
  assert.equal(context.user.login, 'operator');
  assert.equal(context.user.role, 'staff');
  assert.equal(context.counterparty, null);
  assert.deepEqual(Object.keys(context.user).sort(), ['counterpartyId', 'id', 'login', 'role']);
});

test('Вход и изменение доступа отклоняют запрос с чужого сайта или без подтверждённого источника', async (t) => {
  const app = await startPortal(t);
  for (const origin of ['https://foreign.example', 'null', '']) {
    const crossSite = await app.request('/api/login', {
      ...json(staffCredentials), headers: { 'Content-Type': 'application/json', Origin: origin, Referer: app.origin + '/login' },
    });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.headers.get('set-cookie'), null);
  }
  const login = await app.request('/api/login', json(staffCredentials));
  const cookie = sessionCookie(login);
  const change = await app.request('/api/access/counterparties', {
    ...json({ name: 'Чужой запрос', verified: true }, cookie),
    headers: { 'Content-Type': 'application/json', Origin: 'https://foreign.example', Cookie: cookie },
  });
  assert.equal(change.status, 403);
  const directory = await app.request('/api/access', { headers: { Cookie: cookie } });
  assert.deepEqual((await directory.json()).counterparties, []);
});

test('Повторные неверные пароли временно ограничивают попытки входа', async (t) => {
  const app = await startPortal(t);
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await app.request('/api/login', json({ login: 'operator', password: 'incorrect-password' }));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('set-cookie'), null);
  }
  const limited = await app.request('/api/login', json(staffCredentials));
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal(limited.headers.get('set-cookie'), null);
});

test('HTTPS-конфигурация защищает cookie, а контекст сеанса не кешируется', async (t) => {
  const app = await startPortal(t, { publicOrigin: 'https://catalog.example' });
  const response = await app.request('/api/login', {
    ...json(staffCredentials),
    headers: { 'Content-Type': 'application/json', Origin: 'https://catalog.example' },
  });
  assert.equal(response.status, 200);
  const cookieHeader = response.headers.get('set-cookie') ?? '';
  assert.match(cookieHeader, /; HttpOnly/);
  assert.match(cookieHeader, /; SameSite=Strict/);
  assert.match(cookieHeader, /; Secure/);
  const context = await app.request('/api/session', { headers: { Cookie: sessionCookie(response) } });
  assert.equal(context.status, 200);
  assert.equal(context.headers.get('cache-control'), 'no-store');
  assert.equal((await app.request('/api/session', { headers: { Cookie: 'portal_session=forged' } })).status, 401);
});

test('Сеанс прекращает доступ после восьми часов', async (t) => {
  const app = await startPortal(t);
  const response = await app.request('/api/login', json(staffCredentials));
  const cookie = sessionCookie(response);
  assert.equal((await app.request('/api/session', { headers: { Cookie: cookie } })).status, 200);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 8 * 60 * 60 * 1000 + 1000 });
  assert.equal((await app.request('/api/session', { headers: { Cookie: cookie } })).status, 401);
});
