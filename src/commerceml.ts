import { SaxesParser } from 'saxes';
import type { CatalogCharacteristic, CatalogEntry, CatalogPrice, CatalogProperty, CatalogStock, PriceType } from './catalog.ts';
import { RequestError } from './errors.ts';

const namespace = 'urn:1C.ru:commerceml_210';
interface Element {
  name: string;
  attributes: Record<string, string>;
  children: Element[];
  text: string;
}

export interface CatalogImport {
  kind: 'catalog';
  catalogId: string;
  products: (CatalogEntry & { description?: string | null; properties?: CatalogProperty[]; imagePaths?: string[]; vatRate?: string | null })[];
}
export interface OffersImport {
  kind: 'offers';
  catalogId: string;
  productIds: string[];
  priceTypes: PriceType[];
  prices: (CatalogPrice & { productId: string; variantId: string | null })[];
  stock: (CatalogStock & { productId: string; variantId: string | null })[];
  variants: (CatalogEntry & { variantId: string; characteristics?: CatalogCharacteristic[]; imagePaths?: string[] })[];
}
export type CommerceMlImport = CatalogImport | OffersImport;

function invalid(message: string): never { throw new RequestError(422, message); }

function parseXml(data: Uint8Array): Element {
  if (data.byteLength > 8 * 1024 * 1024) invalid('XML превышает допустимые 8 МиБ');
  let root: Element | undefined;
  const stack: Element[] = [];
  let count = 0;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', () => invalid('DTD в файлах обмена запрещён'));
  parser.on('processinginstruction', () => invalid('Инструкции обработки XML не поддерживаются'));
  parser.on('xmldecl', declaration => {
    if (declaration.version !== '1.0' || declaration.encoding && declaration.encoding.toLowerCase() !== 'utf-8') {
      invalid('Подтверждён только XML 1.0 в UTF-8');
    }
  });
  parser.on('opentag', tag => {
    if (tag.uri !== namespace) invalid('Неподдерживаемое пространство имён CommerceML');
    if (++count > 100_000 || stack.length >= 64) invalid('Превышена сложность XML');
    const attributes: Record<string, string> = Object.create(null);
    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.uri === 'http://www.w3.org/2000/xmlns/') continue;
      if (attribute.uri) invalid('Неподдерживаемое пространство имён атрибута');
      attributes[attribute.local] = attribute.value;
    }
    const node = { name: tag.local, attributes, children: [], text: '' };
    if (stack.length) stack.at(-1)!.children.push(node);
    else root = node;
    stack.push(node);
  });
  const text = (value: string) => { if (stack.length) stack.at(-1)!.text += value; };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => { stack.pop(); });
  try {
    parser.write(new TextDecoder('utf-8', { fatal: true }).decode(data)).close();
  } catch (error) {
    if (error instanceof RequestError) throw error;
    invalid('Повреждённый XML или неверная кодировка UTF-8');
  }
  if (!root || root.name !== 'КоммерческаяИнформация' || root.attributes['ВерсияСхемы'] !== '2.08') {
    invalid('Подтверждена только структура КоммерческаяИнформация версии 2.08');
  }
  return root;
}

function onlyChildren(node: Element, names: readonly string[]) {
  if (node.text.trim() || node.children.some(child => !names.includes(child.name))) invalid(`Неподдерживаемая структура: ${node.name}`);
}

function child(node: Element, name: string): Element {
  const matches = node.children.filter(entry => entry.name === name);
  if (matches.length !== 1) invalid(`Ожидается один элемент ${node.name}/${name}`);
  return matches[0]!;
}

function optionalChild(node: Element, name: string): Element | undefined {
  if (!node.children.some(entry => entry.name === name)) return undefined;
  return child(node, name);
}

function textValue(node: Element, limit: number): string {
  if (node.text.length > limit || node.children.length) invalid(`Неверное значение ${node.name}`);
  return node.text.trim();
}

function value(node: Element, name: string, limit = 256): string {
  const field = child(node, name);
  const text = field.text.trim();
  if (!text || text.length > limit || field.children.length) invalid(`Неверное значение ${node.name}/${name}`);
  return text;
}

