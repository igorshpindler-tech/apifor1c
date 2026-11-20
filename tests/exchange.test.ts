import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCatalogStore } from '../src/catalog-store.ts';
import { addCounterparty, addUser, json, loginAs, portalPassword, startPortal } from './helpers.ts';
import type { TestPortal } from './helpers.ts';

const exchangeCredentials = { login: 'unf-exchange', password: 'test-only-exchange-password' };
const authorization = `Basic ${Buffer.from(`${exchangeCredentials.login}:${exchangeCredentials.password}`).toString('base64')}`;
const endpoint = '/1c_exchange.php?type=catalog&mode=';
const fixture = (filename: string) => readFile(new URL(`./fixtures/unf-3.0.13.251/${filename}`, import.meta.url));

async function beginExchange(app: TestPortal) {
  const response = await app.request(endpoint + 'checkauth', { headers: { Authorization: authorization } });
  assert.equal(response.status, 200);
  const [, name, token] = (await response.text()).trim().split('\n');
  return `${name}=${token}`;
}

async function upload(app: TestPortal, cookie: string, filename: string, data: Uint8Array | string) {
  const response = await app.request(endpoint + `file&filename=${encodeURIComponent(filename)}`, {
    method: 'POST', headers: { Cookie: cookie }, body: typeof data === 'string' ? data : new Uint8Array(data),
  });
  assert.equal(response.status, 200, await response.text());
}

async function uploadImages(app: TestPortal, cookie: string,
  filenames = ['image-001.jpg', 'image-002.jpg', 'image-003.jpg', 'image-004.jpg', 'image-005.jpg', 'image-006.jpg', 'image-007.jpg']) {
  for (const filename of filenames) {
    const source = ['image-005.jpg', 'image-006.jpg', 'image-007.jpg'].includes(filename) ? 'image-004.jpg' : filename;
    await upload(app, cookie, `import_files/${filename}`, await fixture(`import_files/${source}`));
  }
}

async function completeImport(app: TestPortal, cookie: string, filename: string) {
  const path = endpoint + `import&filename=${encodeURIComponent(filename)}`;
  const progress = await app.request(path, { headers: { Cookie: cookie } });
  assert.equal(progress.status, 200);
  assert.match(await progress.text(), /^progress\n/);
  const success = await app.request(path, { headers: { Cookie: cookie } });
  assert.equal(success.status, 200, await success.clone().text());
  assert.equal(await success.text(), 'success\n');
}

test('Обезличенная выгрузка УНФ публикует контрольный товар после progress и success, повтор import идемпотентен', async (t) => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  const xml = await fixture('import.xml');
  // Разделяем байты в том числе внутри многобайтовых букв UTF-8.
  for (let offset = 0; offset < xml.length; offset += 101) {
    const response = await app.request(endpoint + 'file&filename=import.xml', {
      method: 'POST', headers: { Cookie: cookie, Origin: '' }, body: new Uint8Array(xml.subarray(offset, offset + 101)),
    });
    assert.equal(await response.text(), 'success\n');
  }
  assert.deepEqual(catalog.read(), []);
  await uploadImages(app, cookie);
  const importRequest = () => app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
  const progress = await importRequest();
  assert.equal(progress.status, 200);
  assert.match(await progress.text(), /^progress\n/);
  assert.deepEqual(catalog.read(), []);
  const success = await importRequest();
  assert.equal(success.status, 200);
  assert.equal(await success.text(), 'success\n');
  const published = catalog.read();
  assert.equal(published.length, 3);
  const control = published.find(item => item.productId === '00000000-0000-4000-8000-000000000002');
  assert.ok(control);
  assert.equal(control.name, 'Товар контрольный А');
  assert.deepEqual(control.unit, { id: '625', name: 'Лист' });
  assert.equal(control.variantId, null);
  assert.equal(control.price, null);
  assert.equal(control.availableStock, null);
  assert.ok(control.updatedAt.product && Number.isFinite(Date.parse(control.updatedAt.product)));
  assert.equal(await (await importRequest()).text(), 'success\n');
  assert.deepEqual(catalog.read(), published);
});

test('Предложения публикуют цены с единицами, НДС и отдельными идентификаторами вариантов после success', async (t) => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  const previous = catalog.read();
  await upload(app, cookie, 'offers.xml', await fixture('offers.xml'));
  await completeImport(app, cookie, 'offers.xml');
  const pricing = catalog.readPricing();
  assert.deepEqual(pricing.priceTypes, [{
    id: '00000000-0000-4000-8000-000000000005', name: 'Контрольный вид цены', currency: 'руб', vatIncluded: true,
  }]);
  assert.equal(pricing.prices.length, 6);
  const control = pricing.prices.find(price => price.productId === previous[0]!.productId);
  assert.ok(control?.updatedAt && Number.isFinite(Date.parse(control.updatedAt)));
  assert.deepEqual(control, {
    productId: '00000000-0000-4000-8000-000000000002', variantId: null,
    amount: '150', currency: 'руб', unitId: '625', unitName: 'л.', coefficient: '1',
    priceTypeId: '00000000-0000-4000-8000-000000000005', vat: { included: true, rate: '22' },
    updatedAt: control.updatedAt,
  });
  const variants = pricing.prices.filter(price => price.productId === '00000000-0000-4000-8000-000000000004');
  assert.deepEqual(variants.map(price => [price.variantId, price.amount]), [
    [null, '500'], ['00000000-0000-4000-8000-000000000006', '18900'],
    ['00000000-0000-4000-8000-000000000007', '24900'], ['00000000-0000-4000-8000-000000000008', '22900'],
  ]);
  // Базовые товары читаются отдельно от цен и остатков.
  assert.deepEqual(catalog.read(), previous);
});

test('Готовый доступный остаток УНФ публикуется после success с единицей и вариантом, без повторного вычитания резерва', async t => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  // Подтверждение пользователя: 100 физически и 30 в резерве дают уже готовые 70 в Количество.
  // Вариация полного образца; склады отобраны УНФ (все, кроме магазинов), детализации в XML нет.
  const xml = (await fixture('offers.xml')).toString('utf8').replace('<Количество>102.5</Количество>', '<Количество>70</Количество>');
  await upload(app, cookie, 'offers.xml', xml);
  const path = endpoint + 'import&filename=offers.xml';
  const progress = await app.request(path, { headers: { Cookie: cookie } });
  assert.match(await progress.text(), /^progress\n/);
  assert.deepEqual(catalog.readStock(), []);
  assert.equal(await (await app.request(path, { headers: { Cookie: cookie } })).text(), 'success\n');
  const stock = catalog.readStock();
  assert.deepEqual(stock.map(entry => [entry.productId, entry.variantId, entry.quantity, entry.unitId, entry.unitName]), [
    ['00000000-0000-4000-8000-000000000002', null, '70', '625', 'Лист'],
    ['00000000-0000-4000-8000-000000000003', null, '96.4', '166', 'Килограмм'],
    ['00000000-0000-4000-8000-000000000004', null, '0', '796', 'Штука'],
    ['00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000006', '16', '796', 'Штука'],
    ['00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000007', '1', '796', 'Штука'],
    ['00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000008', '24', '796', 'Штука'],
  ]);
  assert.ok(stock.every(entry => Number.isFinite(Date.parse(entry.updatedAt))));
  assert.equal(await (await app.request(path, { headers: { Cookie: cookie } })).text(), 'success\n');
  assert.deepEqual(catalog.readStock(), stock);
});

