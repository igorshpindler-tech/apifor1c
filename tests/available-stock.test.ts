import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareCatalog } from '../src/catalog.ts';
import type { CatalogItem, PublishedStock } from '../src/catalog.ts';
import { createCatalogStore } from '../src/catalog-store.ts';
import { addCounterparty, addUser, json, loginAs, portalPassword, preparedCatalog, startPortal } from './helpers.ts';

// Входной контракт обмена подготавливается без CommerceML; ожидаемая выдача задана в самих сценариях.
function preparedStore(items: CatalogItem[]) {
  const stock = items.flatMap(item => item.availableStock ? [{
    productId: item.productId, variantId: item.variantId, ...item.availableStock,
    updatedAt: item.updatedAt.stock ?? '2026-11-21T09:00:00.000Z',
  }] : []);
  return createCatalogStore(':memory:', items.map(item => ({
    ...item, availableStock: null, updatedAt: { ...item.updatedAt, stock: null },
  })), { stock });
}

test('API, список и карточки различают доступные 70, подтверждённый ноль и неизвестный остаток с единицей и временем', async t => {
  const items = prepareCatalog([...preparedCatalog,
    { productId: 'unknown-03', variantId: null, name: 'Товар без остатка', unit: { id: 'kg', name: 'кг' } },
  ]);
  items[0]!.availableStock = { quantity: '70', unitId: 'piece', unitName: 'шт.' };
  items[0]!.updatedAt.stock = '2026-11-21T09:00:00.000Z';
  items[1]!.availableStock = { quantity: '0', unitId: 'meter', unitName: 'м' };
  items[1]!.updatedAt.stock = '2026-11-21T09:15:00.000Z';
  const catalog = preparedStore(items);
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog });
  const staff = await loginAs(app);
  const company = await addCounterparty(app, staff, 'Компания с доступом');
  const user = await addUser(app, staff, 'stock-user', company);
  assert.equal((await app.request(`/api/access/users/${user}/grant`, json({}, staff))).status, 200);
  const cookie = await loginAs(app, { login: 'stock-user', password: portalPassword });
  const headers = { Cookie: cookie };
  const response = await app.request('/api/catalog', { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await response.json()).items, items);
  const list = await (await app.request('/catalog', { headers })).text();
  for (const [index, expected] of [/70 шт\./, /0 м/, /Нет сведений об остатке/].entries()) {
    const item = items[index]!;
    const detail = await app.request(`/api/catalog/${item.productId}`, { headers });
    assert.deepEqual((await detail.json()).item, item);
    const html = await (await app.request(`/catalog/${item.productId}`, { headers })).text();
    assert.match(list, expected);
    assert.match(html, expected);
    if (item.updatedAt.stock) {
      assert.ok(html.includes(`datetime="${item.updatedAt.stock}"`));
      assert.ok(list.includes(`datetime="${item.updatedAt.stock}"`));
      assert.doesNotMatch(html, /Нет сведений об остатке/);
    } else {
      assert.doesNotMatch(html, /0 кг/);
    }
  }
});

test('Остатки закрыты до допуска и после отзыва; оба допущенных контрагента видят одно количество', async t => {
  const items = prepareCatalog(preparedCatalog);
  items[0]!.availableStock = { quantity: '70.1250', unitId: 'piece', unitName: 'шт.' };
  const catalog = preparedStore(items);
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog });
  const staff = await loginAs(app);
  const company = await addCounterparty(app, staff, 'Первый контрагент');
  const user = await addUser(app, staff, 'first-stock', company);
  const pendingCookie = await loginAs(app, { login: 'first-stock', password: portalPassword });
  for (const path of ['/api/catalog', '/api/catalog/fastener-01', '/catalog', '/catalog/fastener-01']) {
    for (const cookie of ['', staff, pendingCookie]) {
      const response = await app.request(path, { headers: { Cookie: cookie } });
      assert.notEqual(response.status, 200);
      assert.doesNotMatch(await response.text(), /70\.1250/);
    }
  }
  assert.equal((await app.request(`/api/access/users/${user}/grant`, json({}, staff))).status, 200);
  const first = await loginAs(app, { login: 'first-stock', password: portalPassword });
  const secondCompany = await addCounterparty(app, staff, 'Второй контрагент');
  const secondUser = await addUser(app, staff, 'second-stock', secondCompany);
  assert.equal((await app.request(`/api/access/users/${secondUser}/grant`, json({}, staff))).status, 200);
  const second = await loginAs(app, { login: 'second-stock', password: portalPassword });
  for (const cookie of [first, second]) {
    const response = await app.request(`/api/catalog/fastener-01?warehouseId=excluded&counterpartyId=${secondCompany}`, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).item.availableStock, items[0]!.availableStock);
  }
  assert.equal((await app.request(`/api/access/users/${user}/revoke`, json({}, staff))).status, 200);
  for (const path of ['/api/catalog', '/api/catalog/fastener-01', '/catalog', '/catalog/fastener-01']) {
    const response = await app.request(path, { headers: { Cookie: first } });
    assert.notEqual(response.status, 200);
    assert.doesNotMatch(await response.text(), /70\.1250/);
  }
});

