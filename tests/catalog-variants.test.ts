import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { prepareCatalog } from '../src/catalog.ts';
import type { PublishedPrice, PublishedStock, PublishedVariant } from '../src/catalog.ts';
import { createCatalogStore } from '../src/catalog-store.ts';
import { addCounterparty, addUser, json, loginAs, portalPassword, preparedCatalog, startPortal } from './helpers.ts';

const variant: PublishedVariant = {
  productId: 'fastener-01', variantId: 'red/large?#', name: 'Крепёж красный <крупный>',
  unit: { id: 'piece', name: 'Штука' },
  characteristics: [{ name: 'Цвет <корпуса>', value: 'Красный & яркий' }], images: [],
  updatedAt: '2026-11-21T11:00:00.000Z',
};
const variants: PublishedVariant[] = [variant,
  { ...variant, variantId: 'blue', name: 'Крепёж синий', characteristics: [{ name: 'Цвет', value: 'Синий' }] },
  { ...variant, variantId: 'unknown', name: 'Крепёж без условий', characteristics: [] },
];
const retail: PublishedPrice = {
  productId: 'fastener-01', variantId: variant.variantId, unitId: 'piece', unitName: 'упак.',
  coefficient: '10', amount: '18900.1200', currency: 'руб', priceTypeId: 'retail',
  vat: { included: true, rate: '22' }, updatedAt: '2026-11-21T11:15:00.000Z',
};
const stock: PublishedStock = {
  productId: 'fastener-01', variantId: variant.variantId, unitId: 'piece', unitName: 'Штука',
  quantity: '16', updatedAt: '2026-11-21T11:30:00.000Z',
};
const variantPath = `/catalog/fastener-01/variants/${encodeURIComponent(variant.variantId)}`;

async function withVariants(t: TestContext) {
  const items = prepareCatalog(preparedCatalog);
  items[0]!.description = 'Общее описание крепежа';
  items[0]!.properties = [{ id: 'maker', name: 'Производитель', values: ['Фабрика'] }];
  items[0]!.updatedAt.product = '2026-11-21T10:00:00.000Z';
  const image = (id: string) => ({ id: id.repeat(64), url: `/api/catalog-images/${id.repeat(64)}` });
  items[0]!.images = [image('a')];
  const imageData = { contentType: 'image/jpeg' as const,
    data: await readFile(new URL('./fixtures/unf-3.0.13.251/import_files/image-001.jpg', import.meta.url)) };
  const catalog = createCatalogStore(':memory:', items, {
    variants: variants.map((entry, index) => ({ ...entry, images: index === 0 ? [image('b')] : index === 1 ? [image('c')] : [] })),
    images: new Map(['a', 'b', 'c'].map(id => [id.repeat(64), imageData])),
    pricing: {
      priceTypes: [{ id: 'retail', name: 'Розничная', currency: 'руб', vatIncluded: true },
        { id: 'wholesale', name: 'Оптовая', currency: 'руб', vatIncluded: false }],
      prices: [retail, { ...retail, variantId: null, amount: '500' },
        { ...retail, variantId: 'blue', amount: '24900' },
        { ...retail, variantId: 'unknown', unitId: 'pack', amount: '99999' },
        { ...retail, variantId: 'unknown', priceTypeId: 'wholesale', amount: '66666' }],
    },
    stock: [stock, { ...stock, variantId: null, quantity: '900' },
      { ...stock, variantId: 'blue', quantity: '0' },
      { ...stock, variantId: 'unknown', unitId: 'pack', quantity: '888' }],
  });
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog });
  const staff = await loginAs(app);
  const company = await addCounterparty(app, staff, 'Контрагент с вариантами');
  const user = await addUser(app, staff, 'variant-user', company);
  assert.equal((await app.request(`/api/access/users/${user}/grant`, json({}, staff))).status, 200);
  return { app, staff, user, headers: { Cookie: await loginAs(app, { login: 'variant-user', password: portalPassword }) } };
}