test('Полный пакет публикует отдельные варианты с именами, характеристиками и единицами только после success', async t => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  const products = catalog.read();
  await upload(app, cookie, 'offers.xml', await fixture('offers.xml'));
  const path = endpoint + 'import&filename=offers.xml';
  assert.match(await (await app.request(path, { headers: { Cookie: cookie } })).text(), /^progress\n/);
  assert.deepEqual(catalog.readVariants(), []);
  assert.equal(await (await app.request(path, { headers: { Cookie: cookie } })).text(), 'success\n');
  const variants = catalog.readVariants();
  assert.deepEqual(variants.map(variant => [variant.productId, variant.variantId, variant.name, variant.unit]), [
    ['00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000006', 'Товар с вариантами (вариант 1)', { id: '796', name: 'Штука' }],
    ['00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000007', 'Товар с вариантами (вариант 2)', { id: '796', name: 'Штука' }],
    ['00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000008', 'Товар с вариантами (вариант 3)', { id: '796', name: 'Штука' }],
  ]);
  assert.deepEqual(variants[0]!.characteristics, [
    { name: 'Название для объединения (Канцелярские товары)', value: 'Контрольное значение' },
    { name: 'Тип (Канцелярские товары)', value: 'Контрольное значение' },
    { name: 'Бренд (Канцелярские товары)', value: 'Контрольное значение' },
    { name: 'Высота упаковки, см (Канцелярские товары)', value: 'Контрольное значение' },
    { name: 'Глубина упаковки, см (Канцелярские товары)', value: 'Контрольное значение' },
    { name: 'Ширина упаковки, см (Канцелярские товары)', value: 'Контрольное значение' },
    { name: 'Вес товара в упаковке, гр (Канцелярские товары)', value: 'Контрольное значение' },
    { name: 'Количество в упаковке, шт (Канцелярские товары)', value: 'Контрольное значение' },
  ]);
  assert.ok(variants.every(variant => Number.isFinite(Date.parse(variant.updatedAt))));
  assert.deepEqual(catalog.read(), products);
  assert.equal(await (await app.request(path, { headers: { Cookie: cookie } })).text(), 'success\n');
  assert.deepEqual(catalog.readVariants(), variants);
});

test('Фотографии варианта сохраняют порядок и доступны через опубликованный контракт независимо от фото товара', async t => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie, ['image-001.jpg', 'image-002.jpg', 'image-003.jpg', 'image-004.jpg']);
  // Дополнительные пути обезличенного offers.xml используют те же синтетические байты.
  for (const filename of ['image-005.jpg', 'image-006.jpg', 'image-007.jpg']) {
    await upload(app, cookie, `import_files/${filename}`, await fixture('import_files/image-004.jpg'));
  }
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  await upload(app, cookie, 'offers.xml', await fixture('offers.xml'));
  await completeImport(app, cookie, 'offers.xml');
  const variants = catalog.readVariants();
  assert.equal(variants.length, 3);
  const images = variants[0]!.images;
  assert.equal(images.length, 2);
  for (const [index, filename] of ['image-002.jpg', 'image-003.jpg'].entries()) {
    const image = images[index]!;
    assert.equal(image.url, `/api/catalog-images/${image.id}`);
    assert.deepEqual(Buffer.from(catalog.readImage(image.id)!.data), await fixture(`import_files/${filename}`));
  }
  // Повторная публикация товара не очищает изображения его вариантов.
  await upload(app, cookie, 'catalog-again.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'catalog-again.xml');
  assert.deepEqual(catalog.readVariants(), variants);
  assert.ok(catalog.readImage(images[0]!.id));
});

test('Фактический вариант без блока характеристик различается по имени и сохраняет единицу Лист при цене за л.', async t => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  for (const filename of ['named-variant-import.xml', 'named-variant-offers.xml']) {
    await upload(app, cookie, filename, await fixture(filename));
    await completeImport(app, cookie, filename);
  }
  const [variant] = catalog.readVariants();
  assert.ok(variant);
  assert.deepEqual(variant, {
    productId: '00000000-0000-4000-8000-000000000009', variantId: '00000000-0000-4000-8000-000000000010',
    name: 'Товар листовой (размер А)', unit: { id: '625', name: 'Лист' }, characteristics: [], images: [], updatedAt: variant.updatedAt,
  });
  assert.equal(catalog.readPricing().prices[0]!.unitName, 'л.');
  assert.equal(catalog.readPricing().prices[0]!.amount, '560');
  assert.deepEqual(catalog.readStock()[0], { productId: variant.productId, variantId: variant.variantId,
    quantity: '81', unitId: '625', unitName: 'Лист', updatedAt: variant.updatedAt });
});

test('Повторный полный обмен обновляет вариант по Ид, сохраняет пропущенные поля и не создаёт дублей', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-21T09:00:00Z') });
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  let cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  const xml = (await fixture('offers.xml')).toString('utf8');
  await upload(app, cookie, 'offers.xml', xml);
  await completeImport(app, cookie, 'offers.xml');
  const before = catalog.readVariants();
  const pricing = catalog.readPricing();
  const stock = catalog.readStock();
  t.mock.timers.tick(300_000);
  cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  // Вариация полного образца: новые имена, без повторной передачи содержимого и условий.
  const changed = xml.replace('Товар с вариантами (вариант 1)', 'Новое имя варианта')
    .replace(/<ХарактеристикиТовара>[\s\S]*?<\/ХарактеристикиТовара>/g, '')
    .replace(/<Картинка>[\s\S]*?<\/Картинка>/g, '')
    .replace(/<Цены>[\s\S]*?<\/Цены>/g, '').replace(/<Количество>[\s\S]*?<\/Количество>/g, '');
  await upload(app, cookie, 'offers.xml', changed);
  await completeImport(app, cookie, 'offers.xml');
  const after = catalog.readVariants();
  assert.equal(after.length, 3);
  assert.equal(after[0]!.name, 'Новое имя варианта');
  assert.deepEqual(after.map(entry => entry.variantId), before.map(entry => entry.variantId));
  assert.deepEqual(after[0]!.characteristics, before[0]!.characteristics);
  assert.deepEqual(after[0]!.images, before[0]!.images);
  assert.ok(catalog.readImage(after[0]!.images[0]!.id));
  assert.equal(after[0]!.updatedAt, '2026-11-21T09:05:00.000Z');
  assert.deepEqual(catalog.readPricing(), pricing);
  assert.deepEqual(catalog.readStock(), stock);
});