test('Единица остатка передаётся буквально, её текст экранируется, десятичная точность сохраняется', async t => {
  const items = prepareCatalog(preparedCatalog);
  items[0]!.availableStock = { quantity: '9007199254740993.1200', unitId: 'piece', unitName: '<шт.>' };
  const catalog = preparedStore(items);
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog });
  const staff = await loginAs(app);
  const company = await addCounterparty(app, staff, 'Контрагент с точным остатком');
  const user = await addUser(app, staff, 'precise-stock', company);
  assert.equal((await app.request(`/api/access/users/${user}/grant`, json({}, staff))).status, 200);
  const headers = { Cookie: await loginAs(app, { login: 'precise-stock', password: portalPassword }) };
  const response = await app.request('/api/catalog/fastener-01', { headers });
  assert.deepEqual((await response.json()).item.availableStock, items[0]!.availableStock);
  for (const path of ['/catalog', '/catalog/fastener-01']) {
    const html = await (await app.request(path, { headers })).text();
    assert.match(html, /9007199254740993\.1200 &lt;шт\.&gt;/);
    assert.doesNotMatch(html, /<шт\.>/);
  }
});

test('Остаток другого товара, варианта или единицы не подставляется в карточку; параметры запроса не меняют сопоставление', async t => {
  const stock: PublishedStock = {
    productId: 'fastener-01', variantId: null, quantity: '70', unitId: 'piece', unitName: 'шт.',
    updatedAt: '2026-11-21T10:00:00.000Z',
  };
  const otherStock = [
    { ...stock, productId: 'another-product', quantity: '999' },
    { ...stock, variantId: 'variant-a', quantity: '777' },
    { ...stock, unitId: 'pack', unitName: 'уп.', quantity: '888' },
  ];
  for (const scenario of [
    { name: 'точное совпадение', rows: [stock, ...otherStock], quantity: '70' },
    { name: 'только другие товары, варианты и единицы', rows: otherStock, quantity: null },
    { name: 'неоднозначные подготовленные данные', rows: [stock, { ...stock, quantity: '80' }], quantity: null },
  ]) await t.test(scenario.name, async t => {
    const catalog = createCatalogStore(':memory:', prepareCatalog(preparedCatalog), { stock: scenario.rows });
    t.after(() => catalog.close());
    const app = await startPortal(t, { catalogStore: catalog });
    const staff = await loginAs(app);
    const company = await addCounterparty(app, staff, 'Контрагент');
    const user = await addUser(app, staff, 'matched-stock', company);
    assert.equal((await app.request(`/api/access/users/${user}/grant`, json({}, staff))).status, 200);
    const headers = { Cookie: await loginAs(app, { login: 'matched-stock', password: portalPassword }) };
    const suffix = '?variantId=variant-a&unitId=pack&warehouseId=shop';
    const response = await app.request('/api/catalog/fastener-01' + suffix, { headers });
    assert.equal(response.status, 200);
    const { item } = await response.json();
    assert.deepEqual(item.availableStock, scenario.quantity === null ? null : { quantity: '70', unitId: 'piece', unitName: 'шт.' });
    assert.equal(item.updatedAt.stock, scenario.quantity === null ? null : '2026-11-21T10:00:00.000Z');
    for (const path of ['/catalog', '/catalog/fastener-01']) {
      const html = await (await app.request(path + suffix, { headers })).text();
      assert.doesNotMatch(html, /999|777|888|variant-a|another-product/);
      if (scenario.quantity === null) assert.match(html, /Нет сведений об остатке/);
      else assert.match(html, /70 шт\./);
    }
  });
});
