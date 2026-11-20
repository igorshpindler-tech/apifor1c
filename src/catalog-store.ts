import { DatabaseSync } from 'node:sqlite';
import type { CatalogImage, CatalogItem, CatalogPricing, PriceType, PublishedPrice, PublishedStock, PublishedVariant } from './catalog.ts';
import { catalogImageUrl, prepareCatalog } from './catalog.ts';
import { catalogImage } from './catalog-images.ts';
import type { ImageData } from './catalog-images.ts';
import type { CommerceMlImport } from './commerceml.ts';
import { RequestError } from './errors.ts';

// Общая публичная граница: обмен публикует, портал и проверки читают тот же контракт.
export function createCatalogStore(databasePath = ':memory:', prepared: readonly CatalogItem[] = [],
  preparedData: { images?: ReadonlyMap<string, ImageData>; pricing?: CatalogPricing; stock?: readonly PublishedStock[]; variants?: readonly PublishedVariant[] } = {}) {
  const database = new DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE IF NOT EXISTS published_catalog (id INTEGER PRIMARY KEY CHECK(id = 1), source_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS catalog_products (
      product_id TEXT PRIMARY KEY, name TEXT NOT NULL, unit_id TEXT NOT NULL,
      unit_name TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS catalog_content (
      product_id TEXT PRIMARY KEY, description TEXT, properties_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS catalog_images (image_id TEXT PRIMARY KEY, content_type TEXT NOT NULL, data BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS catalog_product_images (
      product_id TEXT NOT NULL, position INTEGER NOT NULL, source_path TEXT NOT NULL, image_id TEXT NOT NULL,
      PRIMARY KEY(product_id, position)
    );
    CREATE INDEX IF NOT EXISTS product_image_id ON catalog_product_images(image_id);
    CREATE TABLE IF NOT EXISTS catalog_product_taxes (product_id TEXT PRIMARY KEY, vat_rate TEXT);
    CREATE TABLE IF NOT EXISTS catalog_price_types (type_id TEXT PRIMARY KEY, data_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS catalog_prices (
      product_id TEXT NOT NULL, variant_id TEXT NOT NULL, unit_id TEXT NOT NULL, type_id TEXT NOT NULL,
      data_json TEXT NOT NULL, PRIMARY KEY(product_id, variant_id, unit_id, type_id)
    );
    CREATE TABLE IF NOT EXISTS catalog_stock (
      product_id TEXT NOT NULL, variant_id TEXT NOT NULL, unit_id TEXT NOT NULL,
      data_json TEXT NOT NULL, PRIMARY KEY(product_id, variant_id, unit_id)
    );
    CREATE TABLE IF NOT EXISTS catalog_variants (
      product_id TEXT NOT NULL, variant_id TEXT NOT NULL, data_json TEXT NOT NULL,
      PRIMARY KEY(product_id, variant_id)
    );
    CREATE TABLE IF NOT EXISTS catalog_variant_images (
      product_id TEXT NOT NULL, variant_id TEXT NOT NULL, position INTEGER NOT NULL,
      source_path TEXT NOT NULL, image_id TEXT NOT NULL,
      PRIMARY KEY(product_id, variant_id, position)
    );
  `);
  const sourceId = () => database.prepare('SELECT source_id FROM published_catalog WHERE id = 1').get()?.source_id;
  function imageLinks(paths: readonly string[], files: ReadonlyMap<string, Uint8Array>, previousId: (path: string) => string | null) {
    const saveImage = database.prepare('INSERT INTO catalog_images VALUES (?, ?, ?) ON CONFLICT(image_id) DO NOTHING');
    return paths.map(path => {
      const bytes = files.get(path);
      if (bytes) {
        const image = catalogImage(bytes);
        saveImage.run(image.id, image.contentType, image.data);
        return { path, id: image.id };
      }
      const id = previousId(path);
      if (id === null) throw new RequestError(422, 'Не получен файл изображения');
      return { path, id };
    });
  }
  return {
    readVariants(): PublishedVariant[] {
      if (sourceId() === undefined) return structuredClone([...(preparedData.variants ?? [])]);
      return database.prepare('SELECT data_json FROM catalog_variants ORDER BY product_id, variant_id').all()
        .map(row => JSON.parse(String(row.data_json)) as PublishedVariant);
    },
    readStock(): PublishedStock[] {
      if (sourceId() === undefined) return structuredClone([...(preparedData.stock ?? [])]);
      return database.prepare('SELECT data_json FROM catalog_stock ORDER BY product_id, variant_id, unit_id').all()
        .map(row => JSON.parse(String(row.data_json)) as PublishedStock);
    },
    readPricing(): CatalogPricing {
      if (sourceId() === undefined) return structuredClone(preparedData.pricing ?? { priceTypes: [], prices: [] });
      return {
        priceTypes: database.prepare('SELECT data_json FROM catalog_price_types ORDER BY type_id').all()
          .map(row => JSON.parse(String(row.data_json)) as PriceType),
        prices: database.prepare(`SELECT p.data_json FROM catalog_prices p
          JOIN catalog_price_types t ON t.type_id = p.type_id ORDER BY product_id, variant_id, unit_id, p.type_id`).all()
          .map(row => JSON.parse(String(row.data_json)) as PublishedPrice),
      };
    },
    read(): CatalogItem[] {
      if (sourceId() === undefined) return structuredClone([...prepared]);
      const images = new Map<string, CatalogImage[]>();
      for (const row of database.prepare('SELECT * FROM catalog_product_images ORDER BY product_id, position').all()) {
        const productId = String(row.product_id);
        const list = images.get(productId) ?? [];
        list.push({ id: String(row.image_id), url: catalogImageUrl(String(row.image_id)) });
        images.set(productId, list);
      }
      return database.prepare(`SELECT p.*, c.description, c.properties_json FROM catalog_products p
        LEFT JOIN catalog_content c ON c.product_id = p.product_id ORDER BY p.product_id`).all().map(row => ({
        ...prepareCatalog([{ productId: String(row.product_id), variantId: null, name: String(row.name),
          unit: { id: String(row.unit_id), name: String(row.unit_name) } }])[0]!,
        description: row.description === null ? null : String(row.description),
        properties: JSON.parse(String(row.properties_json ?? '[]')),
        images: images.get(String(row.product_id)) ?? [],
        updatedAt: { product: String(row.updated_at), price: null, stock: null },
      }));
    },
    readImage(id: string): ImageData | null {
      if (sourceId() === undefined) {
        return [...prepared, ...(preparedData.variants ?? [])].some(item => item.images.some(image => image.id === id))
          ? structuredClone(preparedData.images?.get(id) ?? null) : null;
      }
      const row = database.prepare(`SELECT i.content_type, i.data FROM catalog_images i
        JOIN (SELECT product_id, image_id FROM catalog_product_images
          UNION SELECT product_id, image_id FROM catalog_variant_images) p ON p.image_id = i.image_id
        JOIN catalog_products c ON c.product_id = p.product_id WHERE i.image_id = ? LIMIT 1`).get(id);
      return row ? { contentType: String(row.content_type) as ImageData['contentType'], data: row.data as Uint8Array } : null;
    },
    publish(batch: CommerceMlImport, files: ReadonlyMap<string, Uint8Array> = new Map()) {
      const currentSource = sourceId();
      if (currentSource !== undefined && currentSource !== batch.catalogId) {
        throw new RequestError(409, 'Приём другого каталога в этот портал не настроен');
      }
      if (batch.kind === 'offers') {
        const product = database.prepare('SELECT product_id FROM catalog_products WHERE product_id = ?');
        if (currentSource === undefined || batch.productIds.some(id => !product.get(id))) {
          throw new RequestError(409, 'Сначала загрузите каталог товаров этого пакета предложений');
        }
        const updatedAt = new Date().toISOString();
        database.exec('BEGIN IMMEDIATE');
        try {
          // Принимаются только полные пакеты: выбор розничного вида относится к их текущим определениям.
          database.exec('DELETE FROM catalog_price_types');
          const saveType = database.prepare(`INSERT INTO catalog_price_types VALUES (?, ?)
            ON CONFLICT(type_id) DO UPDATE SET data_json=excluded.data_json`);
          const savePrice = database.prepare(`INSERT INTO catalog_prices VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(product_id, variant_id, unit_id, type_id) DO UPDATE SET data_json=excluded.data_json`);
          const saveStock = database.prepare(`INSERT INTO catalog_stock VALUES (?, ?, ?, ?)
            ON CONFLICT(product_id, variant_id, unit_id) DO UPDATE SET data_json=excluded.data_json`);
          const tax = database.prepare('SELECT vat_rate FROM catalog_product_taxes WHERE product_id = ?');
          const previousVariant = database.prepare('SELECT data_json FROM catalog_variants WHERE product_id = ? AND variant_id = ?');
          const saveVariant = database.prepare(`INSERT INTO catalog_variants VALUES (?, ?, ?)
            ON CONFLICT(product_id, variant_id) DO UPDATE SET data_json=excluded.data_json`);
          const existingImage = database.prepare(`SELECT image_id FROM catalog_variant_images
            WHERE product_id = ? AND variant_id = ? AND source_path = ?`);
          const clearImages = database.prepare('DELETE FROM catalog_variant_images WHERE product_id = ? AND variant_id = ?');
          const linkImage = database.prepare('INSERT INTO catalog_variant_images VALUES (?, ?, ?, ?, ?)');
          for (const { imagePaths, ...variant } of batch.variants) {
            const previous = previousVariant.get(variant.productId, variant.variantId);
            const data = previous ? JSON.parse(String(previous.data_json)) as PublishedVariant : null;
            let images = data?.images ?? [];
            if (imagePaths !== undefined) {
              const links = imageLinks(imagePaths, files, path => {
                const previous = existingImage.get(variant.productId, variant.variantId, path);
                return previous ? String(previous.image_id) : null;
              });
              clearImages.run(variant.productId, variant.variantId);
              links.forEach((image, position) => linkImage.run(variant.productId, variant.variantId, position, image.path, image.id));
              images = links.map(image => ({ id: image.id, url: catalogImageUrl(image.id) }));
            }
            saveVariant.run(variant.productId, variant.variantId, JSON.stringify({
              ...variant, characteristics: variant.characteristics ?? data?.characteristics ?? [], images, updatedAt,
            } satisfies PublishedVariant));
          }
          for (const type of batch.priceTypes) saveType.run(type.id, JSON.stringify(type));
          for (const price of batch.prices) {
            const rate = tax.get(price.productId)?.vat_rate;
            const vat = price.vat || rate != null
              ? { included: price.vat?.included ?? null, rate: rate == null ? null : String(rate) } : null;
            savePrice.run(price.productId, price.variantId ?? '', price.unitId, price.priceTypeId,
              JSON.stringify({ ...price, vat, updatedAt } satisfies PublishedPrice));
          }
          for (const stock of batch.stock) {
            saveStock.run(stock.productId, stock.variantId ?? '', stock.unitId,
              JSON.stringify({ ...stock, updatedAt } satisfies PublishedStock));
          }
          database.exec(`DELETE FROM catalog_images WHERE image_id NOT IN (
            SELECT image_id FROM catalog_product_images UNION SELECT image_id FROM catalog_variant_images)`);
          database.exec('COMMIT');
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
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
        const saveDescription = database.prepare(`INSERT INTO catalog_content (product_id, description) VALUES (?, ?)
          ON CONFLICT(product_id) DO UPDATE SET description=excluded.description`);
        const saveTax = database.prepare(`INSERT INTO catalog_product_taxes VALUES (?, ?)
          ON CONFLICT(product_id) DO UPDATE SET vat_rate=excluded.vat_rate`);
        const saveProperties = database.prepare(`INSERT INTO catalog_content (product_id, properties_json) VALUES (?, ?)
          ON CONFLICT(product_id) DO UPDATE SET properties_json=excluded.properties_json`);
        const existingImage = database.prepare('SELECT image_id FROM catalog_product_images WHERE product_id = ? AND source_path = ?');
        const clearImages = database.prepare('DELETE FROM catalog_product_images WHERE product_id = ?');
        const linkImage = database.prepare('INSERT INTO catalog_product_images VALUES (?, ?, ?, ?)');
        for (const product of batch.products) {
          upsert.run(product.productId, product.name, product.unit.id, product.unit.name, updatedAt);
          if (product.description !== undefined) saveDescription.run(product.productId, product.description);
          if (product.vatRate !== undefined) saveTax.run(product.productId, product.vatRate);
          if (product.properties !== undefined) saveProperties.run(product.productId, JSON.stringify(product.properties));
          if (product.imagePaths !== undefined) {
            const images = imageLinks(product.imagePaths, files, path => {
              const previous = existingImage.get(product.productId, path);
              return previous ? String(previous.image_id) : null;
            });
            clearImages.run(product.productId);
            images.forEach((image, position) => linkImage.run(product.productId, position, image.path, image.id));
          }
        }
        database.exec(`DELETE FROM catalog_images WHERE image_id NOT IN (
          SELECT image_id FROM catalog_product_images UNION SELECT image_id FROM catalog_variant_images)`);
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
