/**
 * Bundled PostgreSQL manager against real binaries. Runs when
 * BYTECRA_TEST_PG_BIN points at a PostgreSQL bin folder (or a standard
 * Windows install is found); skipped otherwise.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { PostgresManager } = require('../../../electron/lib/postgres');

function findBin() {
  if (process.env.BYTECRA_TEST_PG_BIN) return process.env.BYTECRA_TEST_PG_BIN;
  const base = 'C:\\Program Files\\PostgreSQL';
  if (process.platform !== 'win32' || !fs.existsSync(base)) return null;
  const v = fs.readdirSync(base).sort().reverse().find((d) => fs.existsSync(path.join(base, d, 'bin', 'initdb.exe')));
  return v ? path.join(base, v, 'bin') : null;
}

const binDir = findBin();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bpg-'));
const pg = binDir && new PostgresManager({
  binDir,
  dataDir: path.join(root, 'pgdata'),
  logFile: path.join(root, 'logs', 'pg.log'),
  port: 54390 + Math.floor(Math.random() * 50),
  password: 'p'.repeat(20),
});

afterAll(async () => {
  if (pg) await pg.stop().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!binDir)('bundled PostgreSQL manager', () => {
  it('initialises a private cluster, starts it and creates the app database', async () => {
    const first = await pg.up();
    expect(first.created).toBe(true);
    const conf = fs.readFileSync(path.join(root, 'pgdata', 'postgresql.conf'), 'utf8');
    expect(conf).toContain("listen_addresses = '127.0.0.1'");
    expect(conf).toContain(`port = ${pg.port}`);

    const { Client } = require('pg');
    const c = new Client(pg.connection());
    await c.connect();
    const { rows } = await c.query("SELECT current_database() AS db, current_setting('idle_in_transaction_session_timeout') AS t");
    await c.end();
    expect(rows[0]).toEqual({ db: 'mahali_light', t: '5min' });

    const bad = new Client({ ...pg.connection(), password: 'wrong' });
    await expect(bad.connect()).rejects.toThrow(/password authentication failed/);
  }, 120000);

  it('is idempotent and stops cleanly', async () => {
    expect((await pg.up()).created).toBe(false);
    expect(await pg.isRunning()).toBe(true);
    expect(await pg.stop()).toBe(true);
    expect(await pg.isRunning()).toBe(false);
  }, 120000);
});