test('Ошибки варианта, недостающее фото и неподтверждённая частичная выгрузка не меняют опубликованный пакет', async t => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  const xml = (await fixture('offers.xml')).toString('utf8');
  await upload(app, cookie, 'offers.xml', xml);
  await completeImport(app, cookie, 'offers.xml');
  const snapshot = () => ({ products: catalog.read(), variants: catalog.readVariants(), prices: catalog.readPricing(), stock: catalog.readStock() });
  const previous = snapshot();
  const failures = [
    xml.replace('СодержитТолькоИзменения="false"', 'СодержитТолькоИзменения="true"'),
    xml.replace('<Значение>Контрольное значение</Значение>', '<Значение><Неверно /></Значение>'),
    xml.replace('#00000000-0000-4000-8000-000000000008', '#00000000-0000-4000-8000-000000000006'),
    xml.replace('image-007.jpg', '../outside.jpg'),
    xml.replace('image-007.jpg', 'not-uploaded.jpg'),
  ];
  for (const [index, broken] of failures.entries()) {
    const filename = `variant-error-${index}.xml`;
    await upload(app, cookie, filename, broken.replace('вариант 1', 'ошибочное имя'));
    const path = endpoint + `import&filename=${filename}`;
    let response = await app.request(path, { headers: { Cookie: cookie } });
    if ((await response.clone().text()).startsWith('progress\n')) response = await app.request(path, { headers: { Cookie: cookie } });
    assert.equal(response.status, 422);
    assert.match(await response.text(), /^failure\n/);
    assert.deepEqual(snapshot(), previous);
  }
  assert.deepEqual(catalog.readImage(previous.variants[0]!.images[0]!.id)?.data,
    new Uint8Array(await fixture('import_files/image-002.jpg')));
});

test('Изменённый доступный остаток и ноль обновляют только своё время; пропуск количества и повтор import сохраняют его', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-21T09:00:00Z').getTime() });
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  const products = catalog.read();
  const xml = (await fixture('offers.xml')).toString('utf8').replace('<Количество>102.5</Количество>', '<Количество>70</Количество>');
  await upload(app, cookie, 'offers.xml', xml);
  await completeImport(app, cookie, 'offers.xml');
  const prices = catalog.readPricing();
  const previous = catalog.readStock();
  const offer = xml.match(/<Предложение>[\s\S]*?<\/Предложение>/)![0].replace(/<Цены>[\s\S]*?<\/Цены>/, '');
  // Синтетические изменения полного пакета: новая доступность, ноль, затем пропуск поля.
  // Формат частичного пакета true по-прежнему зависит от образцов № 4.
  for (const quantity of ['50.2500', '0', null]) {
    t.mock.timers.tick(60_000);
    const before = catalog.readStock();
    const updated = offer.replace('<Количество>70</Количество>', quantity === null ? '' : `<Количество>${quantity}</Количество>`);
    await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
    await upload(app, cookie, 'offers.xml', xml.replace(/<Предложения>[\s\S]*?<\/Предложения>/, `<Предложения>${updated}</Предложения>`));
    const path = endpoint + 'import&filename=offers.xml';
    assert.match(await (await app.request(path, { headers: { Cookie: cookie } })).text(), /^progress\n/);
    assert.deepEqual(catalog.readStock(), before);
    assert.equal(await (await app.request(path, { headers: { Cookie: cookie } })).text(), 'success\n');
    const after = catalog.readStock();
    if (quantity === null) assert.deepEqual(after, before);
    else assert.deepEqual(after[0], { ...previous[0], quantity, updatedAt: new Date().toISOString() });
    assert.deepEqual(after.slice(1), previous.slice(1));
    assert.deepEqual(catalog.readPricing(), prices);
    assert.deepEqual(catalog.read(), products);
    t.mock.timers.tick(1_000);
    assert.equal(await (await app.request(path, { headers: { Cookie: cookie } })).text(), 'success\n');
    assert.deepEqual(catalog.readStock(), after);
  }
});

test('Ошибочные количество, ссылки, складская детализация и неподтверждённый частичный пакет сохраняют остатки и цены', async t => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  const xml = (await fixture('offers.xml')).toString('utf8');
  await upload(app, cookie, 'offers.xml', xml);
  await completeImport(app, cookie, 'offers.xml');
  const previous = catalog.readStock();
  const pricing = catalog.readPricing();
  const products = catalog.read();
  const cases = [
    xml.replace('<Количество>24</Количество>', '<Количество>NaN</Количество>'),
    xml.replace('<Количество>24</Количество>', '<Количество>1e3</Количество>'),
    xml.replace('<Количество>24</Количество>', '<Количество>24,5</Количество>'),
    xml.replace('<Количество>24</Количество>', '<Количество />'),
    xml.replace('<Количество>24</Количество>', '<Количество>24</Количество><Количество>25</Количество>'),
    xml.replace('<Количество>24</Количество>', '<Количество>24</Количество><Склад ИдСклада="магазин" КоличествоНаСкладе="999" />'),
    xml.replace('СодержитТолькоИзменения="false"', 'СодержитТолькоИзменения="true"'),
    xml.replace('<Ид>00000000-0000-4000-8000-000000000002</Ид>', '<Ид>unknown-product</Ид>'),
  ];
  for (const data of cases) {
    await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
    await upload(app, cookie, 'offers.xml', data.replace('<ЦенаЗаЕдиницу>150</ЦенаЗаЕдиницу>', '<ЦенаЗаЕдиницу>999</ЦенаЗаЕдиницу>'));
    let response = await app.request(endpoint + 'import&filename=offers.xml', { headers: { Cookie: cookie } });
    if (response.status === 200) {
      assert.match(await response.text(), /^progress\n/);
      response = await app.request(endpoint + 'import&filename=offers.xml', { headers: { Cookie: cookie } });
    }
    assert.ok(response.status === 422 || response.status === 409);
    assert.match(await response.text(), /^failure\n/);
    assert.deepEqual(catalog.readStock(), previous);
    assert.deepEqual(catalog.readPricing(), pricing);
    assert.deepEqual(catalog.read(), products);
  }
});

