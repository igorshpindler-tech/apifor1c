import { DatabaseSync } from 'node:sqlite';
import type { CatalogItem } from './catalog.ts';
import { prepareCatalog } from './catalog.ts';
import type { CommerceMlImport } from './commerceml.ts';
import { RequestError } from './errors.ts';

// Общая публичная граница: обмен публикует, портал и проверки читают тот же контракт.
export function createCatalogStore(databasePath = ':memory:', prepared: readonly CatalogItem[] = []) {
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE IF NOT EXISTS published_catalog (id INTEGER PRIMARY KEY CHECK(id = 1), source_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS catalog_products (
      product_id TEXT PRIMARY KEY, name TEXT NOT NULL, unit_id TEXT NOT NULL,
      unit_name TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `);
  const sourceId = () => database.prepare('SELECT source_id FROM published_catalog WHERE id = 1').get()?.source_id;
  return {
    read(): CatalogItem[] {
      if (sourceId() === undefined) return structuredClone([...prepared]);
      return database.prepare('SELECT * FROM catalog_products ORDER BY product_id').all().map(row => ({
        ...prepareCatalog([{ productId: String(row.product_id), variantId: null, name: String(row.name),
          unit: { id: String(row.unit_id), name: String(row.unit_name) } }])[0]!,
        updatedAt: { product: String(row.updated_at), price: null, stock: null },
      }));
    },
    publish(batch: CommerceMlImport) {
      const currentSource = sourceId();
      if (currentSource !== undefined && currentSource !== batch.catalogId) {
        throw new RequestError(409, 'Приём другого каталога в этот портал не настроен');
      }
      if (batch.kind === 'offers') {
        const product = database.prepare('SELECT product_id FROM catalog_products WHERE product_id = ?');
        if (currentSource === undefined || batch.productIds.some(id => !product.get(id))) {
          throw new RequestError(409, 'Сначала загрузите каталог товаров этого пакета предложений');
        }
        return;
      }
      const updatedAt = new Date().toISOString();
      database.exec('BEGIN IMMEDIATE');
      try {
        database.prepare('INSERT INTO published_catalog (id, source_id) VALUES (1, ?) ON CONFLICT(id) DO NOTHING').run(batch.catalogId);
        const upsert = database.prepare(`INSERT INTO catalog_products VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(product_id) DO UPDATE SET name=excluded.name, unit_id=excluded.unit_id,
          unit_name=excluded.unit_name, updated_at=excluded.updated_at`);
        for (const product of batch.products) upsert.run(product.productId, product.name, product.unit.id, product.unit.name, updatedAt);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    close() { database.close(); },
  };
}

export type CatalogStore = ReturnType<typeof createCatalogStore>;
