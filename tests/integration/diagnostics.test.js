/**
 * Diagnostics & error capture (plan §10): request id + real cause on the
 * saved row, client crash reports, the DB-failure fallback file, and the
 * diagnostics zip the shop sends to support.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.INVOICE_TEST_PG_PORT);

describe.skipIf(!enabled)('diagnostics on real PostgreSQL', () => {
  let db, admin, app, request, adminToken, cashierToken, errorLogService;
  const database = `diagnostics_${randomUUID().replaceAll('-', '')}`;
  let created = false;
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mahali-diag-'));
  const savedLogDir = process.env.MAHALI_LOG_DIR;

  async function session(username) {
    const auth = require('../../server/middleware/auth');
    const { rows: [u] } = await db.query(`SELECT id FROM users WHERE username = $1`, [username]);
    const t = auth.signToken({ sub: u.id });
    await db.query(`INSERT INTO user_sessions (user_id, pc_identifier, token_hash) VALUES ($1,'t',$2)`, [u.id, auth.hashToken(t)]);
    return t;
  }
  const waitFor = async (fn) => {
    for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 30)); }
    return null;
  };

  beforeAll(async () => {
    process.env.MAHALI_LOG_DIR = logDir;
    fs.writeFileSync(path.join(logDir, 'api.log'), 'boot ok\nGET /x Authorization: Bearer abcdefghijklmnop.qrstu\npassword=hunter2\n');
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
    errorLogService = require('../../server/services/errorLogService');
    adminToken = await session('admin');
    const { rows: [role] } = await db.query(`SELECT id FROM roles WHERE name = 'Cashier'`);
    await db.query(`INSERT INTO users (username, password_hash, role_id) VALUES ('till1', 'x', $1)`, [role.id]);
    cashierToken = await session('till1');

    const express = require('express');
    request = require('supertest');
    app = express();
    app.use(require('../../server/middleware/requestId').requestId);
    app.use(express.json());
    app.get('/api/boom', (_req, _res, next) => next(new TypeError("Cannot read properties of undefined (reading 'total')")));
    app.use('/api/error-logs', require('../../server/routes/errorLogs'));
    app.use(require('../../server/middleware/errors').errorHandler);
  }, 60000);

  afterAll(async () => {
    if (savedLogDir === undefined) delete process.env.MAHALI_LOG_DIR; else process.env.MAHALI_LOG_DIR = savedLogDir;
    if (db) await db.getPool().end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    if (admin) await admin.end();
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  it('saves the real cause and the request id; the reply stays generic', async () => {
    const r = await request(app).get('/api/boom').set('X-Request-Id', 'req-205-abc');
    expect(r.status).toBe(500);
    expect(r.body.error).toMatchObject({ code: 'INTERNAL_ERROR', requestId: 'req-205-abc' });
    expect(r.body.error.message).not.toMatch(/reading 'total'/);
    const row = await waitFor(async () => (await db.query(`SELECT * FROM error_logs WHERE request_id = 'req-205-abc'`)).rows[0]);
    expect(row.message).toMatch(/Cannot read properties of undefined \(reading 'total'\)/);
    expect(row.stack_trace).toMatch(/TypeError/);
  });

  it('accepts crash reports from any signed-in screen', async () => {
    const r = await request(app).post('/api/error-logs/client').auth(cashierToken, { type: 'bearer' })
      .set('X-PC-Identifier', 'TILL-2')
      .send({ message: 'x is not a function', stack: 'TypeError: x is not a function\n at Cart', componentStack: '\n in Cart\n in Page', url: `/pos?${'q'.repeat(400)}` });
    expect(r.status).toBe(201);
    expect(r.body.data.saved).toBe(true);
    const { rows: [row] } = await db.query(`SELECT * FROM error_logs WHERE id = $1`, [r.body.data.id]);
    expect(row).toMatchObject({ code: 'CLIENT_RUNTIME_ERROR', source: 'web', pc_identifier: 'TILL-2', method: 'CLIENT' });
    expect(row.stack_trace).toMatch(/Component stack:/);
    expect(row.endpoint.length).toBeLessThanOrEqual(200);
    expect((await request(app).post('/api/error-logs/client').auth(cashierToken, { type: 'bearer' }).send({})).status).toBe(400);
    expect((await request(app).post('/api/error-logs/client').send({ message: 'anon' })).status).toBe(401);
  });

  it('keeps an error in a file when the database refuses it', async () => {
    const saved = await errorLogService.logError({
      code: 'INTERNAL_ERROR', message: 'db said no', severity: 'critical', userId: randomUUID(), stackTrace: 'Error: db said no',
    });
    expect(saved).toBeNull();
    const lines = fs.readFileSync(path.join(logDir, 'errors-fallback.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    expect(lines.at(-1)).toMatchObject({ code: 'INTERNAL_ERROR', message: 'db said no', stackTrace: 'Error: db said no' });
    expect(lines.at(-1).notSavedBecause).toMatch(/foreign key/);
  });

  it('exports one verifiable zip for support (Admin only), secrets masked', async () => {
    expect((await request(app).get('/api/error-logs/diagnostics').auth(cashierToken, { type: 'bearer' })).status).toBe(403);
    const r = await request(app).get('/api/error-logs/diagnostics').auth(adminToken, { type: 'bearer' })
      .buffer(true).parse((res, cb) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/zip');
    expect(r.headers['content-disposition']).toMatch(/bytecra-diagnostics-.*\.zip/);
    const unzipper = require('unzipper');
    const dir = await unzipper.Open.buffer(r.body);
    const files = Object.fromEntries(await Promise.all(dir.files.map(async (f) => [f.path, await f.buffer()])));
    const manifest = JSON.parse(files['manifest.json']);
    for (const [name, meta] of Object.entries(manifest.files)) {
      expect(crypto.createHash('sha256').update(files[name]).digest('hex')).toBe(meta.sha256);
    }
    const system = JSON.parse(files['system.json']);
    expect(system.app.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(system.database.migrations).toBeGreaterThan(70);
    const errors = JSON.parse(files['errors.json']).rows;
    expect(errors.some((e) => e.request_id === 'req-205-abc' && /TypeError/.test(e.stack_trace))).toBe(true);
    const apiLog = files['logs/api.log'].toString();
    expect(apiLog).toContain('boot ok');
    expect(apiLog).not.toContain('abcdefghijklmnop');
    expect(apiLog).not.toContain('hunter2');
    expect(files['logs/errors-fallback.jsonl'].toString()).toContain('db said no');
    const { rows } = await db.query(`SELECT 1 FROM activity_log WHERE action = 'errors.diagnostics_exported'`);
    expect(rows.length).toBe(1);
  });
});