test('Обмен сохраняет точное количество в разных единицах раздельно, а изначально отсутствующее количество остаётся неизвестным', async t => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  const xml = (await fixture('offers.xml')).toString('utf8')
    .replace('<Количество>102.5</Количество>', '<Количество>9007199254740993.1200</Количество>')
    .replace('<Количество>96.4</Количество>', '');
  await upload(app, cookie, 'offers.xml', xml);
  await completeImport(app, cookie, 'offers.xml');
  const previous = catalog.readStock();
  assert.equal(previous.length, 5);
  assert.equal(previous[0]!.quantity, '9007199254740993.1200');
  assert.ok(!previous.some(entry => entry.productId === '00000000-0000-4000-8000-000000000003'));
  // Контролируемая смена базовой единицы предложения в новом полном пакете.
  const offer = xml.match(/<Предложение>[\s\S]*?<\/Предложение>/)![0]
    .replace('Код="625" НаименованиеПолное="Лист"', 'Код="pack" НаименованиеПолное="Упаковка"')
    .replace('<Количество>9007199254740993.1200</Количество>', '<Количество>2</Количество>');
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await upload(app, cookie, 'offers.xml', xml.replace(/<Предложения>[\s\S]*?<\/Предложения>/, `<Предложения>${offer}</Предложения>`));
  await completeImport(app, cookie, 'offers.xml');
  assert.deepEqual(catalog.readStock().filter(entry => entry.productId === previous[0]!.productId)
    .map(entry => [entry.quantity, entry.unitId, entry.unitName]), [
    ['9007199254740993.1200', '625', 'Лист'], ['2', 'pack', 'Упаковка'],
  ]);
  assert.deepEqual(catalog.readStock().filter(entry => entry.unitId !== 'pack'), previous);
});

test('Источник розничного вида обновляется из последнего полного пакета УНФ, старый идентификатор не остаётся активным', async t => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  const xml = (await fixture('offers.xml')).toString('utf8').replace('Контрольный вид цены', 'Розничная');
  await upload(app, cookie, 'offers.xml', xml);
  await completeImport(app, cookie, 'offers.xml');
  // Контролируемая вариация: новый Ид того же розничного вида в следующем полном пакете.
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await upload(app, cookie, 'offers.xml', xml.replaceAll('00000000-0000-4000-8000-000000000005', 'new-retail-id'));
  await completeImport(app, cookie, 'offers.xml');
  assert.deepEqual(catalog.readPricing().priceTypes, [{ id: 'new-retail-id', name: 'Розничная', currency: 'руб', vatIncluded: true }]);
  assert.equal(catalog.readPricing().prices.length, 6);
  assert.ok(catalog.readPricing().prices.every(price => price.priceTypeId === 'new-retail-id'));
});

test('Контролируемый пакет с двумя видами хранит цены раздельно и сохраняет десятичную точность и коэффициент', async t => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  // Синтетическое расширение реального образца; не подтверждает выгрузку нескольких видов из УНФ.
  const xml = (await fixture('offers.xml')).toString('utf8').replace('Контрольный вид цены', 'Розничная');
  const wholesale = xml.match(/<ТипЦены>[\s\S]*?<\/ТипЦены>/)![0]
    .replace('00000000-0000-4000-8000-000000000005', 'wholesale').replace('Розничная', 'Оптовая').replace('true', 'false');
  const changed = xml.replace('</ТипыЦен>', wholesale + '</ТипыЦен>')
    .replace(/<Цена>[\s\S]*?<\/Цена>/g, price => price + price.replace('00000000-0000-4000-8000-000000000005', 'wholesale')
      .replace(/<ЦенаЗаЕдиницу>[^<]+/, '<ЦенаЗаЕдиницу>9007199254740993.1200')
      .replace('<Валюта>руб</Валюта>', '<Валюта>EUR</Валюта>')
      .replace('<Коэффициент>1</Коэффициент>', '<Коэффициент>10</Коэффициент>'));
  await upload(app, cookie, 'offers.xml', changed);
  await completeImport(app, cookie, 'offers.xml');
  const published = catalog.readPricing();
  assert.deepEqual(published.priceTypes.map(type => [type.id, type.name]), [
    ['00000000-0000-4000-8000-000000000005', 'Розничная'], ['wholesale', 'Оптовая'],
  ]);
  assert.equal(published.prices.length, 12);
  const control = published.prices.filter(price => price.productId === '00000000-0000-4000-8000-000000000002');
  assert.deepEqual(control.map(price => [price.priceTypeId, price.amount, price.currency, price.coefficient, price.vat]), [
    ['00000000-0000-4000-8000-000000000005', '150', 'руб', '1', { included: true, rate: '22' }],
    ['wholesale', '9007199254740993.1200', 'EUR', '10', { included: false, rate: '22' }],
  ]);
});

test('Успешное обновление цены публикует ноль, сохраняет пропущенные значения и их время; повтор import не меняет результат', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-20T18:00:00Z').getTime() });
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  const products = catalog.read();
  const xml = (await fixture('offers.xml')).toString('utf8');
  await upload(app, cookie, 'offers.xml', xml);
  await completeImport(app, cookie, 'offers.xml');
  const previous = catalog.readPricing();
  const onlyOffer = xml.match(/<Предложение>[\s\S]*?<\/Предложение>/)![0].replace('<ЦенаЗаЕдиницу>150', '<ЦенаЗаЕдиницу>0.0000');
  // Вариация полного пакета с одним переданным предложением. Формат true пока не подтверждён.
  const changed = xml.replace(/<Предложения>[\s\S]*?<\/Предложения>/, `<Предложения>${onlyOffer}</Предложения>`);
  t.mock.timers.tick(60_000);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await upload(app, cookie, 'offers.xml', changed);
  const path = endpoint + 'import&filename=offers.xml';
  assert.match(await (await app.request(path, { headers: { Cookie: cookie } })).text(), /^progress\n/);
  assert.deepEqual(catalog.readPricing(), previous);
  assert.equal(await (await app.request(path, { headers: { Cookie: cookie } })).text(), 'success\n');
  const updated = catalog.readPricing();
  assert.equal(updated.prices[0]!.amount, '0.0000');
  assert.equal(updated.prices[0]!.updatedAt, '2026-11-20T18:01:00.000Z');
  assert.deepEqual(updated.prices.slice(1), previous.prices.slice(1));
  assert.deepEqual(catalog.read(), products);
  t.mock.timers.tick(60_000);
  assert.equal(await (await app.request(path, { headers: { Cookie: cookie } })).text(), 'success\n');
  assert.deepEqual(catalog.readPricing(), updated);
});

