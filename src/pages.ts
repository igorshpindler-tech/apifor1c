import type { AccessDirectory, Counterparty, UserIdentity } from './access.ts';
import type { CatalogItem, CatalogVariantItem, PublishedVariant, VariantChoice } from './catalog.ts';
import { catalogImageUrl, catalogItemUrl } from './catalog.ts';

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

export function page(title: string, content: string, user?: UserIdentity | null) {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)} · B2B-каталог</title><link rel="stylesheet" href="/styles.css"></head>
    <body><header class="topbar"><a class="brand" href="/"><span class="brand-mark">К</span> B2B-каталог</a>
    ${user ? `<nav aria-label="Главная навигация"><a href="${user.role === 'staff' ? '/access' : '/catalog'}">${user.role === 'staff' ? 'Управление доступом' : 'Каталог'}</a><span class="username">${escapeHtml(user.login)}</span><form action="/logout" method="post"><button class="text-button">Выйти</button></form></nav>` : '<span class="topbar-note">Для действующих контрагентов</span>'}</header>
    <main class="page">${content}</main><footer>Доступ предоставляется после проверки контрагента.</footer></body></html>`;
}

export function loginPage() {
  return page('Вход', `<div class="login-layout"><section class="introduction"><p class="eyebrow">Портал контрагентов</p>
    <h1>Ваш доступ<br>к каталогу компании.</h1><p class="lead">Общий ассортимент, карточки товаров и условия вашего контрагента в одном месте.</p>
    <div class="intro-note"><span class="note-line"></span><p>Войдите с данными, которые вам передал сотрудник компании.</p></div></section>
    <section class="panel login-panel" aria-labelledby="login-title"><p class="eyebrow">Личный доступ</p><h2 id="login-title">Войти в каталог</h2>
    <form action="/login" method="post" class="stack"><label>Логин<input name="login" autocomplete="username" required maxlength="64" autofocus></label>
    <label>Пароль<input name="password" type="password" autocomplete="current-password" required maxlength="256"></label>
    <button class="primary">Войти</button></form><p class="help">Нет доступа? Обратитесь к сотруднику компании, который ведёт вашего контрагента.</p></section></div>`);
}

const updatedDate = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Moscow' });
function updateTime(value: string | null) {
  return value ? `<time datetime="${escapeHtml(value)}">${escapeHtml(updatedDate.format(new Date(value)))} мск</time>` : 'Нет сведений об обновлении';
}

function priceDetails(item: CatalogItem) {
  const price = item.price;
  if (!price) return '<p class="muted">Цена не передана</p>';
  const vat = price.vat === null ? 'Сведения об НДС не переданы'
    : `${price.vat.included === null ? 'Учёт НДС не передан' : price.vat.included ? 'НДС включён' : 'НДС не включён'}; ${price.vat.rate === null ? 'ставка НДС не передана' : `Ставка НДС: ${escapeHtml(price.vat.rate)}`}`;
  return `<p><strong>${escapeHtml(price.amount)} ${price.currency === null ? '(валюта не передана)' : escapeHtml(price.currency)}</strong>
    / ${price.unitName === null ? 'единица цены не передана' : escapeHtml(price.unitName)}</p>
    <p class="muted small">${price.coefficient === null ? 'Коэффициент единицы не передан' : `Коэффициент единицы: ${escapeHtml(price.coefficient)}`}</p>
    <p class="muted small">${vat}</p>`;
}

function stockDetails(item: CatalogItem) {
  const stock = item.availableStock;
  return stock ? `<p><strong>${escapeHtml(stock.quantity)} ${escapeHtml(stock.unitName)}</strong></p>`
    : '<p class="muted">Нет сведений об остатке</p>';
}

export function catalogPage(items: CatalogItem[], counterparty: Counterparty, user: UserIdentity, variants: readonly PublishedVariant[] = []) {
  return page('Каталог', `<div class="page-heading"><div><p class="eyebrow">${escapeHtml(counterparty.name)}</p><h1>Каталог товаров</h1>
    <p class="lead">Публикуемый ассортимент компании</p></div><span class="badge">${items.some(item => item.updatedAt.product) ? 'Опубликованные товары' : 'Демонстрационные данные'}</span></div>
    <div class="section-heading"><h2>Все товары</h2><span>${items.length} поз.</span></div>
    <div class="product-grid">${items.map(item => `<article class="panel product"><div class="product-symbol" aria-hidden="true">К</div>
      <p class="eyebrow">${escapeHtml(item.unit.name)}</p><h2><a href="/catalog/${encodeURIComponent(item.productId)}">${escapeHtml(item.name)}</a></h2>
      ${variants.some(variant => variant.productId === item.productId) ? `<p class="muted small">Вариантов: ${variants.filter(variant => variant.productId === item.productId).length}</p>` : ''}
      <p class="muted small">Розничная цена</p>${priceDetails(item)}
      <p class="muted small">Обновление цены: ${updateTime(item.updatedAt.price)}</p>
      <p class="muted small">Доступный остаток</p>${stockDetails(item)}
      <p class="muted small">Обновление остатка: ${updateTime(item.updatedAt.stock)}</p>
      <p class="muted small">Обновление товара: ${updateTime(item.updatedAt.product)}</p><a class="card-link" href="/catalog/${encodeURIComponent(item.productId)}">Открыть карточку</a></article>`).join('') || '<p class="empty">Опубликованных товаров пока нет.</p>'}</div>`, user);
}

export function productPage(item: CatalogItem | CatalogVariantItem, counterparty: Counterparty, user: UserIdentity, variants: readonly VariantChoice[] = []) {
  return page(item.name, `<a class="back-link" href="/catalog">Вернуться в каталог</a><div class="page-heading"><div>
    <p class="eyebrow">${escapeHtml(counterparty.name)}</p><h1>${escapeHtml(item.name)}</h1></div><span class="badge">${item.updatedAt.product ? 'Опубликованный товар' : 'Демонстрационные данные'}</span></div>
    ${variants.length ? `<section class="panel variant-selector"><h2>Варианты товара</h2><nav class="variant-options" aria-label="Варианты товара">
      <a href="${catalogItemUrl(item.productId)}"${item.variantId === null ? ' aria-current="page"' : ''}>Общие сведения</a>
      ${variants.map(variant => `<a href="${catalogItemUrl(item.productId, variant.variantId)}"${item.variantId === variant.variantId ? ' aria-current="page"' : ''}>${escapeHtml(variant.name)}</a>`).join('')}
      </nav></section>` : ''}
    <div class="product-layout"><section class="panel gallery" aria-labelledby="photos-title"><h2 id="photos-title">Фотографии</h2>
    ${item.images.length ? `<div class="photo-grid">${item.images.map((image, index) => `<a href="${catalogImageUrl(image.id)}" aria-label="Открыть фото ${index + 1}"><figure>
      <img src="${catalogImageUrl(image.id)}" alt="${escapeHtml(item.name)} — фото ${index + 1}" loading="lazy">
      <figcaption>Фото ${index + 1} из ${item.images.length}</figcaption></figure></a>`).join('')}</div>` : '<p class="muted spaced">Фотографии не переданы</p>'}</section>
    <div class="stack"><section class="panel"><h2>Описание</h2>${item.description !== null ? `<p class="product-description spaced">${escapeHtml(item.description)}</p>` : '<p class="muted spaced">Описание не передано</p>'}</section>
    ${'characteristics' in item ? `<section class="panel detail"><h2>Характеристики варианта</h2>
      ${item.characteristics.length ? `<dl>${item.characteristics.map(entry => `<div><dt>${escapeHtml(entry.name)}</dt><dd>${escapeHtml(entry.value)}</dd></div>`).join('')}</dl>` : '<p class="muted spaced">Характеристики не переданы</p>'}
      <p class="muted small">Последнее обновление варианта: ${updateTime(item.variantUpdatedAt)}</p></section>` : ''}
    <section class="panel detail"><h2>Сведения о товаре</h2><dl><div><dt>Единица измерения</dt><dd>${escapeHtml(item.unit.name)}</dd></div>
    <div><dt>Розничная цена</dt><dd>${priceDetails(item)}</dd></div><div><dt>Доступный остаток</dt><dd>${stockDetails(item)}</dd></div>
    <div><dt>Последнее обновление остатка</dt><dd>${updateTime(item.updatedAt.stock)}</dd></div>
    <div><dt>Последнее обновление цены</dt><dd>${updateTime(item.updatedAt.price)}</dd></div>
    <div><dt>Последнее обновление товара</dt><dd>${updateTime(item.updatedAt.product)}</dd></div></dl></section>
    <section class="panel detail"><h2>Свойства</h2>${item.properties.length ? `<dl>${item.properties.map(property => `<div><dt>${escapeHtml(property.name)}</dt><dd>${property.values.map(escapeHtml).join('<br>')}</dd></div>`).join('')}</dl>` : '<p class="muted spaced">Свойства не переданы</p>'}</section></div></div>`, user);
}

export function errorPage(message: string, user?: UserIdentity | null) {
  return page('Доступ и состояние', `<section class="panel message"><p class="eyebrow">B2B-каталог</p><h1>${escapeHtml(message)}</h1>
    <a class="button-link" href="${user?.role === 'staff' ? '/access' : '/login'}">${user?.role === 'staff' ? 'Управление доступом' : 'Перейти ко входу'}</a></section>`, user);
}

export function accessPage(directory: AccessDirectory, user: UserIdentity) {
  return page('Управление доступом', `<div class="page-heading"><div><p class="eyebrow">Рабочее место сотрудника</p>
    <h1>Управление доступом</h1><p class="lead">Проверьте контрагента, создайте пользователя и предоставьте ему доступ.</p></div></div>
    <div class="access-grid"><section class="panel"><h2>Добавить контрагента</h2><form action="/access/counterparties" method="post" class="stack spaced">
    <label>Название контрагента<input name="name" required minlength="2" maxlength="160"></label>
    <label class="checkbox"><input type="checkbox" name="verified"> Действующий контрагент проверен</label>
    <button class="primary">Добавить контрагента</button></form></section>
    <section class="panel"><h2>Создать пользователя</h2><form action="/access/users" method="post" class="stack spaced">
    <label>Контрагент<select name="counterpartyId" required><option value="">Выберите контрагента</option>${directory.counterparties.map(company => `<option value="${escapeHtml(company.id)}">${escapeHtml(company.name)}</option>`).join('')}</select></label>
    <label>Логин<input name="login" required minlength="3" maxlength="64" autocomplete="off"></label>
    <label>Пароль<input type="password" name="password" required minlength="12" maxlength="256" autocomplete="new-password"></label>
    <p class="muted small">Не менее 12 символов. Передайте данные пользователю согласованным с ним способом.</p>
    <button class="primary" ${directory.counterparties.length ? '' : 'disabled'}>Создать пользователя</button></form></section></div>
    <section class="panel spaced"><h2>Контрагенты</h2><div class="table-scroll"><table><thead><tr><th>Название</th><th>Проверка</th><th>Действие</th></tr></thead><tbody>${directory.counterparties.map(company => `<tr><td>${escapeHtml(company.name)}</td><td><span class="badge">${company.verified ? 'Проверен' : 'Ожидает проверки'}</span></td><td>${company.verified ? '' : `<form action="/access/counterparties/${encodeURIComponent(company.id)}/verify" method="post"><button class="secondary">Подтвердить проверку</button></form>`}</td></tr>`).join('') || '<tr><td colspan="3">Контрагенты ещё не добавлены.</td></tr>'}</tbody></table></div></section>
    <section class="panel spaced"><h2>Пользователи портала</h2><div class="table-scroll"><table><thead><tr><th>Логин</th><th>Контрагент</th><th>Доступ</th><th>Действие</th></tr></thead><tbody>${directory.users.map(person => {
      const company = directory.counterparties.find(entry => entry.id === person.counterpartyId);
      return `<tr><td>${escapeHtml(person.login)}</td><td>${escapeHtml(company?.name ?? 'Не назначен')}</td><td>${person.accessGranted ? 'Предоставлен' : 'Не предоставлен'}</td><td><form action="/access/users/${encodeURIComponent(person.id)}/${person.accessGranted ? 'revoke' : 'grant'}" method="post"><button class="secondary" ${!person.accessGranted && !company?.verified ? 'disabled' : ''}>${person.accessGranted ? 'Отозвать доступ' : 'Предоставить доступ'}</button></form></td></tr>`;
    }).join('') || '<tr><td colspan="4">Пользователи ещё не созданы.</td></tr>'}</tbody></table></div></section>`, user);
}
