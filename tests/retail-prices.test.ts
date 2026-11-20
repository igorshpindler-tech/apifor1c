import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { prepareCatalog } from '../src/catalog.ts';
import type { CatalogPricing, PublishedPrice } from '../src/catalog.ts';
import { createCatalogStore } from '../src/catalog-store.ts';
import { addCounterparty, addUser, json, loginAs, portalPassword, preparedCatalog, startPortal } from './helpers.ts';
import type { TestPortal } from './helpers.ts';

const updatedAt = '2026-11-20T19:00:00.000Z';
const retail: PublishedPrice = {
  productId: 'fastener-01', variantId: null, unitId: 'piece', unitName: 'шт.', coefficient: '1',
  priceTypeId: 'retail', amount: '150.1200', currency: 'руб', vat: { included: true, rate: '22' }, updatedAt,
};
const pricing: CatalogPricing = {
  priceTypes: [
    { id: 'wholesale', name: 'Оптовая', currency: 'руб', vatIncluded: false },
    { id: 'retail', name: 'Розничная', currency: 'руб', vatIncluded: true },
  ],
  prices: [
    retail,
    { ...retail, productId: 'cable-02', unitId: 'meter', unitName: 'м', amount: '0' },
    { ...retail, priceTypeId: 'wholesale', amount: '666.66' },
    { ...retail, variantId: 'variant-a', amount: '777.77' },
    { ...retail, unitId: 'pack', unitName: 'уп.', amount: '888.88' },
  ],
};

async function withPricing(t: TestContext, preparedPricing = pricing) {
  const items = prepareCatalog(preparedCatalog);
  for (const item of items) item.updatedAt.product = '2026-11-20T18:00:00.000Z';
  const catalog = createCatalogStore(':memory:', items, { pricing: preparedPricing });
  t.after(() => catalog.close());
  return startPortal(t, { catalogStore: catalog });
}

async function admittedUser(app: TestPortal, staff: string, login: string) {
  const company = await addCounterparty(app, staff, `Компания ${login}`);
  const user = await addUser(app, staff, login, company);
  assert.equal((await app.request(`/api/access/users/${user}/grant`, json({}, staff))).status, 200);
  return { company, cookie: await loginAs(app, { login, password: portalPassword }) };
}