function attribute(node: Element, name: string, limit = 256): string {
  const text = node.attributes[name]?.trim();
  if (!text || text.length > limit) invalid(`Неверный атрибут ${node.name}/${name}`);
  return text;
}

function optionalValue(node: Element, name: string): string | null {
  const field = optionalChild(node, name);
  return field ? textValue(field, 256) || null : null;
}

function decimal(node: Element, field: string): string {
  const result = value(node, field);
  if (!/^-?\d+(?:\.\d+)?$/.test(result)) invalid(`Неверное десятичное значение ${field}`);
  return result;
}

function vatRate(taxes: Element): string | null {
  onlyChildren(taxes, ['СтавкаНалога']);
  const rates = taxes.children.filter(tax => value(tax, 'Наименование') === 'НДС');
  if (rates.length > 1) invalid('Неоднозначная ставка НДС товара');
  return rates.length ? optionalValue(rates[0]!, 'Ставка') : null;
}

function priceType(node: Element): PriceType {
  onlyChildren(node, ['Ид', 'Наименование', 'Валюта', 'Налог']);
  const tax = optionalChild(node, 'Налог');
  let included: boolean | null = null;
  if (tax) {
    onlyChildren(tax, ['Наименование', 'УчтеноВСумме']);
    if (value(tax, 'Наименование') !== 'НДС') invalid('Неподдерживаемый налог вида цены');
    const flag = optionalValue(tax, 'УчтеноВСумме');
    if (flag !== null && flag !== 'true' && flag !== 'false') invalid('Неверный признак учёта НДС');
    included = flag === null ? null : flag === 'true';
  }
  return { id: value(node, 'Ид'), name: value(node, 'Наименование', 1000),
    currency: optionalValue(node, 'Валюта'), vatIncluded: included };
}

const productFields = ['Ид', 'Артикул', 'Код', 'Наименование', 'БазоваяЕдиница', 'Группы', 'Категория', 'Описание',
  'Картинка', 'СтавкиНалогов', 'ЗначенияРеквизитов', 'ЗначенияСвойств', 'Вес', 'Страна', 'Штрихкод'];

function propertyDefinitions(classifier: Element) {
  const definitions = new Map<string, { name: string; values: Map<string, string> }>();
  const properties = optionalChild(classifier, 'Свойства');
  if (!properties) return definitions;
  onlyChildren(properties, ['Свойство']);
  for (const property of properties.children) {
    onlyChildren(property, ['Ид', 'Наименование', 'ТипЗначений', 'ВариантыЗначений', 'ДляТоваров']);
    const id = value(property, 'Ид');
    if (definitions.has(id)) invalid('Повторный идентификатор свойства');
    if (value(property, 'ТипЗначений') !== 'Справочник') invalid('Тип свойства не подтверждён образцом УНФ');
    const variants = child(property, 'ВариантыЗначений');
    onlyChildren(variants, ['Справочник']);
    const values = new Map<string, string>();
    for (const variant of variants.children) {
      onlyChildren(variant, ['ИдЗначения', 'Значение']);
      const valueId = value(variant, 'ИдЗначения');
      if (values.has(valueId)) invalid('Повторный идентификатор значения свойства');
      values.set(valueId, value(variant, 'Значение', 4000));
    }
    definitions.set(id, { name: value(property, 'Наименование', 1000), values });
  }
  return definitions;
}

function productProperties(node: Element, definitions: ReturnType<typeof propertyDefinitions>): CatalogProperty[] {
  onlyChildren(node, ['ЗначенияСвойства']);
  const ids = new Set<string>();
  return node.children.flatMap(property => {
    onlyChildren(property, ['Ид', 'Значение']);
    const id = value(property, 'Ид');
    const definition = definitions.get(id);
    if (!definition || ids.has(id)) invalid('Неизвестное или повторное свойство товара');
    ids.add(id);
    const entries = property.children.filter(entry => entry.name === 'Значение');
    if (!entries.length) invalid('Не передано значение свойства товара');
    const values = entries.flatMap(entry => {
      const id = textValue(entry, 256);
      if (!id) return [];
      const label = definition.values.get(id);
      if (label === undefined) invalid('Неизвестное значение свойства товара');
      return [label];
    });
    return values.length ? [{ id, name: definition.name, values }] : [];
  });
}