test('Ошибочные цены и неподтверждённый частичный пакет сохраняют опубликованные цены, определения и время', async t => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  const xml = (await fixture('offers.xml')).toString('utf8');
  await upload(app, cookie, 'offers.xml', xml);
  await completeImport(app, cookie, 'offers.xml');
  const previous = catalog.readPricing();
  const firstPrice = xml.match(/<Цена>[\s\S]*?<\/Цена>/)![0];
  const firstType = xml.match(/<ТипЦены>[\s\S]*?<\/ТипЦены>/)![0];
  const invalid = [
    xml.replace('СодержитТолькоИзменения="false"', 'СодержитТолькоИзменения="true"'),
    xml.replace('<ЦенаЗаЕдиницу>150', '<ЦенаЗаЕдиницу>999').replace('<ЦенаЗаЕдиницу>22900', '<ЦенаЗаЕдиницу>NaN'),
    xml.replace('<ЦенаЗаЕдиницу>150', '<ЦенаЗаЕдиницу>-1'),
    xml.replace('<Коэффициент>1', '<Коэффициент>0'),
    xml.replace('<Коэффициент>1', '<Коэффициент>1e2'),
    xml.replace(firstPrice, firstPrice + firstPrice),
    xml.replace(firstType, firstType + firstType),
    xml.replace('<ИдТипаЦены>00000000-0000-4000-8000-000000000005', '<ИдТипаЦены>unknown'),
    xml.replace('<УчтеноВСумме>true', '<УчтеноВСумме>unknown'),
  ];
  for (const data of invalid) {
    await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
    await upload(app, cookie, 'offers.xml', data);
    const response = await app.request(endpoint + 'import&filename=offers.xml', { headers: { Cookie: cookie } });
    assert.equal(response.status, 422);
    assert.match(await response.text(), /^failure\n/);
    assert.deepEqual(catalog.readPricing(), previous);
  }
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await upload(app, cookie, 'offers.xml', xml.replaceAll('00000000-0000-4000-8000-000000000002', 'unknown-product'));
  const path = endpoint + 'import&filename=offers.xml';
  assert.match(await (await app.request(path, { headers: { Cookie: cookie } })).text(), /^progress\n/);
  assert.equal((await app.request(path, { headers: { Cookie: cookie } })).status, 409);
  assert.deepEqual(catalog.readPricing(), previous);
});

test('Непереданные реквизиты цены и НДС остаются неизвестными, даже если валюта задана у вида цены', async t => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  const products = (await fixture('import.xml')).toString('utf8').replace(/<СтавкиНалогов>[\s\S]*?<\/СтавкиНалогов>/g, '');
  await upload(app, cookie, 'import.xml', products);
  await completeImport(app, cookie, 'import.xml');
  const offers = (await fixture('offers.xml')).toString('utf8').replace(/<Налог>[\s\S]*?<\/Налог>/g, '')
    .replace(/<Цена>[\s\S]*?<\/Цена>/g, price => price.replace(/<(Валюта|Единица|Коэффициент)>[^<]*<\/\1>/g, ''));
  await upload(app, cookie, 'offers.xml', offers);
  await completeImport(app, cookie, 'offers.xml');
  const pricing = catalog.readPricing();
  assert.equal(pricing.priceTypes[0]!.currency, 'руб');
  assert.equal(pricing.priceTypes[0]!.vatIncluded, null);
  assert.equal(pricing.prices[0]!.amount, '150');
  assert.equal(pricing.prices[0]!.unitId, '625');
  for (const price of pricing.prices) {
    assert.equal(price.currency, null);
    assert.equal(price.unitName, null);
    assert.equal(price.coefficient, null);
    assert.equal(price.vat, null);
  }
});

test('Описание из УНФ связано с товаром, а пустое описание не заменяется выдуманным текстом', async (t) => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  assert.deepEqual(catalog.read().map(item => ({ id: item.productId, description: item.description })), [
    { id: '00000000-0000-4000-8000-000000000002', description: null },
    { id: '00000000-0000-4000-8000-000000000003', description: null },
    { id: '00000000-0000-4000-8000-000000000004', description: 'Описание контрольного товара' },
  ]);
});

test('Свойства связаны с товаром по Ид и показывают названия значений из классификатора', async (t) => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await upload(app, cookie, 'import.xml', await fixture('content.xml'));
  await uploadImages(app, cookie, ['image-001.jpg', 'image-002.jpg', 'image-003.jpg', 'image-004.jpg']);
  await completeImport(app, cookie, 'import.xml');
  assert.deepEqual(catalog.read().map(item => ({ id: item.productId, properties: item.properties })), [
    { id: '00000000-0000-4000-8000-000000000005', properties: [
      { id: '00000000-0000-4000-8000-000000000010', name: 'Производитель', values: ['Марка А'] },
      { id: '00000000-0000-4000-8000-000000000011', name: 'Установка', values: ['Способ А'] },
    ] },
    { id: '00000000-0000-4000-8000-000000000006', properties: [
      { id: '00000000-0000-4000-8000-000000000010', name: 'Производитель', values: ['Марка Б'] },
      { id: '00000000-0000-4000-8000-000000000011', name: 'Установка', values: ['Способ А'] },
    ] },
    { id: '00000000-0000-4000-8000-000000000007', properties: [
      { id: '00000000-0000-4000-8000-000000000012', name: 'Предмет', values: ['Предмет А'] },
    ] },
  ]);
});

test('Несколько фотографий публикуются вместе с товаром после success и доступны через общий контракт', async (t) => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await upload(app, cookie, 'import.xml', await fixture('content.xml'));
  for (const filename of ['image-001.jpg', 'image-002.jpg', 'image-003.jpg', 'image-004.jpg']) {
    await upload(app, cookie, `import_files/${filename}`, await fixture(`import_files/${filename}`));
  }
  const pending = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
  assert.match(await pending.text(), /^progress\n/);
  assert.deepEqual(catalog.read(), []);
  const success = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
  assert.equal(await success.text(), 'success\n');
  const items = catalog.read();
  assert.deepEqual(items.map(item => item.images?.length), [1, 1, 2]);
  const image = items[2]!.images[1]!;
  assert.equal(image.url, `/api/catalog-images/${image.id}`);
  assert.deepEqual(catalog.readImage(image.id), {
    contentType: 'image/jpeg', data: new Uint8Array(await fixture('import_files/image-004.jpg')),
  });
  assert.notEqual(items[0]!.images[0]!.id, items[1]!.images[0]!.id);
});

test('Пустое значение справочного свойства из фактической выгрузки не выдаётся за название или идентификатор', async (t) => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  const xml = (await fixture('content.xml')).toString('utf8')
    .replace('<Значение>00000000-0000-4000-8000-000000000023</Значение>', '<Значение />');
  await upload(app, cookie, 'import.xml', xml);
  await uploadImages(app, cookie, ['image-001.jpg', 'image-002.jpg', 'image-003.jpg', 'image-004.jpg']);
  await completeImport(app, cookie, 'import.xml');
  assert.deepEqual(catalog.read()[2]!.properties, []);
});

