/**
 * Plan §11.1: critical changes and their audit entries commit or roll back
 * together. A trigger makes activity_log refuse one action at a time: the
 * business change must then be rolled back too (no silent unaudited price,
 * permission or account change), and with the trigger gone both commit.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.INVOICE_TEST_PG_PORT);

describe.skipIf(!enabled)('transactional audit on critical paths', () => {
  let db, admin, app, request, token, productId, variantId, roleId, userId;
  const database = `audit_tx_${randomUUID().replaceAll('-', '')}`;
  let created = false;

  const api = (method, url, body) => request(app)[method](url).auth(token, { type: 'bearer' }).send(body || {});
  const refuse = (action) => db.query(`
    CREATE OR REPLACE FUNCTION refuse_audit() RETURNS trigger AS $$
    BEGIN
      IF NEW.action = '${action}' THEN RAISE EXCEPTION 'audit store unavailable'; END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS refuse_audit ON activity_log;
    CREATE TRIGGER refuse_audit BEFORE INSERT ON activity_log FOR EACH ROW EXECUTE FUNCTION refuse_audit();`);
  const allow = () => db.query(`DROP TRIGGER IF EXISTS refuse_audit ON activity_log`);
  const audits = async (action, entityId) => (await db.query(
    `SELECT * FROM activity_log WHERE action = $1 AND entity_id = $2`, [action, entityId])).rows;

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
    ({ rows: [{ id: productId }] } = await db.query(`INSERT INTO products (name) VALUES ('Audit lamp') RETURNING id`));
    ({ rows: [{ id: variantId }] } = await db.query(
      `INSERT INTO product_variants (product_id, sku, selling_price, cost_price, stock_qty) VALUES ($1, 'AUD-1', 10, 6, 0) RETURNING id`, [productId]));
    ({ rows: [{ id: roleId }] } = await db.query(`INSERT INTO roles (name, is_system) VALUES ('Audit role', false) RETURNING id`));
    const { rows: [cashier] } = await db.query(`SELECT id FROM roles WHERE name = 'Cashier'`);
    ({ rows: [{ id: userId }] } = await db.query(
      `INSERT INTO users (username, password_hash, role_id) VALUES ('audited', 'x', $1) RETURNING id`, [cashier.id]));

    const express = require('express');
    request = require('supertest');
    app = express();
    app.use(express.json());
    app.use('/api/products', require('../../server/routes/products'));
    app.use('/api/users', require('../../server/routes/users'));
    app.use('/api/roles', require('../../server/routes/roles'));
    app.use(require('../../server/middleware/errors').errorHandler);
  }, 60000);

  afterAll(async () => {
    if (db) { await allow().catch(() => {}); await db.getPool().end(); }
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    if (admin) await admin.end();
  });

  it('a price change does not happen without its audit entry', async () => {
    await refuse('variant.updated');
    const r = await api('put', `/api/products/${productId}/variants/${variantId}`, { sellingPrice: 99 });
    expect(r.status).toBe(500);
    const { rows: [v] } = await db.query(`SELECT selling_price FROM product_variants WHERE id = $1`, [variantId]);
    expect(Number(v.selling_price)).toBe(10);
    await allow();
    expect((await api('put', `/api/products/${productId}/variants/${variantId}`, { sellingPrice: 12 })).status).toBe(200);
    const [row] = await audits('variant.updated', variantId);
    expect(row.old_value).toMatchObject({ sellingPrice: 10 });
    expect(row.new_value).toMatchObject({ sellingPrice: 12 });
  });

  it('role permissions and user deactivation are audited or not changed', async () => {
    await refuse('role.permissions_updated');
    expect((await api('put', `/api/roles/${roleId}/permissions`, { permissionKeys: ['product.view'] })).status).toBe(500);
    expect((await db.query(`SELECT COUNT(*)::int AS n FROM role_permissions WHERE role_id = $1`, [roleId])).rows[0].n).toBe(0);
    await refuse('user.deactivated');
    expect((await api('delete', `/api/users/${userId}`)).status).toBe(500);
    expect((await db.query(`SELECT is_active FROM users WHERE id = $1`, [userId])).rows[0].is_active).toBe(true);
    await allow();
    expect((await api('put', `/api/roles/${roleId}/permissions`, { permissionKeys: ['product.view'] })).status).toBe(200);
    expect(await audits('role.permissions_updated', roleId)).toHaveLength(1);
    expect((await api('delete', `/api/users/${userId}`)).status).toBe(200);
    expect(await audits('user.deactivated', userId)).toHaveLength(1);
  });

  it('a refused product deletion leaves no orphan audit row and no change', async () => {
    await refuse('product.deleted');
    expect((await api('delete', `/api/products/${productId}`)).status).toBe(500);
    expect((await db.query(`SELECT is_active FROM products WHERE id = $1`, [productId])).rows[0].is_active).toBe(true);
    expect(await audits('product.deleted', productId)).toHaveLength(0);
    await allow();
  });
});
