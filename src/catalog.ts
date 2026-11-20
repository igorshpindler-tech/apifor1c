export interface CatalogEntry {
  productId: string;
  variantId: string | null;
  name: string;
  unit: { id: string; name: string };
}

export interface CatalogItem extends CatalogEntry {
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
    price: null,
    availableStock: null,
    updatedAt: { product: null, price: null, stock: null },
  }));
}
