/**
 * Desktop licensing through the API on real PostgreSQL: unlicensed → new
 * business changes refused, records still readable; a genuine license for
 * this PC unlocks writes; another PC's license is refused; till limit.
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

describe.skipIf(!enabled)('license enforcement (desktop) on real PostgreSQL', () => {
  let db, admin, app, request, licenseService, format, getFingerprint, adminToken;
  const database = `license_${randomUUID().replaceAll('-', '')}`;
  let created = false;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mahali-license-'));
  const keys = crypto.generateKeyPairSync('ed25519');
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    Object.assign(process.env, {
      PGHOST: '127.0.0.1', PGPORT: process.env.INVOICE_TEST_PG_PORT,
      PGUSER: process.env.INVOICE_TEST_PG_USER || 'postgres',
      PGPASSWORD: process.env.INVOICE_TEST_PG_PASSWORD || '', PGDATABASE: database,
      MAHALI_LICENSE_REQUIRED: '1',
      MAHALI_LICENSE_FILE: path.join(dir, 'license.json'),
      MAHALI_LICENSE_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }),
      MAHALI_INSTALL_ID: 'test-install',
      MAHALI_SERVER_PC_ID: 'server-pc',
    });
    const { Pool } = require('pg');
    admin = new Pool({ database: 'postgres' });
    await admin.query(`CREATE DATABASE ${database}`);
    created = true;
    db = require('../../server/db/postgres');
    await require('../../server/db/migrate').runMigrations();
    await require('../../server/db/seed').run();
    licenseService = require('../../server/licensing/licenseService');
    format = require('../../server/licensing/format');
    ({ getFingerprint } = require('../../server/licensing/fingerprint'));
    await licenseService.init();

    const express = require('express');
    request = require('supertest');
    app = express();
    app.use(express.json());
    app.use(require('../../server/licensing/middleware').requireLicenseForWrites());
    app.use('/api/auth', require('../../server/routes/auth'));
    app.use('/api/license', require('../../server/routes/license'));
    app.use('/api/customers', require('../../server/routes/customers'));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ code: err.code, message: err.message }));

    const auth = require('../../server/middleware/auth');
    const { rows: [u] } = await db.query(`SELECT id FROM users WHERE username = 'admin'`);
    adminToken = auth.signToken({ sub: u.id });
    await db.query(`INSERT INTO user_sessions (user_id, pc_identifier, token_hash) VALUES ($1,'server-pc',$2)`, [u.id, auth.hashToken(adminToken)]);
  }, 60000);

  afterAll(async () => {
    licenseService?.stop();
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    if (db) await db.getPool().end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    if (admin) await admin.end();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const bearer = () => ({ Authorization: `Bearer ${adminToken}` });
  const newCustomer = () => request(app).post('/api/customers').set(bearer())
    .send({ name: `Lic ${Date.now()}`, phone: `05${Math.floor(10000000 + Math.random() * 89999999)}` });

  it('unlicensed: status is public, reads work, new business changes are refused', async () => {
    const st = await request(app).get('/api/license/status');
    expect(st.body.data).toMatchObject({ required: true, state: 'missing', writable: false });
    expect((await request(app).get('/api/customers').set(bearer())).status).toBe(200);
    const w = await newCustomer();
    expect(w.status).toBe(403);
    expect(w.body.code).toBe('LICENSE_REQUIRED');
  });

  it('shows the request code to an Admin only', async () => {
    const r = await request(app).get('/api/license/request-code').set(bearer());
    expect(r.status).toBe(200);
    const parsed = format.parseRequestCode(r.body.data.requestCode);
    expect(parsed.installId).toBe('test-install');
    expect((await request(app).get('/api/license/request-code')).status).toBe(401);
  });

  it('refuses a license for another PC and a forged one, keeping the state', async () => {
    const other = format.sign({ plan: 'lifetime', shop: 'X', installId: 'x', fingerprint: ['x', 'y', 'z'] }, keys.privateKey).code;
    const r1 = await request(app).post('/api/license/activate').set(bearer()).send({ code: other });
    expect(r1.status).toBe(400);
    expect(r1.body.message).toMatch(/different computer/);
    const forged = format.sign({ plan: 'lifetime', shop: 'X', installId: 'x', fingerprint: await getFingerprint() }, crypto.generateKeyPairSync('ed25519').privateKey).code;
    const r2 = await request(app).post('/api/license/activate').set(bearer()).send({ code: forged });
    expect(r2.status).toBe(400);
    expect(licenseService.status().state).toBe('missing');
    expect(fs.existsSync(path.join(dir, 'license.json'))).toBe(false);
  });

  it('a genuine license for this PC unlocks writes and survives a restart', async () => {
    const { code } = format.sign({
      plan: 'long', shop: 'Test', installId: 'test-install', tills: 1,
      expiresAt: new Date(Date.now() + 100 * 86400000).toISOString(),
      fingerprint: await getFingerprint(),
    }, keys.privateKey);
    const r = await request(app).post('/api/license/activate').set(bearer()).send({ code });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ state: 'valid', plan: 'long', tills: 1 });
    expect((await newCustomer()).status).toBe(201);
    await licenseService.refresh(); // as on the next boot
    expect(licenseService.status().state).toBe('valid');
  });

  it('enforces the till limit (the server PC never counts)', async () => {
    const login = (pc) => request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin123', pcIdentifier: pc });
    expect((await login('till-1')).status).toBe(200);
    expect((await login('server-pc')).status).toBe(200);
    expect((await login('till-1')).status).toBe(200); // already in
    const r = await login('till-2');
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('LICENSE_TILL_LIMIT');
  });
});
