/**
 * Plan Phase 8: "Import from an existing installation" in the first-run
 * wizard. A new installation (setup not finished) restores a backup made by
 * another installation — the Docker version or an old PC — using the setup
 * code instead of an Admin sign-in, through the same validation gate as
 * Settings -> Backup -> Restore from a file.
 *
 * pg_dump / pg_restore are stubbed as in backupRestoreFromFile.test.js.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.INVOICE_TEST_PG_PORT);
const DUMP = 'STUB-PG-DUMP-old-installation';
const OLD_KEY = 'old-installation-backup-key-0123456789abcdef';
const NEW_KEY = 'new-installation-backup-key-fedcba9876543210';

describe.skipIf(!enabled)('first-run import from an existing installation', () => {
  let db, admin, app, request, tar, manifest, maintenanceMode, code, oldBackup;
  const database = `setup_import_${randomUUID().replaceAll('-', '')}`;
  let created = false;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mahali-imp-'));
  const saved = {
    secret: process.env.MAHALI_BACKUP_SECRET, uploads: process.env.UPLOADS_DIR,
    codeFile: process.env.SETUP_CODE_FILE, restart: process.env.MAHALI_RESTART_AFTER_RESTORE,
  };
  let restoredDump = null;

  const check = (file, token = code, fields = {}) => {
    let r = request(app).post('/api/setup/import');
    if (token) r = r.set('X-Setup-Token', token);
    for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
    return r.attach('file', file);
  };
  const confirm = (id, body, token = code) => request(app).post(`/api/setup/import/${id}`)
    .set('X-Setup-Token', token).send({ confirm: 'RESTORE', ...body });

  // A full backup as the OLD installation would have made it: its own shop
  // id and name, signed with its own backup key.
  async function oldInstallationBackup() {
    const dir = fs.mkdtempSync(path.join(work, 'old-'));
    const stamp = '2026-12-01T10-00-00';
    fs.writeFileSync(path.join(dir, `${stamp}-db.dump`), DUMP);
    const files = {};
    for (const f of fs.readdirSync(dir)) files[f] = await manifest.sha256File(path.join(dir, f));
    const ours = await manifest.currentIdentity();
    const body = {
      format: manifest.FORMAT, formatVersion: 1, type: 'full', appVersion: manifest.appVersion(),
      createdAt: '2026-12-01T10:00:00.000Z', shopId: randomUUID(), shopName: 'Old Shop Electrical',
      migrations: ours.migrations, files,
    };
    fs.writeFileSync(path.join(dir, manifest.NAME), JSON.stringify({ ...body, hmac: manifest.hmacOf(body, OLD_KEY) }));
    const out = path.join(work, 'old-installation.tar.gz');
    await tar.c({ gzip: true, file: out, cwd: dir }, fs.readdirSync(dir));
    return out;
  }

  beforeAll(async () => {
    process.env.MAHALI_BACKUP_SECRET = NEW_KEY;
    process.env.UPLOADS_DIR = path.join(work, 'uploads');
    process.env.SETUP_CODE_FILE = path.join(work, 'setup-code.txt');
    delete process.env.MAHALI_RESTART_AFTER_RESTORE;
    fs.mkdirSync(process.env.UPLOADS_DIR, { recursive: true });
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
    await db.query(`UPDATE app_settings SET setup_completed = false`);
    tar = require('tar');
    manifest = require('../../server/backup/manifest');
    maintenanceMode = require('../../server/backup/maintenanceMode');
    const dbBackup = require('../../server/backup/strategies/dbBackup');
    dbBackup.restoreDatabase = async (p) => { restoredDump = await fs.promises.readFile(p, 'utf8'); return { success: true }; };
    await require('../../server/backup/backupService').loadSettings();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    code = await require('../../server/services/setupTokenService').issueSetupToken();
    expect(code).toBeTruthy();
    oldBackup = await oldInstallationBackup();

    const express = require('express');
    request = require('supertest');
    app = express();
    app.use(express.json());
    app.use('/api/setup', require('../../server/routes/setup'));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ code: err.code, message: err.message }));
  }, 60000);

  afterAll(async () => {
    vi.restoreAllMocks();
    maintenanceMode?.disable();
    for (const [k, env] of [['secret', 'MAHALI_BACKUP_SECRET'], ['uploads', 'UPLOADS_DIR'], ['codeFile', 'SETUP_CODE_FILE'], ['restart', 'MAHALI_RESTART_AFTER_RESTORE']]) {
      if (saved[k] === undefined) delete process.env[env]; else process.env[env] = saved[k];
    }
    if (db) await db.getPool().end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    if (admin) await admin.end();
    fs.rmSync(work, { recursive: true, force: true });
  });

  it('needs the setup code', async () => {
    expect((await check(oldBackup, null)).status).toBe(403);
    expect((await check(oldBackup, 'AAAA-BBBB-CCCC-DDDD')).status).toBe(403);
  });

  it('rejects a file that is not a backup', async () => {
    const junk = path.join(work, 'photo.jpg');
    fs.writeFileSync(junk, 'not a backup at all');
    const r = await check(junk);
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('rejected');
    expect(r.body.data.reasons[0]).toMatch(/isn't a Bytecra POS backup/);
  });

  it("accepts another installation's backup: no 'different shop' or 'tampered' verdict on an empty install", async () => {
    const r = await check(oldBackup);
    expect(r.body.data.status).toBe('needs_confirm');
    expect(r.body.data.summary).toMatchObject({ shopName: 'Old Shop Electrical', signature: 'unchecked', currentHasData: false });
    expect(r.body.data.warnings.join(' ')).not.toMatch(/different shop|REPLACED/);
    expect(r.body.data.warnings.join(' ')).toMatch(/cannot be checked here/);
    await request(app).delete(`/api/setup/import/${r.body.data.uploadId}`).set('X-Setup-Token', code);
  });

  it("verifies the signature with the old installation's key, and refuses an edited manifest under that key", async () => {
    const good = await check(oldBackup, code, { backupKey: OLD_KEY });
    expect(good.body.data.summary.signature).toBe('valid');
    await request(app).delete(`/api/setup/import/${good.body.data.uploadId}`).set('X-Setup-Token', code);

    const dir = fs.mkdtempSync(path.join(work, 'edit-'));
    await tar.x({ file: oldBackup, cwd: dir });
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    m.shopName = 'Edited';
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
    const edited = path.join(work, 'edited.tar.gz');
    await tar.c({ gzip: true, file: edited, cwd: dir }, fs.readdirSync(dir));
    const bad = await check(edited, code, { backupKey: OLD_KEY });
    expect(bad.body.data.status).toBe('rejected');
    expect(bad.body.data.reasons[0]).toMatch(/changed after it was made/);
  });

  it('restores it after RESTORE plus accepted risks, then refuses a second import', async () => {
    const r = await check(oldBackup);
    expect((await confirm(r.body.data.uploadId, {})).status).toBe(409); // risks not accepted
    const go = await confirm(r.body.data.uploadId, { acceptRisks: true });
    expect(go.status).toBe(200);
    expect(go.body.data).toMatchObject({ queued: true, restartsItself: false });
    for (let i = 0; i < 200 && restoredDump === null; i++) await new Promise((res) => setTimeout(res, 25));
    expect(restoredDump).toBe(DUMP);
    maintenanceMode.disable();

    // The restored data says setup is done (it came from a live shop).
    await db.query(`UPDATE app_settings SET setup_completed = true`);
    expect((await check(oldBackup)).status).toBe(409);
  });

  it('the desktop app restarts the API after a restore, Docker does not', () => {
    const { scheduleRestartAfterRestore } = require('../../server/backup/restoreFromFile');
    const exit = vi.fn();
    expect(scheduleRestartAfterRestore({ exit, delayMs: 0 })).toBe(false);
    process.env.MAHALI_RESTART_AFTER_RESTORE = '1';
    vi.useFakeTimers();
    try {
      expect(scheduleRestartAfterRestore({ exit, delayMs: 3000 })).toBe(true);
      vi.advanceTimersByTime(3000);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
      delete process.env.MAHALI_RESTART_AFTER_RESTORE;
    }
  });
});
