import type { CatalogEntry } from './catalog.ts';

// Подготовленные демонстрационные данные. Загрузка из УНФ реализуется отдельной задачей.
export const sampleCatalog: readonly CatalogEntry[] = [
  { productId: 'demo-fastener', variantId: null, name: 'Крепёж оцинкованный', unit: { id: 'piece', name: 'шт.' } },
  { productId: 'demo-cable', variantId: null, name: 'Кабель монтажный', unit: { id: 'meter', name: 'м' } },
  { productId: 'demo-profile', variantId: null, name: 'Профиль монтажный', unit: { id: 'piece', name: 'шт.' } },
];