function imagePaths(node: Element): string[] | undefined {
  const images = node.children.filter(entry => entry.name === 'Картинка');
  if (!images.length) return undefined;
  const paths = images.map(image => {
    const path = textValue(image, 240);
    if (!/^import_files\/[\p{L}\p{N}_.\-/]+\.(?:jpe?g|png|gif)$/iu.test(path)
      || path.split('/').some(part => !part || part === '.' || part === '..')) invalid('Недопустимый путь изображения');
    return path;
  });
  if (new Set(paths).size !== paths.length) invalid('Повторное изображение');
  return paths;
}

export function parseCommerceMl(data: Uint8Array): CommerceMlImport {
  const root = parseXml(data);
  onlyChildren(root, ['Классификатор', 'Каталог', 'ПакетПредложений']);
  if (root.children.filter(node => node.name === 'Каталог' || node.name === 'ПакетПредложений').length !== 1) {
    invalid('Ожидается ровно один каталог или пакет предложений');
  }
  if (root.children.some(node => node.name === 'ПакетПредложений')) return parseOffers(root);
  const catalog = child(root, 'Каталог');
  if (catalog.attributes['СодержитТолькоИзменения'] !== 'false') invalid('Частичная выгрузка ещё не подтверждена; требуется полный файл');
  onlyChildren(catalog, ['Ид', 'ИдКлассификатора', 'Наименование', 'Владелец', 'Товары']);
  const catalogId = value(catalog, 'Ид');
  const classifierId = value(catalog, 'ИдКлассификатора');
  const classifier = child(root, 'Классификатор');
  if (value(classifier, 'Ид') !== classifierId) invalid('Не совпадает идентификатор классификатора');
  const definitions = propertyDefinitions(classifier);
  const collection = child(catalog, 'Товары');
  onlyChildren(collection, ['Товар']);
  const identities = new Set<string>();
  const products = collection.children.map(product => {
    onlyChildren(product, productFields);
    if (Object.keys(product.attributes).length) invalid('Атрибуты товара ещё не подтверждены');
    const productId = value(product, 'Ид');
    if (productId.includes('#') || identities.has(productId)) invalid('Неоднозначный идентификатор товара');
    identities.add(productId);
    const unit = child(product, 'БазоваяЕдиница');
    const description = optionalChild(product, 'Описание');
    const properties = optionalChild(product, 'ЗначенияСвойств');
    const taxes = optionalChild(product, 'СтавкиНалогов');
    const images = imagePaths(product);
    return { productId, variantId: null, name: value(product, 'Наименование', 1000),
      ...(description ? { description: textValue(description, 100_000) || null } : {}),
      ...(properties ? { properties: productProperties(properties, definitions) } : {}),
      ...(images ? { imagePaths: images } : {}),
      ...(taxes ? { vatRate: vatRate(taxes) } : {}),
      unit: { id: attribute(unit, 'Код', 64), name: attribute(unit, 'НаименованиеПолное') } };
  });
  return { kind: 'catalog', catalogId, products };
}

