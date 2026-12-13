/**
 * Per-user preferences (profile menu > Settings), on real PostgreSQL:
 * a user's font size is theirs alone, comes back with sign-in and /me,
 * and only the five known sizes are accepted.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.INVOICE_TEST_PG_PORT);

describe.skipIf(!enabled)('user preferences', () => {
  let db, admin, app, request;
  const database = `user_prefs_${randomUUID().replaceAll('-', '')}`;
  let created = false;
  const tokens = {};

  beforeAll(async () => {
    Object.assign(process.env, {
      PGHOST: '127.0.0.1', PGPORT: process.env.INVOICE_TEST_PG_PORT,
      PGUSER: process.env.INVOICE_TEST_PG_USER || 'postgres',
      PGPASSWORD: process.env.INVOICE_TEST_PG_PASSWORD || '', PGDATABASE: database,
      JWT_SECRET: process.env.JWT_SECRET || `test-${randomUUID()}`,
    });
    const { Pool } = require('pg');
    admin = new Pool({ database: 'postgres' });
    await admin.query(`CREATE DATABASE ${database}`);
    created = true;
    db = require('../../server/db/postgres');
    await require('../../server/db/migrate').runMigrations();
    await require('../../server/db/seed').run();
    const auth = require('../../server/middleware/auth');
    const { rows: [role] } = await db.query(`SELECT id FROM roles WHERE name = 'Cashier'`);
    for (const name of ['amal', 'badr']) {
      const { rows: [u] } = await db.query(
        `INSERT INTO users (username, password_hash, role_id, is_active) VALUES ($1, 'x', $2, true) RETURNING id`, [name, role.id]);
      tokens[name] = auth.signToken({ sub: u.id });
      await db.query(`INSERT INTO user_sessions (user_id, pc_identifier, token_hash) VALUES ($1, $2, $3)`,
        [u.id, `pc-${name}`, auth.hashToken(tokens[name])]);
    }
    const express = require('express');
    request = require('supertest');
    app = express();
    app.use(express.json());
    app.use('/auth', require('../../server/routes/auth'));
    app.use(require('../../server/middleware/errors').errorHandler);
  }, 60000);

  afterAll(async () => {
    if (db) await db.getPool().end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    if (admin) await admin.end();
  });

  const me = async (name) => (await request(app).get('/auth/me').auth(tokens[name], { type: 'bearer' })).body.data.user;
  const save = (name, body) => request(app).put('/auth/me/preferences').auth(tokens[name], { type: 'bearer' }).send(body);

  it('starts at Regular for a user who never chose', async () => {
    expect((await me('amal')).preferences).toEqual({ fontSize: 'regular' });
  });

  it("saves one user's font size without touching anyone else's", async () => {
    const res = await save('amal', { fontSize: 'very_large' });
    expect(res.status).toBe(200);
    expect(res.body.data.preferences).toEqual({ fontSize: 'very_large' });
    expect((await me('amal')).preferences.fontSize).toBe('very_large');
    expect((await me('badr')).preferences.fontSize).toBe('regular');
    await save('amal', { fontSize: 'small' });
    expect((await me('amal')).preferences.fontSize).toBe('small');
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM user_preferences`);
    expect(rows[0].n).toBe(1);
  });

  it('accepts only the five sizes, and nothing else in the body', async () => {
    for (const fontSize of ['very_small', 'small', 'regular', 'large', 'very_large']) {
      expect((await save('badr', { fontSize })).status).toBe(200);
    }
    expect((await save('badr', { fontSize: 'huge' })).status).toBe(400);
    expect((await save('badr', {})).status).toBe(400);
    // No way to aim at another user's row.
    expect((await save('badr', { fontSize: 'large', userId: 'someone-else' })).status).toBe(400);
    expect((await me('badr')).preferences.fontSize).toBe('very_large');
  });

  it('needs a signed-in user', async () => {
    expect((await request(app).put('/auth/me/preferences').send({ fontSize: 'large' })).status).toBe(401);
  });
});