test('Выбор варианта в API и карточке сохраняет его характеристики, цену, остаток и разные единицы без пересчёта', async t => {
  const { app, headers } = await withVariants(t);
  const response = await app.request('/api' + variantPath, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { item, variants: choices } = await response.json();
  assert.equal(item.productId, 'fastener-01');
  assert.equal(item.variantId, variant.variantId);
  assert.equal(item.name, 'Крепёж красный <крупный>');
  assert.deepEqual(item.characteristics, [{ name: 'Цвет <корпуса>', value: 'Красный & яркий' }]);
  assert.equal(item.description, 'Общее описание крепежа');
  assert.deepEqual(item.properties, [{ id: 'maker', name: 'Производитель', values: ['Фабрика'] }]);
  assert.deepEqual(item.unit, { id: 'piece', name: 'Штука' });
  assert.deepEqual(item.price, { amount: '18900.1200', currency: 'руб', unitId: 'piece', unitName: 'упак.',
    coefficient: '10', priceTypeId: 'retail', vat: { included: true, rate: '22' } });
  assert.deepEqual(item.availableStock, { quantity: '16', unitId: 'piece', unitName: 'Штука' });
  assert.deepEqual(item.updatedAt, { product: '2026-11-21T10:00:00.000Z', price: '2026-11-21T11:15:00.000Z', stock: '2026-11-21T11:30:00.000Z' });
  assert.equal(item.variantUpdatedAt, '2026-11-21T11:00:00.000Z');
  assert.deepEqual(choices.map((choice: { variantId: string }) => choice.variantId), ['red/large?#', 'blue', 'unknown']);
  const html = await (await app.request(variantPath, { headers })).text();
  assert.match(html, /Варианты товара/);
  assert.ok(html.includes(`href="${variantPath}" aria-current="page"`));
  assert.match(html, /Крепёж красный &lt;крупный&gt;/);
  assert.match(html, /Цвет &lt;корпуса&gt;/);
  assert.match(html, /Красный &amp; яркий/);
  assert.match(html, /18900\.1200 руб.*упак\./s);
  assert.match(html, /Коэффициент единицы: 10/);
  assert.match(html, /16 Штука/);
  assert.match(html, /datetime="2026-11-21T11:00:00.000Z"/);
  assert.doesNotMatch(html, /<крупный>|<корпуса>|24900|66666|888|99999|900 Штука/);
  const list = await (await app.request('/catalog', { headers })).text();
  assert.match(list, /Вариантов: 3/);
});

test('Ноль выбранного варианта и отсутствие его условий не подменяются данными товара, соседнего варианта или другой единицы', async t => {
  const { app, headers } = await withVariants(t);
  const zeroPath = '/catalog/fastener-01/variants/blue';
  const zero = await (await app.request('/api' + zeroPath, { headers })).json();
  assert.equal(zero.item.price.amount, '24900');
  assert.equal(zero.item.availableStock.quantity, '0');
  assert.match(await (await app.request(zeroPath, { headers })).text(), /0 Штука/);
  const missingPath = '/catalog/fastener-01/variants/unknown?variantId=blue&unitId=pack&priceTypeId=wholesale';
  const { item } = await (await app.request('/api' + missingPath, { headers })).json();
  assert.equal(item.variantId, 'unknown');
  assert.equal(item.price, null);
  assert.equal(item.availableStock, null);
  assert.equal(item.updatedAt.price, null);
  assert.equal(item.updatedAt.stock, null);
  assert.deepEqual(item.characteristics, []);
  const html = await (await app.request(missingPath, { headers })).text();
  assert.match(html, /Цена не передана/);
  assert.match(html, /Нет сведений об остатке/);
  assert.match(html, /Характеристики не переданы/);
  assert.doesNotMatch(html, /18900|24900|66666|99999|888|900 Штука/);
});

test('Карточка предлагает только свои опубликованные варианты; у обычного товара нет выбора, неизвестный вариант возвращает 404', async t => {
  const { app, headers } = await withVariants(t);
  const { item, variants: choices } = await (await app.request('/api/catalog/fastener-01', { headers })).json();
  assert.equal(item.variantId, null);
  assert.equal(item.price.amount, '500');
  assert.equal(choices.length, 3);
  const base = await (await app.request('/catalog/fastener-01', { headers })).text();
  assert.ok(base.includes(`href="${variantPath}"`));
  assert.ok(base.includes('href="/catalog/fastener-01" aria-current="page"'));
  const plain = await (await app.request('/api/catalog/cable-02', { headers })).json();
  assert.deepEqual(plain.variants, []);
  assert.doesNotMatch(await (await app.request('/catalog/cable-02', { headers })).text(), /Варианты товара|variant-options/);
  for (const path of ['/catalog/cable-02/variants/blue', '/catalog/fastener-01/variants/missing']) {
    for (const prefix of ['', '/api']) {
      const response = await app.request(prefix + path, { headers });
      assert.equal(response.status, 404);
      assert.doesNotMatch(await response.text(), /18900|24900|500|900/);
    }
  }
});

test('Варианты закрыты для гостя и сотрудника, а отзыв доступа закрывает API и карточку старого сеанса', async t => {
  const { app, headers, staff, user } = await withVariants(t);
  for (const cookie of ['', staff]) {
    for (const prefix of ['', '/api']) {
      const response = await app.request(prefix + variantPath, { headers: { Cookie: cookie } });
      assert.notEqual(response.status, 200);
      assert.doesNotMatch(await response.text(), /18900|Крепёж красный/);
    }
  }
  assert.equal((await app.request(`/api/access/users/${user}/revoke`, json({}, staff))).status, 200);
  for (const prefix of ['', '/api']) {
    const response = await app.request(prefix + variantPath, { headers });
    assert.notEqual(response.status, 200);
    assert.doesNotMatch(await response.text(), /18900|Крепёж красный/);
  }
});

test('Карточка использует фотографии выбранного варианта, общие фото при отсутствии своих и тот же допуск к байтам', async t => {
  const { app, headers, staff, user } = await withVariants(t);
  const ownImage = `/api/catalog-images/${'b'.repeat(64)}`;
  const generalImage = `/api/catalog-images/${'a'.repeat(64)}`;
  const { item } = await (await app.request('/api' + variantPath, { headers })).json();
  assert.deepEqual(item.images, [{ id: 'b'.repeat(64), url: ownImage }]);
  const html = await (await app.request(variantPath, { headers })).text();
  assert.ok(html.includes(`src="${ownImage}"`));
  assert.ok(!html.includes(generalImage));
  assert.ok(!html.includes('/api/catalog-images/' + 'c'.repeat(64)));
  const withoutPhotos = await (await app.request('/api/catalog/fastener-01/variants/unknown', { headers })).json();
  assert.deepEqual(withoutPhotos.item.images, [{ id: 'a'.repeat(64), url: generalImage }]);
  assert.equal((await app.request(ownImage)).status, 401);
  assert.equal((await app.request(ownImage, { headers: { Cookie: staff } })).status, 403);
  const response = await app.request(ownImage, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(new URL('./fixtures/unf-3.0.13.251/import_files/image-001.jpg', import.meta.url)));
  assert.equal((await app.request(`/api/access/users/${user}/revoke`, json({}, staff))).status, 200);
  assert.equal((await app.request(ownImage, { headers })).status, 401);
});
