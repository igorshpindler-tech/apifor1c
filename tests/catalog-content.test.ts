import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { prepareCatalog } from '../src/catalog.ts';
import { createCatalogStore } from '../src/catalog-store.ts';
import { addCounterparty, addUser, json, loginAs, portalPassword, preparedCatalog, startPortal } from './helpers.ts';

test('Подготовленная карточка показывает описание, несколько фото и свойства; изображения требуют действующего допуска', async (t) => {
  const imageId = 'a'.repeat(64);
  const imageUrl = `/api/catalog-images/${imageId}`;
  const bytes = new Uint8Array(await readFile(new URL('./fixtures/unf-3.0.13.251/import_files/image-001.jpg', import.meta.url)));
  const items = prepareCatalog(preparedCatalog);
  items[0] = { ...items[0]!, description: 'Первая строка\n<script>опасный текст</script>',
    images: [{ id: imageId, url: imageUrl }, { id: 'b'.repeat(64), url: `/api/catalog-images/${'b'.repeat(64)}` }],
    properties: [{ id: 'material', name: 'Материал <основа>', values: ['Сталь & цинк'] }],
  };
  const imageData = { contentType: 'image/jpeg' as const, data: bytes };
  const catalog = createCatalogStore(':memory:', items, { images: new Map([[imageId, imageData], ['b'.repeat(64), imageData]]) });
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog });
  assert.equal((await app.request(imageUrl)).status, 401);
  const staff = await loginAs(app);
  assert.equal((await app.request(imageUrl, { headers: { Cookie: staff } })).status, 403);
  const company = await addCounterparty(app, staff, 'АО Контроль');
  const user = await addUser(app, staff, 'content-user', company);
  const cookie = await loginAs(app, { login: 'content-user', password: portalPassword });
  assert.equal((await app.request(imageUrl, { headers: { Cookie: cookie } })).status, 403);
  await app.request(`/api/access/users/${user}/grant`, json({}, staff));
  const api = await app.request('/api/catalog/fastener-01', { headers: { Cookie: cookie } });
  assert.deepEqual((await api.json()).item, items[0]);
  const card = await app.request('/catalog/fastener-01', { headers: { Cookie: cookie } });
  const html = await card.text();
  assert.match(html, /Первая строка\n&lt;script&gt;опасный текст&lt;\/script&gt;/);
  assert.match(html, /Материал &lt;основа&gt;/);
  assert.match(html, /Сталь &amp; цинк/);
  assert.equal([...html.matchAll(/<img /g)].length, 2);
  assert.ok(html.includes(`src="${imageUrl}"`));
  assert.doesNotMatch(html, /<script>|<textarea|contenteditable/);
  const image = await app.request(imageUrl, { headers: { Cookie: cookie } });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  assert.equal(image.headers.get('cache-control'), 'no-store');
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(new Uint8Array(await image.arrayBuffer()), bytes);
  assert.equal((await app.request(`/api/catalog-images/${'c'.repeat(64)}`, { headers: { Cookie: cookie } })).status, 404);
  const empty = await app.request('/catalog/cable-02', { headers: { Cookie: cookie } });
  const emptyHtml = await empty.text();
  assert.match(emptyHtml, /Описание не передано/);
  assert.match(emptyHtml, /Фотографии не переданы/);
  assert.match(emptyHtml, /Свойства не переданы/);
  assert.doesNotMatch(emptyHtml, /<img |Первая строка|Сталь/);
  await app.request(`/api/access/users/${user}/revoke`, json({}, staff));
  assert.equal((await app.request(imageUrl, { headers: { Cookie: cookie } })).status, 401);
});
