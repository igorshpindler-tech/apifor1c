export interface CatalogEntry {
  productId: string;
  variantId: string | null;
  name: string;
  unit: { id: string; name: string };
}

export interface CatalogProperty {
  id: string;
  name: string;
  values: string[];
}

export interface CatalogImage { id: string; url: string }

export interface CatalogCharacteristic { name: string; value: string }

export interface PublishedVariant extends CatalogEntry {
  variantId: string;
  characteristics: CatalogCharacteristic[];
  images: CatalogImage[];
  updatedAt: string;
}

export type VariantChoice = Pick<PublishedVariant, 'variantId' | 'name' | 'unit'>;

export const catalogItemUrl = (productId: string, variantId: string | null = null) =>
  `/catalog/${encodeURIComponent(productId)}${variantId === null ? '' : `/variants/${encodeURIComponent(variantId)}`}`;

export const catalogImageUrl = (id: string) => `/api/catalog-images/${encodeURIComponent(id)}`;

export interface PriceType {
  id: string;
  name: string;
  currency: string | null;
  vatIncluded: boolean | null;
}

export interface CatalogPrice {
  amount: string;
  currency: string | null;
  unitId: string;
  unitName: string | null;
  coefficient: string | null;
  priceTypeId: string;
  vat: { included: boolean | null; rate: string | null } | null;
}

export interface PublishedPrice extends CatalogPrice {
  productId: string;
  variantId: string | null;
  updatedAt: string;
}

export interface CatalogPricing { priceTypes: PriceType[]; prices: PublishedPrice[] }

export interface CatalogStock { quantity: string; unitId: string; unitName: string }

export interface PublishedStock extends CatalogStock {
  productId: string;
  variantId: string | null;
  updatedAt: string;
}

type CatalogIdentity = Pick<PublishedStock, 'productId' | 'variantId' | 'unitId'>;

const identity = (entry: CatalogIdentity) =>
  JSON.stringify([entry.productId, entry.variantId, entry.unitId]);

function uniqueCatalogIndex<T extends CatalogIdentity>(entries: readonly T[]) {
  const index = new Map<string, T | null>();
  for (const entry of entries) {
    const key = identity(entry);
    index.set(key, index.has(key) ? null : entry);
  }
  return index;
}

export function stockCatalog<T extends CatalogItem>(items: readonly T[], stock: readonly PublishedStock[]): T[] {
  const quantities = uniqueCatalogIndex(stock);
  return items.map(item => {
    const match = quantities.get(identity({ ...item, unitId: item.unit.id }));
    if (!match) return { ...item, availableStock: null, updatedAt: { ...item.updatedAt, stock: null } };
    const { productId, variantId, updatedAt, ...availableStock } = match;
    return { ...item, availableStock, updatedAt: { ...item.updatedAt, stock: updatedAt } };
  });
}

// Источник выбора согласован: ТипыЦен/ТипЦены с точным наименованием «Розничная».
export function retailCatalog<T extends CatalogItem>(items: readonly T[], pricing: CatalogPricing): T[] {
  const retailTypes = pricing.priceTypes.filter(type => type.name === 'Розничная');
  const typeId = retailTypes.length === 1 ? retailTypes[0]!.id : null;
  const prices = uniqueCatalogIndex(pricing.prices.filter(price => price.priceTypeId === typeId));
  return items.map(item => {
    const match = prices.get(identity({ ...item, unitId: item.unit.id }));
    if (!match) return { ...item, price: null, updatedAt: { ...item.updatedAt, price: null } };
    const { productId, variantId, updatedAt, ...price } = match;
    return { ...item, price, updatedAt: { ...item.updatedAt, price: updatedAt } };
  });
}

export interface CatalogItem extends CatalogEntry {
  description: string | null;
  properties: CatalogProperty[];
  images: CatalogImage[];
  price: CatalogPrice | null;
  availableStock: CatalogStock | null;
  updatedAt: { product: string | null; price: string | null; stock: string | null };
}

export interface CatalogVariantItem extends CatalogItem {
  variantId: string;
  characteristics: CatalogCharacteristic[];
  variantUpdatedAt: string;
}

export function selectCatalogVariant(product: CatalogItem, variant: PublishedVariant): CatalogVariantItem {
  return {
    ...product, variantId: variant.variantId, name: variant.name, unit: variant.unit,
    characteristics: variant.characteristics, variantUpdatedAt: variant.updatedAt,
    images: variant.images.length ? variant.images : product.images,
    price: null, availableStock: null, updatedAt: { ...product.updatedAt, price: null, stock: null },
  };
}

export function prepareCatalog(entries: readonly CatalogEntry[]): CatalogItem[] {
  return entries.map(entry => ({
    ...entry,
    description: null,
    properties: [],
    images: [],
    price: null,
    availableStock: null,
    updatedAt: { product: null, price: null, stock: null },
  }));
}
