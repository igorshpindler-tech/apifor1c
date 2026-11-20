import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCatalogStore } from '../src/catalog-store.ts';
import { addCounterparty, addUser, form, json, loginAs, portalPassword, sessionCookie, staffCredentials, startPortal } from './helpers.ts';

test('Подготовленный контракт опубликованного товара показывает единицу и время в API и закрытой карточке без обмена', async (t) => {
  const product = {
    productId: '00000000-0000-4000-8000-000000000002', variantId: null, name: 'Товар контрольный А',
    unit: { id: '625', name: 'Лист' }, description: null, properties: [], images: [], price: null, availableStock: null,
    updatedAt: { product: '2026-11-20T18:00:00.000Z', price: null, stock: null },
  };
  const catalog = createCatalogStore(':memory:', [product]);
  t.after(() => catalog.close());
  const app = await startPortal(t, { catalogStore: catalog });
  const staff = await loginAs(app);
  const company = await addCounterparty(app, staff, 'АО Контроль');
  const user = await addUser(app, staff, 'control-user', company);
  await app.request(`/api/access/users/${user}/grant`, json({}, staff));
  const cookie = await loginAs(app, { login: 'control-user', password: portalPassword });
  const api = await app.request(`/api/catalog/${product.productId}`, { headers: { Cookie: cookie } });
  assert.equal(api.status, 200);
  assert.deepEqual((await api.json()).item, product);
  for (const path of ['/catalog', `/catalog/${product.productId}`]) {
    const response = await app.request(path, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /Товар контрольный А/);
    assert.match(html, /Лист/);
    assert.match(html, /datetime="2026-11-20T18:00:00.000Z"/);
    assert.doesNotMatch(html, /Демонстрационные данные/);
  }
});

test('Закрытые страницы показывают каталог и карточку только допущенному пользователю', async (t) => {
  const app = await startPortal(t);
  const loginPage = await app.request('/login');
  assert.equal(loginPage.status, 200);
  assert.match(await loginPage.text(), /Войти в каталог/);
  for (const path of ['/catalog', '/catalog/fastener-01']) {
    const response = await app.request(path);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/login');
    assert.doesNotMatch(await response.text(), /Крепёж оцинкованный/);
  }
  const staff = await loginAs(app);
  const company = await addCounterparty(app, staff, 'АО Север');
  const user = await addUser(app, staff, 'north-user', company);
  const pending = await loginAs(app, { login: 'north-user', password: portalPassword });
  const denied = await app.request('/catalog', { headers: { Cookie: pending } });
  assert.equal(denied.status, 403);
  assert.doesNotMatch(await denied.text(), /Крепёж оцинкованный/);
  await app.request(`/api/access/users/${user}/grant`, json({}, staff));
  const list = await app.request('/catalog', { headers: { Cookie: pending } });
  assert.equal(list.status, 200);
  assert.match(await list.text(), /Крепёж оцинкованный/);
  const card = await app.request('/catalog/fastener-01', { headers: { Cookie: pending } });
  assert.equal(card.status, 200);
  const html = await card.text();
  assert.match(html, /Крепёж оцинкованный/);
  assert.match(html, /шт\./);
  assert.match(html, /Цена не передана/);
  assert.match(html, /Нет сведений об остатке/);
});

test('Сотрудник выдаёт доступ через формы, пользователь входит в каталог и выходит', async (t) => {
  const app = await startPortal(t);
  const staffLogin = await app.request('/login', form(staffCredentials));
  assert.equal(staffLogin.status, 303);
  assert.equal(staffLogin.headers.get('location'), '/access');
  const staff = sessionCookie(staffLogin);
  const accessPage = await app.request('/access', { headers: { Cookie: staff } });
  assert.equal(accessPage.status, 200);
  assert.match(await accessPage.text(), /Управление доступом/);
  const company = await app.request('/access/counterparties', form({ name: 'ООО Восток', verified: 'on' }, staff));
  assert.equal(company.status, 303);
  const directory = await (await app.request('/api/access', { headers: { Cookie: staff } })).json();
  assert.equal(directory.counterparties[0].name, 'ООО Восток');
  const created = await app.request('/access/users', form({ login: 'east-user', password: portalPassword, counterpartyId: directory.counterparties[0].id }, staff));
  assert.equal(created.status, 303);
  const users = await (await app.request('/api/access', { headers: { Cookie: staff } })).json();
  const userId = users.users[0].id;
  const grant = await app.request(`/access/users/${userId}/grant`, form({}, staff));
  assert.equal(grant.status, 303);
  const userLogin = await app.request('/login', form({ login: 'east-user', password: portalPassword }));
  assert.equal(userLogin.headers.get('location'), '/catalog');
  const cookie = sessionCookie(userLogin);
  assert.equal((await app.request('/catalog', { headers: { Cookie: cookie } })).status, 200);
  const logout = await app.request('/logout', form({}, cookie));
  assert.equal(logout.status, 303);
  assert.equal(logout.headers.get('location'), '/login');
  assert.equal((await app.request('/api/catalog', { headers: { Cookie: cookie } })).status, 401);
});
