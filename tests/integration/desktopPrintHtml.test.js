/**
 * Desktop native printing: the till prints the server-rendered HTML of a
 * receipt / invoice (GET /api/print/:kind/:id/html) with webContents.print,
 * so tills need no PDF engine. The page must be inert (script-free CSP) and
 * the receipt must carry its paper width.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.INVOICE_TEST_PG_PORT);

describe.skipIf(!enabled)('desktop print HTML on real PostgreSQL', () => {
  let db, admin, app, request, token, invoiceId;
  const database = `print_html_${randomUUID().replaceAll('-', '')}`;
  let created = false;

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
    const { rows: [inv] } = await db.query(
      `INSERT INTO invoices (invoice_number, status, subtotal, total, created_by)
       VALUES ('INV-PRINT-1', 'confirmed', 100, 105, $1) RETURNING id`, [u.id]);
    invoiceId = inv.id;
    await db.query(
      `INSERT INTO invoice_items (invoice_id, product_name, quantity, unit_price, cost_price_at_time, line_subtotal, line_total)
       VALUES ($1, 'LED Bulb <b>12W</b>', 2, 50, 30, 100, 105)`, [invoiceId]);
    await db.query(`INSERT INTO invoice_payments (invoice_id, method, amount) VALUES ($1, 'cash', 105)`, [invoiceId]);

    const express = require('express');
    request = require('supertest');
    app = express();
    app.use('/api/print', require('../../server/routes/print'));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ code: err.code, message: err.message }));
  }, 60000);

  afterAll(async () => {
    if (db) await db.getPool().end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    if (admin) await admin.end();
  });

  it('serves an inert receipt page sized to the paper roll', async () => {
    const r = await request(app).get(`/api/print/receipt/${invoiceId}/html`).auth(token, { type: 'bearer' });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/text\/html/);
    expect(r.headers['x-receipt-width-mm']).toMatch(/^(58|80)$/);
    expect(r.text).toContain('Content-Security-Policy');
    expect(r.text).toMatch(/@page \{ size: \d+mm auto/);
    expect(r.text).toContain('INV-PRINT-1');
    expect(r.text).not.toContain('<b>12W</b>'); // item names are escaped
  });

  it('serves the A4 invoice page, and refuses strangers and unknown ids', async () => {
    const ok = await request(app).get(`/api/print/invoice/${invoiceId}/html`).auth(token, { type: 'bearer' });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain('INV-PRINT-1');
    expect((await request(app).get(`/api/print/invoice/${invoiceId}/html`)).status).toBe(401);
    expect((await request(app).get(`/api/print/invoice/${randomUUID()}/html`).auth(token, { type: 'bearer' })).status).toBe(404);
  });
});