test('Полный обмен обновляет переданное содержимое, сохраняет пропущенные поля и не оставляет старые ссылки на фото', async (t) => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  const xml = (await fixture('content.xml')).toString('utf8');
  await upload(app, cookie, 'import.xml', xml);
  await uploadImages(app, cookie, ['image-001.jpg', 'image-002.jpg', 'image-003.jpg', 'image-004.jpg']);
  await completeImport(app, cookie, 'import.xml');
  const previous = catalog.read();
  const oldImage = previous[2]!.images[0]!;
  // Контролируемая вариация полного образца; это не подтверждение контракта частичного обмена.
  const changed = xml.replace('<Описание>Описание товара А</Описание>', '<Описание />')
    .replace('<Описание>Описание товара Б</Описание>', '<Описание>Новое описание Б</Описание>')
    .replace('<Значение>00000000-0000-4000-8000-000000000020</Значение>', '<Значение>00000000-0000-4000-8000-000000000021</Значение>')
    .replace('<Значение>00000000-0000-4000-8000-000000000023</Значение>', '<Значение />')
    .replace('<Картинка>import_files/image-004.jpg</Картинка>', '');
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await upload(app, cookie, 'import.xml', changed);
  // Заменённые байты под тем же именем файла должны опубликоваться только вместе с карточкой.
  const replacement = await fixture('import_files/image-001.jpg');
  await upload(app, cookie, 'import_files/image-003.jpg', replacement);
  const staged = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
  assert.match(await staged.text(), /^progress\n/);
  assert.deepEqual(catalog.read(), previous);
  assert.deepEqual(catalog.readImage(oldImage.id)?.data, new Uint8Array(await fixture('import_files/image-003.jpg')));
  const success = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
  assert.equal(await success.text(), 'success\n');
  const updated = catalog.read();
  assert.equal(updated[0]!.description, null);
  assert.deepEqual(updated[0]!.properties[0]!.values, ['Марка Б']);
  assert.equal(updated[1]!.description, 'Новое описание Б');
  assert.deepEqual(updated[2]!.properties, []);
  assert.equal(updated[2]!.images.length, 1);
  assert.deepEqual(catalog.readImage(updated[2]!.images[0]!.id)?.data, new Uint8Array(replacement));
  assert.equal(catalog.readImage(oldImage.id), null);
  assert.equal(catalog.readImage(previous[2]!.images[1]!.id), null);
  const omitted = changed.replace(/<Описание[\s\S]*?<\/Описание>|<Описание\s*\/>/g, '')
    .replace(/<ЗначенияСвойств>[\s\S]*?<\/ЗначенияСвойств>/g, '')
    .replace(/<Картинка>[\s\S]*?<\/Картинка>/g, '');
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await upload(app, cookie, 'import.xml', omitted);
  await completeImport(app, cookie, 'import.xml');
  const content = () => catalog.read().map(({ description, properties, images }) => ({ description, properties, images }));
  assert.deepEqual(content(), updated.map(({ description, properties, images }) => ({ description, properties, images })));
});

test('Ошибочное содержимое, недостающее фото и неподтверждённое частичное сообщение сохраняют карточки, фото и время', async (t) => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  const xml = (await fixture('content.xml')).toString('utf8');
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await upload(app, cookie, 'import.xml', xml);
  await uploadImages(app, cookie, ['image-001.jpg', 'image-002.jpg', 'image-003.jpg', 'image-004.jpg']);
  await completeImport(app, cookie, 'import.xml');
  const previous = catalog.read();
  const imageId = previous[0]!.images[0]!.id;
  const image = catalog.readImage(imageId);
  for (const [name, changed, badImage] of [
    ['неизвестное свойство', xml.replace('<Ид>00000000-0000-4000-8000-000000000012</Ид><Значение>', '<Ид>unknown</Ид><Значение>'), false],
    ['неизвестное значение', xml.replace('<Значение>00000000-0000-4000-8000-000000000023</Значение>', '<Значение>unknown</Значение>'), false],
    ['дублированное описание', xml.replace('<Описание />', '<Описание /><Описание />'), false],
    ['внешний адрес фото', xml.replace('import_files/image-004.jpg', 'https://example.org/picture.jpg'), false],
    ['выход из каталога', xml.replace('import_files/image-004.jpg', 'import_files/../picture.jpg'), false],
    ['отсутствующий файл', xml.replace('import_files/image-004.jpg', 'import_files/missing.jpg'), false],
    ['HTML вместо изображения', xml, true],
    ['неподтверждённый сигнал удаления всех фото', xml.replace('<Картинка>import_files/image-004.jpg</Картинка>', '<Картинка />'), false],
    ['частичное сообщение', xml.replace('СодержитТолькоИзменения="false"', 'СодержитТолькоИзменения="true"'), false],
  ] as const) {
    await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
    await upload(app, cookie, 'import.xml', changed.replace('Описание товара А', 'Не должно опубликоваться'));
    if (badImage) await upload(app, cookie, 'import_files/image-004.jpg', '<html>not an image</html>');
    let response = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
    if (response.status === 200) {
      assert.match(await response.text(), /^progress\n/);
      response = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
    }
    assert.equal(response.status, 422, name);
    assert.match(await response.text(), /^failure\n/);
    assert.deepEqual(catalog.read(), previous, name);
    assert.deepEqual(catalog.readImage(imageId), image, name);
  }
});

test('Повреждённый или несовместимый XML сохраняет последние успешные товары и их ненулевое время обновления', async (t) => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  const xml = (await fixture('import.xml')).toString('utf8');
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', xml);
  await completeImport(app, cookie, 'import.xml');
  const previous = catalog.read();
  assert.ok(previous[0]?.updatedAt.product);
  const cases = [
    { name: 'оборванный XML', data: xml.slice(0, -100) },
    { name: 'иная версия', data: xml.replace('ВерсияСхемы="2.08"', 'ВерсияСхемы="9.99"') },
    { name: 'иной namespace', data: xml.replace('urn:1C.ru:commerceml_210', 'urn:other') },
    { name: 'частичная выгрузка', data: xml.replace('СодержитТолькоИзменения="false"', 'СодержитТолькоИзменения="true"') },
    { name: 'неизвестный сигнал удаления', data: xml.replace('<Товар>', '<Товар Статус="Удален">') },
    { name: 'дублирующий идентификатор', data: xml.replaceAll('00000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002') },
    { name: 'нет единицы', data: xml.replace('Код="625"', '') },
    { name: 'DTD', data: xml.replace('?>', '?><!DOCTYPE КоммерческаяИнформация [<!ENTITY x "expanded">]>') },
    { name: 'невалидный UTF-8', data: Buffer.concat([Buffer.from(xml), Buffer.from([0xff])]) },
  ];
  for (const scenario of cases) {
    await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
    await upload(app, cookie, 'import.xml', scenario.data);
    const rejected = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
    assert.equal(rejected.status, 422, scenario.name);
    assert.match(await rejected.text(), /^failure\n/);
    assert.deepEqual(catalog.read(), previous, scenario.name);
  }
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await upload(app, cookie, 'import.xml', xml.replaceAll('00000000-0000-4000-8000-000000000001', 'foreign-catalog'));
  const staged = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
  assert.match(await staged.text(), /^progress\n/);
  const rejected = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
  assert.equal(rejected.status, 409);
  assert.match(await rejected.text(), /^failure\n/);
  assert.deepEqual(catalog.read(), previous);
});