test('Оба контрагента получают одинаковую розничную цену; подмена контекста, варианта или единицы не раскрывает другие цены', async t => {
  const app = await withPricing(t);
  const staff = await loginAs(app);
  const north = await admittedUser(app, staff, 'north-user');
  const east = await admittedUser(app, staff, 'east-user');
  const spoofed = `?counterpartyId=${east.company}&priceTypeId=wholesale&variantId=variant-a&unitId=pack`;
  let previous;
  for (const viewer of [north, east]) {
    const response = await app.request('/api/catalog' + spoofed, { headers: { Cookie: viewer.cookie, 'X-Price-Type-Id': 'wholesale' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.counterparty.id, viewer.company);
    assert.deepEqual(body.items.map((item: { price: { amount: string } }) => item.price.amount), ['150.1200', '0']);
    assert.deepEqual(body.items[0].price, {
      amount: '150.1200', currency: 'руб', unitId: 'piece', unitName: 'шт.', coefficient: '1',
      priceTypeId: 'retail', vat: { included: true, rate: '22' },
    });
    assert.deepEqual(body.items[0].updatedAt, { product: '2026-11-20T18:00:00.000Z', price: updatedAt, stock: null });
    if (previous) assert.deepEqual(body.items, previous);
    previous = body.items;
    const card = await app.request('/api/catalog/fastener-01' + spoofed, { headers: { Cookie: viewer.cookie } });
    assert.deepEqual((await card.json()).item, body.items[0]);
    assert.doesNotMatch(JSON.stringify(body), /wholesale|666\.66|777\.77|888\.88|variant-a/);
  }
});

test('Список и карточка показывают розничную цену, её единицу, НДС и собственное время обновления', async t => {
  const app = await withPricing(t);
  const staff = await loginAs(app);
  const { cookie } = await admittedUser(app, staff, 'retail-user');
  for (const path of ['/catalog', '/catalog/fastener-01']) {
    const response = await app.request(path + '?priceTypeId=wholesale', { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Розничная цена/);
    assert.match(html, /150\.1200 руб.*шт\./s);
    assert.match(html, /НДС включён/);
    assert.match(html, /Ставка НДС: 22/);
    assert.match(html, /datetime="2026-11-20T19:00:00.000Z"/);
    assert.match(html, /datetime="2026-11-20T18:00:00.000Z"/);
    assert.doesNotMatch(html, /666\.66|777\.77|888\.88|Оптовая|wholesale/);
  }
  const zero = await app.request('/catalog/cable-02', { headers: { Cookie: cookie } });
  assert.match(await zero.text(), /0 руб.*м/s);
});

test('Без однозначного розничного вида или точной цены товара данные не заменяются другой ценой или нулём', async t => {
  const cases: { name: string; pricing: CatalogPricing }[] = [
    { name: 'нет розничного вида', pricing: { priceTypes: [pricing.priceTypes[0]!], prices: pricing.prices } },
    { name: 'два розничных вида', pricing: { priceTypes: [...pricing.priceTypes, { ...pricing.priceTypes[1]!, id: 'another-retail' }], prices: pricing.prices } },
    { name: 'нет цены товара, есть оптовая, другая единица и вариант', pricing: { ...pricing, prices: pricing.prices.slice(1) } },
  ];
  for (const example of cases) await t.test(example.name, async t => {
    const app = await withPricing(t, example.pricing);
    const staff = await loginAs(app);
    const { cookie } = await admittedUser(app, staff, 'missing-user');
    const card = await app.request('/api/catalog/fastener-01', { headers: { Cookie: cookie } });
    const { item } = await card.json();
    assert.equal(item.price, null);
    assert.equal(item.updatedAt.price, null);
    assert.equal(item.updatedAt.product, '2026-11-20T18:00:00.000Z');
    const html = await (await app.request('/catalog/fastener-01', { headers: { Cookie: cookie } })).text();
    assert.match(html, /Цена не передана/);
    assert.doesNotMatch(html, /150\.1200|666\.66|777\.77|888\.88|0 руб/);
  });
});

test('Отсутствующие валюту, единицу, коэффициент и НДС не додумывают; переданный текст экранируется', async t => {
  const app = await withPricing(t, { ...pricing, prices: [
    { ...retail, currency: null, unitName: null, coefficient: null, vat: null },
    { ...retail, productId: 'cable-02', unitId: 'meter', currency: '<руб>', unitName: '<script>м</script>', coefficient: '10', vat: { included: false, rate: null } },
  ] });
  const staff = await loginAs(app);
  const { cookie } = await admittedUser(app, staff, 'missing-fields');
  const missing = await (await app.request('/api/catalog/fastener-01', { headers: { Cookie: cookie } })).json();
  assert.equal(missing.item.price.currency, null);
  assert.equal(missing.item.price.unitName, null);
  assert.equal(missing.item.price.coefficient, null);
  assert.equal(missing.item.price.vat, null);
  const html = await (await app.request('/catalog', { headers: { Cookie: cookie } })).text();
  assert.match(html, /валюта не передана/);
  assert.match(html, /единица цены не передана/);
  assert.match(html, /Коэффициент единицы не передан/);
  assert.match(html, /Сведения об НДС не переданы/);
  assert.match(html, /НДС не включён; ставка НДС не передана/);
  assert.match(html, /&lt;руб&gt;/);
  assert.match(html, /&lt;script&gt;м&lt;\/script&gt;/);
  assert.match(html, /Коэффициент единицы: 10/);
  assert.doesNotMatch(html, /<script>|Ставка НДС: 22/);
});
