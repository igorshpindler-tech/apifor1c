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

export interface CatalogItem extends CatalogEntry {
  description: string | null;
  properties: CatalogProperty[];
  images: CatalogImage[];
  price: {
    amount: string;
    currency: string;
    unitId: string;
    priceTypeId: string;
    vat: { included: boolean; rate: string | null } | null;
  } | null;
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