test('Опубликованный контракт сохраняется после перезапуска; повторная выгрузка не создаёт дублей', async (t) => {
  const databasePath = join(tmpdir(), `unf-exchange-${randomUUID()}.sqlite`);
  const first = createCatalogStore(databasePath);
  let published;
  let pricing;
  let stock;
  let variants;
  try {
    const app = await startPortal(t, { catalogStore: first, exchange: { credentials: exchangeCredentials } });
    const cookie = await beginExchange(app);
    await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
    await uploadImages(app, cookie);
    await upload(app, cookie, 'import.xml', await fixture('import.xml'));
    await completeImport(app, cookie, 'import.xml');
    await upload(app, cookie, 'offers.xml', await fixture('offers.xml'));
    await completeImport(app, cookie, 'offers.xml');
    published = first.read();
    pricing = first.readPricing();
    stock = first.readStock();
    variants = first.readVariants();
    await app.stop();
  } finally { first.close(); }
  const reopened = createCatalogStore(databasePath);
  try {
    assert.deepEqual(reopened.read(), published);
    assert.deepEqual(reopened.readPricing(), pricing);
    assert.deepEqual(reopened.readStock(), stock);
    assert.deepEqual(reopened.readVariants(), variants);
    assert.deepEqual(reopened.readImage(variants[0]!.images[0]!.id)?.data,
      new Uint8Array(await fixture('import_files/image-002.jpg')));
    const image = published[2]!.images[0]!;
    assert.deepEqual(reopened.readImage(image.id)?.data, new Uint8Array(await fixture('import_files/image-001.jpg')));
    const app = await startPortal(t, { catalogStore: reopened, exchange: { credentials: exchangeCredentials } });
    const cookie = await beginExchange(app);
    await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
    await uploadImages(app, cookie);
    await upload(app, cookie, 'import.xml', await fixture('import.xml'));
    await completeImport(app, cookie, 'import.xml');
    // Обновление товаров не стирает цены/остатки и не обновляет их время.
    assert.deepEqual(reopened.readPricing(), pricing);
    assert.deepEqual(reopened.readStock(), stock);
    assert.deepEqual(reopened.readVariants(), variants);
    assert.deepEqual(reopened.read().map(item => [item.productId, item.name, item.unit]), published.map(item => [item.productId, item.name, item.unit]));
    await app.stop();
  } finally {
    reopened.close();
    await rm(databasePath, { force: true });
  }
});

test('Повторная передача того же каталога в новом сеансе сохраняет значения без дублей и обновляет время успешной обработки', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-20T18:00:00Z').getTime() });
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const xml = await fixture('import.xml');
  const first = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: first } });
  await uploadImages(app, first);
  await upload(app, first, 'import.xml', xml);
  await completeImport(app, first, 'import.xml');
  const published = catalog.read();
  assert.equal(published.length, 3);
  t.mock.timers.tick(60_000);
  const second = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: second } });
  await upload(app, second, 'import.xml', xml);
  await completeImport(app, second, 'import.xml');
  assert.deepEqual(catalog.read(), published.map(item => ({
    ...item, updatedAt: { ...item.updatedAt, product: '2026-11-20T18:01:00.000Z' },
  })));
});

test('Полная выгрузка добавляет и обновляет товары после success, сохраняя идентичность и единицы остальных товаров', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-20T18:00:00Z').getTime() });
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  const xml = (await fixture('import.xml')).toString('utf8');
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await uploadImages(app, cookie);
  await upload(app, cookie, 'import.xml', xml);
  await completeImport(app, cookie, 'import.xml');
  const previous = catalog.read();
  // Контролируемая вариация полного образца: новый товар и изменение существующего.
  const changed = xml.replaceAll('Товар контрольный А', 'Товар контрольный А — обновлён')
    .replace('Код="625" НаименованиеПолное="Лист"', 'Код="796" НаименованиеПолное="Штука"')
    .replace('</Товары>', `<Товар><Ид>00000000-0000-4000-8000-000000000009</Ид>
      <Наименование>Новый товар</Наименование><БазоваяЕдиница Код="006" НаименованиеПолное="Метр"/>
      </Товар></Товары>`);
  t.mock.timers.tick(60_000);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  await upload(app, cookie, 'import.xml', changed);
  const pending = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
  assert.match(await pending.text(), /^progress\n/);
  assert.deepEqual(catalog.read(), previous);
  const completed = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
  assert.equal(await completed.text(), 'success\n');
  const published = catalog.read();
  assert.equal(published.length, 4);
  assert.equal(published[0]?.name, 'Товар контрольный А — обновлён');
  assert.deepEqual(published[0]?.unit, { id: '796', name: 'Штука' });
  assert.equal(published[0]?.updatedAt.product, '2026-11-20T18:01:00.000Z');
  assert.deepEqual(published.slice(1, 3), previous.slice(1, 3).map(item => ({
    ...item, updatedAt: { ...item.updatedAt, product: '2026-11-20T18:01:00.000Z' },
  })));
  assert.equal(published[3]?.name, 'Новый товар');
  assert.deepEqual(published[3]?.unit, { id: '006', name: 'Метр' });
  assert.equal(published[3]?.updatedAt.product, '2026-11-20T18:01:00.000Z');
});

test('Сеанс вмещает 162 изображения фактического комплекта и два XML, публикует только связанные изображения', async (t) => {
  const catalog = createCatalogStore();
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog, exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  // Проверяется вместимость сеанса по фактическому числу файлов. Это не тест декодирования JPEG.
  const image = await fixture('import_files/image-001.jpg');
  for (let index = 1; index <= 162; index++) await upload(app, cookie, `import_files/image-${String(index).padStart(3, '0')}.jpg`, image);
  await upload(app, cookie, 'import.xml', await fixture('import.xml'));
  await completeImport(app, cookie, 'import.xml');
  await upload(app, cookie, 'offers.xml', await fixture('offers.xml'));
  await completeImport(app, cookie, 'offers.xml');
  assert.equal(catalog.read().length, 3);
});

test('Обмен требует отдельную авторизацию и возвращает параметры сеанса по протоколу 1С', async (t) => {
  const app = await startPortal(t, { exchange: { credentials: exchangeCredentials } });
  const denied = await app.request(endpoint + 'checkauth');
  assert.equal(denied.status, 401);
  assert.match(await denied.text(), /^failure\n/);

  const authenticated = await app.request(endpoint + 'checkauth', { headers: { Authorization: authorization } });
  assert.equal(authenticated.status, 200);
  const [status, name, token] = (await authenticated.text()).trim().split('\n');
  assert.equal(status, 'success');
  assert.equal(name, 'unf_exchange');
  assert.match(token!, /^[a-f0-9]{64}$/);
  assert.equal(authenticated.headers.get('cache-control'), 'no-store');

  const initialized = await app.request(endpoint + 'init', { headers: { Cookie: `${name}=${token}` } });
  assert.equal(initialized.status, 200);
  assert.equal(await initialized.text(), 'zip=no\nfile_limit=1048576\n');
  const noSession = await app.request(endpoint + 'init');
  assert.equal(noSession.status, 401);
  assert.match(await noSession.text(), /^failure\n/);
});

