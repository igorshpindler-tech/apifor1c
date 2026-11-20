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

// Источник выбора согласован: ТипыЦен/ТипЦены с точным наименованием «Розничная».
export function retailCatalog(items: readonly CatalogItem[], pricing: CatalogPricing): CatalogItem[] {
  const retailTypes = pricing.priceTypes.filter(type => type.name === 'Розничная');
  const typeId = retailTypes.length === 1 ? retailTypes[0]!.id : null;
  const identity = (entry: { productId: string; variantId: string | null; unitId: string }) =>
    JSON.stringify([entry.productId, entry.variantId, entry.unitId]);
  const prices = new Map<string, PublishedPrice | null>();
  for (const price of pricing.prices) {
    if (price.priceTypeId !== typeId) continue;
    const key = identity(price);
    prices.set(key, prices.has(key) ? null : price);
  }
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
  availableStock: { quantity: string; unitId: string } | null;
  updatedAt: { product: string | null; price: string | null; stock: string | null };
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
