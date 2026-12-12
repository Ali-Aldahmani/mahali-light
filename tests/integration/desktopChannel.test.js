/**
 * Update preflight over the desktop channel (server/utils/desktopChannel.js):
 * the server PC's updater asks how many cash drawers are open, whether the
 * license covers the release, and turns maintenance mode on/off.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.INVOICE_TEST_PG_PORT);

describe.skipIf(!enabled)('desktop update channel', () => {
  let db, admin;
  const database = `desk_chan_${randomUUID().replaceAll('-', '')}`;
  let created = false;
  const port = new EventEmitter();
  const replies = [];
  port.postMessage = (m) => replies.push(m);
  const ask = (action, payload) => new Promise((resolve) => {
    const id = replies.length + Math.random();
    const before = replies.length;
    port.emit('message', { data: { type: 'request', id, action, payload } });
    const wait = () => (replies.length > before ? resolve(replies.find((r) => r.id === id)) : setTimeout(wait, 10));
    wait();
  });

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
    require('../../server/utils/desktopChannel').attach({ parentPort: port });
  }, 60000);

  afterAll(async () => {
    require('../../server/backup/maintenanceMode').disable();
    if (db) await db.getPool().end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    if (admin) await admin.end();
  });

  it('reports open cash drawers', async () => {
    let r = await ask('update-preflight', {});
    expect(r.ok).toBe(true);
    expect(r.result.openDrawers).toBe(0);
    const { rows: [d] } = await db.query(`SELECT id FROM cash_drawer LIMIT 1`);
    await db.query(`INSERT INTO cash_drawer_sessions (cash_drawer_id, opening_balance) VALUES ($1, 100)`, [d.id]);
    r = await ask('update-preflight', {});
    expect(r.result.openDrawers).toBe(1);
    expect(r.result.updatesAllowed).toBe(true); // licensing not required here
  });

  it('turns maintenance on and off, and ignores unknown actions', async () => {
    const mm = require('../../server/backup/maintenanceMode');
    const on = await ask('maintenance', { on: true, message: 'Updating to 2.0' });
    expect(on.result.active).toBe(true);
    expect(mm.status().reason).toBe('Updating to 2.0');
    await ask('maintenance', { on: false });
    expect(mm.isActive()).toBe(false);
    const n = replies.length;
    port.emit('message', { data: { type: 'request', id: 'x', action: 'drop-database' } });
    await new Promise((r) => setTimeout(r, 30));
    expect(replies.length).toBe(n);
  });
});