test('Схема HTTP Basic не зависит от регистра', async (t) => {
  const app = await startPortal(t, { exchange: { credentials: exchangeCredentials } });
  for (const scheme of ['basic', 'BASIC']) {
    const response = await app.request(endpoint + 'checkauth', {
      headers: { Authorization: authorization.replace('Basic', scheme) },
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /^success\nunf_exchange\n[a-f0-9]{64}\n$/);
  }
});

test('Части файла принимаются после init, а несовместимый XML не меняет опубликованный каталог', async (t) => {
  const app = await startPortal(t, { exchange: { credentials: exchangeCredentials } });
  const staff = await loginAs(app);
  const company = await addCounterparty(app, staff, 'АО Контроль');
  const user = await addUser(app, staff, 'control-user', company);
  await app.request(`/api/access/users/${user}/grant`, json({}, staff));
  const portalCookie = await loginAs(app, { login: 'control-user', password: portalPassword });
  const catalog = () => app.request('/api/catalog', { headers: { Cookie: portalCookie } }).then(response => response.json());
  const previous = await catalog();
  const cookie = await beginExchange(app);
  // Это произвольный неподтверждённый XML, а не образец выгрузки УНФ.
  const file = (body: string) => app.request(endpoint + 'file&filename=import.xml', {
    method: 'POST', headers: { Cookie: cookie, Origin: '', 'Content-Type': 'application/octet-stream' }, body,
  });
  const beforeInit = await file('<root>');
  assert.equal(beforeInit.status, 409);
  assert.match(await beforeInit.text(), /^failure\n/);
  assert.equal((await app.request(endpoint + 'init', { headers: { Cookie: cookie } })).status, 200);
  for (const part of ['<root>', 'Контрольный файл', '</root>']) {
    const uploaded = await file(part);
    assert.equal(uploaded.status, 200);
    assert.equal(await uploaded.text(), 'success\n');
    assert.deepEqual(await catalog(), previous);
  }
  const imported = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
  assert.equal(imported.status, 422);
  assert.match(await imported.text(), /^failure\n/);
  assert.deepEqual(await catalog(), previous);
});

test('Отклонённая часть файла возвращает failure и позволяет продолжить сеанс', async (t) => {
  const app = await startPortal(t, { exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  const send = (body: string) => app.request(endpoint + 'file&filename=import.xml', {
    method: 'POST', headers: { Cookie: cookie, Origin: '' }, body,
  });
  const tooLarge = await send('a'.repeat(1048577));
  assert.equal(tooLarge.status, 413);
  assert.match(await tooLarge.text(), /^failure\n/);
  const missing = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: cookie } });
  assert.equal(missing.status, 404);
  const empty = await send('');
  assert.equal(empty.status, 400);
  assert.match(await empty.text(), /^failure\n/);
  const accepted = await send('<root/>');
  assert.equal(accepted.status, 200);
  assert.equal(await accepted.text(), 'success\n');
});

test('Пароль и сеанс портала не дают доступ к обмену; повторные неверные пароли ограничиваются', async (t) => {
  const app = await startPortal(t, { exchange: { credentials: exchangeCredentials } });
  const staff = await loginAs(app);
  const denied = await app.request(endpoint + 'init', { headers: { Cookie: staff } });
  assert.equal(denied.status, 401);
  const wrong = `Basic ${Buffer.from('operator:test-only-strong-password').toString('base64')}`;
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await app.request(endpoint + 'checkauth', { headers: { Authorization: wrong } });
    assert.equal(response.status, 401);
  }
  const limited = await app.request(endpoint + 'checkauth', { headers: { Authorization: wrong } });
  assert.equal(limited.status, 429);
  assert.match(await limited.text(), /^failure\n/);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await app.request('/api/access', { headers: { Cookie: staff } })).status, 200);
});

test('Файлы изолированы между сеансами, повторный init очищает загрузку, а cookie обмена не открывает каталог', async (t) => {
  const app = await startPortal(t, { exchange: { credentials: exchangeCredentials } });
  const first = await beginExchange(app);
  const second = await beginExchange(app);
  for (const cookie of [first, second]) await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  const uploaded = await app.request(endpoint + 'file&filename=import.xml', {
    method: 'POST', headers: { Cookie: first }, body: '<root/>',
  });
  assert.equal(uploaded.status, 200);
  const own = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: first } });
  assert.equal(own.status, 422);
  assert.match(await own.text(), /^failure\n/);
  const foreign = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: second } });
  assert.equal(foreign.status, 404);
  assert.match(await foreign.text(), /^failure\n/);
  await app.request(endpoint + 'init', { headers: { Cookie: first } });
  const reset = await app.request(endpoint + 'import&filename=import.xml', { headers: { Cookie: first } });
  assert.equal(reset.status, 404);
  const catalog = await app.request('/api/catalog', { headers: { Cookie: first } });
  assert.equal(catalog.status, 401);
});

test('Неизвестные операции и небезопасные имена дают ошибку протокола; ненастроенный обмен недоступен', async (t) => {
  const disabled = await startPortal(t);
  const unavailable = await disabled.request(endpoint + 'checkauth', { headers: { Authorization: authorization } });
  assert.equal(unavailable.status, 503);
  assert.equal(await unavailable.text(), 'failure\nОбмен не настроен\n');
  const app = await startPortal(t, { exchange: { credentials: exchangeCredentials } });
  const cookie = await beginExchange(app);
  await app.request(endpoint + 'init', { headers: { Cookie: cookie } });
  for (const filename of ['../import.xml', '/import.xml', 'C:\\import.xml', 'nested/../../import.xml', 'a\n.xml', '']) {
    const response = await app.request(endpoint + `file&filename=${encodeURIComponent(filename)}`, {
      method: 'POST', headers: { Cookie: cookie }, body: '<root/>',
    });
    assert.equal(response.status, 400, filename);
    assert.match(await response.text(), /^failure\n/);
  }
  for (const path of ['/1c_exchange.php?type=sale&mode=query', endpoint + 'unknown']) {
    const response = await app.request(path, { headers: { Cookie: cookie } });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /^failure\n/);
  }
  const wrongMethod = await app.request(endpoint + 'file&filename=import.xml', { headers: { Cookie: cookie } });
  assert.equal(wrongMethod.status, 405);
  assert.match(await wrongMethod.text(), /^failure\n/);
});