function parseOffers(root: Element): OffersImport {
  const packet = child(root, 'ПакетПредложений');
  onlyChildren(packet, ['Ид', 'ИдКаталога', 'ИдКлассификатора', 'Наименование', 'Владелец', 'ТипыЦен', 'Предложения']);
  if (packet.attributes['СодержитТолькоИзменения'] !== 'false') invalid('Частичный пакет предложений ещё не подтверждён');
  const catalogId = value(packet, 'ИдКаталога');
  if (value(child(root, 'Классификатор'), 'Ид') !== value(packet, 'ИдКлассификатора')) invalid('Не совпадает классификатор предложений');
  const types = child(packet, 'ТипыЦен');
  onlyChildren(types, ['ТипЦены']);
  const priceTypes = types.children.map(priceType);
  const typeById = new Map(priceTypes.map(type => [type.id, type]));
  if (typeById.size !== priceTypes.length) invalid('Повторный идентификатор вида цены');
  const offers = child(packet, 'Предложения');
  onlyChildren(offers, ['Предложение']);
  const identities = new Set<string>();
  const productIds = new Set<string>();
  const publishedPrices: OffersImport['prices'] = [];
  const stock: OffersImport['stock'] = [];
  const variants: OffersImport['variants'] = [];
  for (const offer of offers.children) {
    onlyChildren(offer, ['Ид', 'Наименование', 'БазоваяЕдиница', 'Артикул', 'ХарактеристикиТовара', 'ЗначенияСвойств', 'Цены', 'Количество', 'Картинка', 'Штрихкод']);
    const id = value(offer, 'Ид');
    const parts = id.split('#');
    if (parts.length > 2 || parts.some(part => !part) || identities.has(id)) invalid('Неоднозначный идентификатор предложения');
    identities.add(id);
    productIds.add(parts[0]!);
    const name = value(offer, 'Наименование', 1000);
    const unit = child(offer, 'БазоваяЕдиница');
    const unitId = attribute(unit, 'Код', 64);
    const unitName = attribute(unit, 'НаименованиеПолное');
    if (parts[1]) {
      const characteristics = optionalChild(offer, 'ХарактеристикиТовара');
      if (characteristics) onlyChildren(characteristics, ['ХарактеристикаТовара']);
      const images = imagePaths(offer);
      variants.push({ productId: parts[0]!, variantId: parts[1], name, unit: { id: unitId, name: unitName },
        ...(images ? { imagePaths: images } : {}),
        ...(characteristics ? { characteristics: characteristics.children.map(entry => {
          onlyChildren(entry, ['Наименование', 'Значение']);
          return { name: value(entry, 'Наименование', 1000), value: textValue(child(entry, 'Значение'), 4000) };
        }) } : {}),
      });
    }
    if (optionalChild(offer, 'Количество')) {
      // Пользователь подтвердил: резервы и исключение магазинов уже учтены в УНФ.
      const quantity = decimal(offer, 'Количество');
      stock.push({ productId: parts[0]!, variantId: parts[1] ?? null, quantity, unitId, unitName });
    }
    if (offer.children.some(node => node.name === 'Цены')) {
      const prices = child(offer, 'Цены');
      onlyChildren(prices, ['Цена']);
      const seenTypes = new Set<string>();
      for (const price of prices.children) {
        onlyChildren(price, ['Представление', 'ИдТипаЦены', 'ЦенаЗаЕдиницу', 'Коэффициент', 'Единица', 'Валюта']);
        const typeId = value(price, 'ИдТипаЦены');
        const type = typeById.get(typeId);
        if (!type || seenTypes.has(typeId)) invalid('Неизвестный или повторный вид цены предложения');
        seenTypes.add(typeId);
        const amount = decimal(price, 'ЦенаЗаЕдиницу');
        if (amount.startsWith('-')) invalid('Отрицательная цена не поддерживается');
        const coefficient = optionalValue(price, 'Коэффициент');
        if (coefficient !== null && (!/^\d+(?:\.\d+)?$/.test(coefficient) || !/[1-9]/.test(coefficient))) {
          invalid('Коэффициент единицы должен быть положительным десятичным числом');
        }
        publishedPrices.push({ productId: parts[0]!, variantId: parts[1] ?? null, priceTypeId: typeId,
          amount, currency: optionalValue(price, 'Валюта'), unitId, unitName: optionalValue(price, 'Единица'), coefficient,
          vat: type.vatIncluded === null ? null : { included: type.vatIncluded, rate: null } });
      }
    }
  }
  return { kind: 'offers', catalogId, productIds: [...productIds], priceTypes, prices: publishedPrices, stock, variants };
}
