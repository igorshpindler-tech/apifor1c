import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { addCounterparty, addUser, json, loginAs, portalPassword, startPortal } from './helpers.ts';

test('Контрагенты, допуск и сеанс сохраняются после перезапуска приложения', async (t) => {
  const databasePath = join(tmpdir(), `unf-catalog-${randomUUID()}.sqlite`);
  try {
    const app = await startPortal(t, { databasePath });
    const staff = await loginAs(app);
    const company = await addCounterparty(app, staff, 'АО Север');
    const user = await addUser(app, staff, 'north-user', company);
    await app.request(`/api/access/users/${user}/grant`, json({}, staff));
    const cookie = await loginAs(app, { login: 'north-user', password: portalPassword });
    await app.stop();
    const restarted = await startPortal(t, { databasePath, admin: { login: 'operator', password: 'a-different-bootstrap-password' } });
    try {
      const catalog = await restarted.request('/api/catalog', { headers: { Cookie: cookie } });
      assert.equal(catalog.status, 200);
      assert.equal((await catalog.json()).counterparty.name, 'АО Север');
      const existingStaff = await loginAs(restarted);
      const directory = await (await restarted.request('/api/access', { headers: { Cookie: existingStaff } })).json();
      assert.equal(directory.users[0].accessGranted, true);
      assert.equal(directory.counterparties.length, 1);
    } finally {
      await restarted.stop();
    }
  } finally {
    await rm(databasePath, { force: true });
  }
});
