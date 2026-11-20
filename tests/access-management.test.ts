import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addCounterparty, addUser, form, json, loginAs, portalPassword, startPortal } from './helpers.ts';

test('Отзыв доступа прекращает действующий сеанс и повторный допуск не оживляет старую cookie', async (t) => {
  const app = await startPortal(t);
  const staff = await loginAs(app);
  const company = await addCounterparty(app, staff, 'АО Север');
  const user = await addUser(app, staff, 'north-user', company);
  assert.equal((await app.request(`/api/access/users/${user}/grant`, json({}, staff))).status, 200);
  const oldCookie = await loginAs(app, { login: 'north-user', password: portalPassword });
  assert.equal((await app.request('/api/catalog', { headers: { Cookie: oldCookie } })).status, 200);
  const revoke = await app.request(`/api/access/users/${user}/revoke`, json({}, staff));
  assert.equal(revoke.status, 200);
  assert.equal((await app.request('/api/catalog', { headers: { Cookie: oldCookie } })).status, 401);
  const pending = await loginAs(app, { login: 'north-user', password: portalPassword });
  assert.equal((await app.request('/api/catalog', { headers: { Cookie: pending } })).status, 403);
  assert.equal((await app.request(`/api/access/users/${user}/grant`, json({}, staff))).status, 200);
  assert.equal((await app.request('/api/catalog', { headers: { Cookie: oldCookie } })).status, 401);
  const renewed = await loginAs(app, { login: 'north-user', password: portalPassword });
  assert.equal((await app.request('/api/catalog', { headers: { Cookie: renewed } })).status, 200);
});

test('Пользователь непроверенного контрагента получает доступ только после проверки и отдельного допуска', async (t) => {
  const app = await startPortal(t);
  const staff = await loginAs(app);
  const company = await addCounterparty(app, staff, 'ООО Ожидание', false);
  const user = await addUser(app, staff, 'pending-user', company);
  const cookie = await loginAs(app, { login: 'pending-user', password: portalPassword });
  assert.equal((await app.request('/api/catalog', { headers: { Cookie: cookie } })).status, 403);
  assert.equal((await app.request(`/api/access/users/${user}/grant`, json({}, staff))).status, 409);
  const verified = await app.request(`/access/counterparties/${company}/verify`, form({}, staff));
  assert.equal(verified.status, 303);
  assert.equal((await app.request('/api/catalog', { headers: { Cookie: cookie } })).status, 403);
  assert.equal((await app.request(`/api/access/users/${user}/grant`, json({}, staff))).status, 200);
  assert.equal((await app.request('/api/catalog', { headers: { Cookie: cookie } })).status, 200);
});
