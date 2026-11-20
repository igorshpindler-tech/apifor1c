import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createPortal } from '../src/portal.ts';
import { createCatalogStore } from '../src/catalog-store.ts';
import { addCounterparty, addUser, json, loginAs, portalPassword, startPortal } from './helpers.ts';

test('Без входа закрытый каталог недоступен через API', async (t) => {
  const server = await createPortal();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const response = await fetch(`http://127.0.0.1:${address.port}/api/catalog`);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'Требуется вход' });
});

test('После допуска пользователь видит ассортимент и карточку своего контрагента', async (t) => {
  const app = await startPortal(t);
  const staff = await loginAs(app);
  const counterpartyId = await addCounterparty(app, staff, 'АО Север');
  const userId = await addUser(app, staff, 'north-user', counterpartyId);
  const grant = await app.request(`/api/access/users/${userId}/grant`, json({}, staff));
  assert.equal(grant.status, 200);
  const cookie = await loginAs(app, { login: 'north-user', password: portalPassword });
  const response = await app.request('/api/catalog', { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  const catalog = await response.json();
  assert.equal(catalog.counterparty.name, 'АО Север');
  assert.equal(catalog.counterparty.priceTypeId, null);
  assert.deepEqual(catalog.items.map((item: { name: string }) => item.name), ['Крепёж оцинкованный', 'Кабель монтажный']);
  const card = await app.request('/api/catalog/fastener-01', { headers: { Cookie: cookie } });
  assert.equal(card.status, 200);
  assert.deepEqual((await card.json()).item, {
    productId: 'fastener-01', variantId: null, name: 'Крепёж оцинкованный',
    unit: { id: 'piece', name: 'шт.' }, description: null, properties: [], images: [], price: null, availableStock: null,
    updatedAt: { product: null, price: null, stock: null },
  });
});

test('Два контрагента видят один ассортимент, а переданный идентификатор не меняет их контекст', async (t) => {
  const app = await startPortal(t);
  const staff = await loginAs(app);
  const north = await addCounterparty(app, staff, 'АО Север');
  const east = await addCounterparty(app, staff, 'АО Восток');
  const northUser = await addUser(app, staff, 'north-user', north);
  const eastUser = await addUser(app, staff, 'east-user', east);
  await app.request(`/api/access/users/${northUser}/grant`, json({}, staff));
  await app.request(`/api/access/users/${eastUser}/grant`, json({}, staff));
  const northCookie = await loginAs(app, { login: 'north-user', password: portalPassword });
  const eastCookie = await loginAs(app, { login: 'east-user', password: portalPassword });
  const northCatalog = await (await app.request(`/api/catalog?counterpartyId=${east}&priceTypeId=another`, { headers: { Cookie: northCookie } })).json();
  const eastCatalog = await (await app.request('/api/catalog', { headers: { Cookie: eastCookie } })).json();
  assert.equal(northCatalog.counterparty.id, north);
  assert.equal(eastCatalog.counterparty.id, east);
  assert.deepEqual(northCatalog.items, eastCatalog.items);
  for (const path of ['/access', '/api/access']) {
    assert.equal((await app.request(path, { headers: { Cookie: northCookie } })).status, 403);
  }
  assert.equal((await app.request(`/api/access/users/${eastUser}/revoke`, json({}, northCookie))).status, 403);
  assert.equal((await app.request('/api/catalog', { headers: { Cookie: eastCookie } })).status, 200);
});

test('Подготовленный ассортимент после снятия товара одинаков для контрагентов, снятая карточка недоступна в API и HTML', async (t) => {
  const remaining = {
    productId: '00000000-0000-4000-8000-000000000003', variantId: null, name: 'Товар контрольный Б',
    unit: { id: '166', name: 'Килограмм' }, description: null, properties: [], images: [], price: null, availableStock: null,
    updatedAt: { product: '2026-11-20T18:00:00.000Z', price: null, stock: null },
  };
  const removedId = '00000000-0000-4000-8000-000000000002';
  // Подготовленное состояние каталога; CommerceML и обработчик исключения здесь не запускаются.
  const catalog = createCatalogStore(':memory:', [remaining]);
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog });
  const staff = await loginAs(app);
  for (const { name, login } of [{ name: 'АО Север', login: 'north-user' }, { name: 'АО Восток', login: 'east-user' }]) {
    const company = await addCounterparty(app, staff, name);
    const user = await addUser(app, staff, login, company);
    await app.request(`/api/access/users/${user}/grant`, json({}, staff));
    const cookie = await loginAs(app, { login, password: portalPassword });
    const list = await app.request('/api/catalog', { headers: { Cookie: cookie } });
    assert.deepEqual((await list.json()).items, [remaining]);
    const page = await app.request('/catalog', { headers: { Cookie: cookie } });
    const html = await page.text();
    assert.match(html, /Товар контрольный Б/);
    assert.ok(!html.includes(`/catalog/${removedId}`));
    for (const prefix of ['/api/catalog/', '/catalog/']) {
      const missing = await app.request(prefix + removedId, { headers: { Cookie: cookie } });
      assert.equal(missing.status, 404);
      const card = await app.request(prefix + remaining.productId, { headers: { Cookie: cookie } });
      assert.equal(card.status, 200);
    }
  }
});
