/**
 * POS product search (GET /products/search): what it matches, on real
 * PostgreSQL. Written before the query was rewritten for speed (migration
 * 075, docs/CACHING_PLAN.md) so both versions must give the same answers.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.INVOICE_TEST_PG_PORT);

describe.skipIf(!enabled)('POS product search', () => {
  let db, admin, app, request, token;
  const database = `product_search_${randomUUID().replaceAll('-', '')}`;
  let created = false;
  const ids = {};

  const search = async (q, extra = '') => {
    const r = await request(app).get(`/products/search?q=${encodeURIComponent(q)}${extra}`).auth(token, { type: 'bearer' });
    expect(r.status).toBe(200);
    return r.body.data.map((v) => v.variantId ?? v.id);
  };

  beforeAll(async () => {
    Object.assign(process.env, {
      PGHOST: '127.0.0.1', PGPORT: process.env.INVOICE_TEST_PG_PORT,
      PGUSER: process.env.INVOICE_TEST_PG_USER || 'postgres',
      PGPASSWORD: process.env.INVOICE_TEST_PG_PASSWORD || '', PGDATABASE: database,
    });
    const { Pool } = require('pg');
    admin = new Pool({ database: 'postgres' });
    await admin.query(`CREATE DATABASE ${database}`);
    created = true;
    db = require('../../server/db/postgres');
    await require('../../server/db/migrate').runMigrations();
    await require('../../server/db/seed').run();
    const auth = require('../../server/middleware/auth');
    const { rows: [u] } = await db.query(`SELECT id FROM users WHERE username = 'admin'`);
    token = auth.signToken({ sub: u.id });
    await db.query(`INSERT INTO user_sessions (user_id, pc_identifier, token_hash) VALUES ($1,'t',$2)`, [u.id, auth.hashToken(token)]);

    const { rows: [cat] } = await db.query(`INSERT INTO product_categories (name) VALUES ('Lighting') RETURNING id`);
    const product = async (name, brand, categoryId = null, active = true) => (await db.query(
      `INSERT INTO products (name, brand, category_id, is_active) VALUES ($1,$2,$3,$4) RETURNING id`, [name, brand, categoryId, active])).rows[0].id;
    const variant = async (productId, v) => (await db.query(
      `INSERT INTO product_variants (product_id, sku, barcode, internal_barcode, supplier_barcode, selling_price, cost_price, stock_qty, is_active)
       VALUES ($1,$2,$3,$4,$5,10,6,5,$6) RETURNING id`,
      [productId, v.sku, v.barcode || null, v.internal || null, v.supplier || null, v.active ?? true])).rows[0].id;

    const panel = await product('Ceiling panel', 'Lumora', cat.id);
    ids.byName = await variant(panel, { sku: 'CP-001' });
    const cable = await product('Copper wire', 'Ducab');
    ids.bySku = await variant(cable, { sku: 'DUC-25MM-RED' });
    ids.byBarcode = await variant(cable, { sku: 'DUC-4MM', barcode: '6291041500213' });
    const sw = await product('Wall switch', 'Schneider');
    ids.byInternal = await variant(sw, { sku: 'SW-1G', internal: 'INT-778899' });
    ids.bySupplier = await variant(sw, { sku: 'SW-2G', supplier: 'SUPX-445566' });
    const bulb = await product('Bulb', 'Philips');
    ids.byAttrValue = await variant(bulb, { sku: 'BLB-A60' });
    ids.inactiveVariant = await variant(bulb, { sku: 'BLB-WARMWHITE-OLD', active: false });
    const old = await product('Warmwhite discontinued', 'Philips', null, false);
    ids.inactiveProduct = await variant(old, { sku: 'OLD-1' });
    const { rows: [attr] } = await db.query(`INSERT INTO product_attributes (name) VALUES ('Colour temperature') RETURNING id`);
    const { rows: [val] } = await db.query(`INSERT INTO product_attribute_values (attribute_id, value) VALUES ($1,'Warmwhite 3000K') RETURNING id`, [attr.id]);
    await db.query(`INSERT INTO product_variant_attributes (variant_id, attribute_value_id) VALUES ($1,$2)`, [ids.byAttrValue, val.id]);

    const express = require('express');
    request = require('supertest');
    app = express();
    app.use(express.json());
    app.use('/products', require('../../server/routes/products'));
  }, 60000);

  afterAll(async () => {
    if (db) await db.getPool().end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    if (admin) await admin.end();
  });

  it('matches product name and brand, case-insensitive, anywhere in the text', async () => {
    expect(await search('eiling pan')).toEqual([ids.byName]);
    expect(await search('LUMORA')).toEqual([ids.byName]);
  });

  it('matches SKU and each barcode column, also in part', async () => {
    expect(await search('25mm-red')).toEqual([ids.bySku]);
    expect(await search('6291041500213')).toEqual([ids.byBarcode]);
    expect(await search('INT-7788')).toEqual([ids.byInternal]);
    expect(await search('supx-445566')).toEqual([ids.bySupplier]);
  });

  it('matches attribute values and attribute names', async () => {
    expect(await search('warmwhite')).toEqual([ids.byAttrValue]); // inactive variant/product left out
    expect(await search('colour temp')).toEqual([ids.byAttrValue]);
  });

  it('lists every variant of a product found by name, sorted by name then SKU', async () => {
    // Same product name: DUC-25MM-RED sorts before DUC-4MM.
    expect(await search('ducab')).toEqual([ids.bySku, ids.byBarcode]);
  });

  it('a scanned code puts the product that owns it first', async () => {
    const r = await search('6291041500213', '&limit=5');
    expect(r[0]).toBe(ids.byBarcode);
  });

  it('filters by category, and an empty search browses active items', async () => {
    const { rows: [cat] } = await db.query(`SELECT id FROM product_categories WHERE name = 'Lighting'`);
    expect(await search('', `&categoryId=${cat.id}`)).toEqual([ids.byName]);
    const all = await search('', '&limit=100');
    expect(all).not.toContain(ids.inactiveVariant);
    expect(all).not.toContain(ids.inactiveProduct);
    expect(all).toHaveLength(6);
  });

  it('finds nothing for text that is nowhere', async () => {
    expect(await search('zzqqxx')).toEqual([]);
  });
});
