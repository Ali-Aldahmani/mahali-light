/**
 * Restore from an uploaded backup file (plan §9): manifest in every backup,
 * the preflight gate (guilty until proven ours), archive-safety guards, the
 * two-step confirm and the uploads-folder swap.
 *
 * pg_dump / pg_restore are stubbed (as in backupEncryption.test.js); the
 * HTTP layer is the real router with a real Admin session.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.INVOICE_TEST_PG_PORT);
const DUMP = 'STUB-PG-DUMP-restore-from-file';
const SECRET = 'restore-from-file-test-secret-0123456789abcdef';

describe.skipIf(!enabled)('restore from an uploaded file', () => {
  let db, admin, app, request, token, tar, backupService, maintenanceMode;
  const database = `restore_file_${randomUUID().replaceAll('-', '')}`;
  let created = false;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mahali-rff-'));
  const backupDir = path.join(work, 'backups');
  const uploadsDir = path.join(work, 'uploads');
  const saved = { secret: process.env.MAHALI_BACKUP_SECRET, uploads: process.env.UPLOADS_DIR };
  let restoredDump = null;
  let ownArchive;

  const upload = (file, fields = {}) => {
    let r = request(app).post('/api/backup/restore-from-file').auth(token, { type: 'bearer' });
    for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
    return r.attach('file', file);
  };
  const confirm = (id, body) => request(app).post(`/api/backup/restore-from-file/${id}`).auth(token, { type: 'bearer' })
    .send({ confirm: 'RESTORE', confirmDelaySeconds: 0, ...body });
  const waitIdle = async () => {
    for (let i = 0; i < 200 && !maintenanceMode.status().reason?.startsWith('Restore complete') && restoredDump === null; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 100));
  };
  // Build an archive by hand: files = { name: content }.
  async function makeArchive(files, name = 'custom.tar.gz') {
    const dir = fs.mkdtempSync(path.join(work, 'mk-'));
    for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c);
    const out = path.join(work, name);
    await tar.c({ gzip: true, file: out, cwd: dir }, Object.keys(files));
    return out;
  }
  async function unpack(file) {
    const dir = fs.mkdtempSync(path.join(work, 'un-'));
    await tar.x({ file, cwd: dir });
    return dir;
  }

  beforeAll(async () => {
    process.env.MAHALI_BACKUP_SECRET = SECRET;
    process.env.UPLOADS_DIR = uploadsDir;
    fs.mkdirSync(uploadsDir, { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, 'kept.txt'), 'from the backup');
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
    tar = require('tar');
    const dbBackup = require('../../server/backup/strategies/dbBackup');
    dbBackup.backupDatabase = async (out) => {
      await fs.promises.mkdir(path.dirname(out), { recursive: true });
      await fs.promises.writeFile(out, DUMP);
      return { path: out, sizeBytes: DUMP.length };
    };
    dbBackup.restoreDatabase = async (p) => { restoredDump = await fs.promises.readFile(p, 'utf8'); return { success: true }; };
    backupService = require('../../server/backup/backupService');
    maintenanceMode = require('../../server/backup/maintenanceMode');
    await backupService.loadSettings();
    await db.query(`UPDATE backup_settings SET local_enabled = true, local_path = $1, nas_enabled = false,
                    usb_enabled = false, encryption_enabled = false`, [backupDir]);

    const auth = require('../../server/middleware/auth');
    const { rows: [u] } = await db.query(`SELECT id FROM users WHERE username = 'admin'`);
    token = auth.signToken({ sub: u.id });
    await db.query(`INSERT INTO user_sessions (user_id, pc_identifier, token_hash) VALUES ($1,'t',$2)`, [u.id, auth.hashToken(token)]);
    const express = require('express');
    request = require('supertest');
    app = express();
    app.use(express.json());
    app.use('/api/backup', require('../../server/routes/backup'));
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ code: err.code, message: err.message }));
  }, 60000);

  afterAll(async () => {
    maintenanceMode?.disable();
    process.env.MAHALI_BACKUP_SECRET = saved.secret;
    if (saved.uploads === undefined) delete process.env.UPLOADS_DIR; else process.env.UPLOADS_DIR = saved.uploads;
    if (db) await db.getPool().end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    if (admin) await admin.end();
    fs.rmSync(work, { recursive: true, force: true });
  });

  it('every full backup carries a manifest: checksums, schema, shop identity, HMAC', async () => {
    const { jobId, status } = await backupService.runBackup({ type: 'full', triggeredBy: 'manual', scheduleKey: 'manual:full' });
    expect(status).toBe('completed');
    ownArchive = (await db.query(`SELECT local_file_path FROM backup_jobs WHERE id = $1`, [jobId])).rows[0].local_file_path;
    const dir = await unpack(ownArchive);
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const { rows: [shop] } = await db.query(`SELECT shop_id FROM shop_identity`);
    expect(m).toMatchObject({ format: 'bytecra-backup', formatVersion: 1, shopId: shop.shop_id, type: 'full' });
    expect(m.migrations).toContain('073_shop_identity.sql');
    expect(Object.keys(m.files).some((f) => f.endsWith('-db.dump'))).toBe(true);
    expect(Object.keys(m.files).some((f) => f.endsWith('-uploads.zip'))).toBe(true);
    expect(m.hmac).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a file that is not a backup', async () => {
    const junk = path.join(work, 'photo.jpg');
    fs.writeFileSync(junk, 'definitely not a tarball');
    const r = await upload(junk);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'rejected', uploadId: null });
    expect(r.body.data.reasons[0]).toMatch(/isn't a Bytecra POS backup/);
  });

  it('rejects path escapes and unexpected entries without writing them', async () => {
    const dir = fs.mkdtempSync(path.join(work, 'slip-'));
    fs.writeFileSync(path.join(dir, 'x-db.dump'), DUMP);
    const evil = path.join(work, 'slip.tar.gz');
    // A tar entry named ../escaped.txt
    await tar.c({ gzip: true, file: evil, cwd: dir, preservePaths: true,
      onWriteEntry: (e) => { if (e.path === 'x-db.dump') e.path = '../escaped-db.dump'; } }, ['x-db.dump']);
    const r = await upload(evil);
    expect(r.body.data.status).toBe('rejected');
    expect(fs.existsSync(path.join(os.tmpdir(), 'mahali-restore-upload', 'escaped-db.dump'))).toBe(false);
    const other = await makeArchive({ 'x-db.dump': DUMP, 'run-me.bat': 'echo hi' });
    expect((await upload(other)).body.data.reasons[0]).toMatch(/Unexpected file/);
  });

  it('rejects a damaged or altered backup', async () => {
    const dir = await unpack(ownArchive);
    const dump = fs.readdirSync(dir).find((f) => f.endsWith('-db.dump'));
    fs.writeFileSync(path.join(dir, dump), 'TAMPERED');
    const bad = path.join(work, 'tampered.tar.gz');
    await tar.c({ gzip: true, file: bad, cwd: dir }, fs.readdirSync(dir));
    const r = await upload(bad);
    expect(r.body.data.status).toBe('rejected');
    expect(r.body.data.reasons[0]).toMatch(/corrupted/);

    // Same bytes, but the manifest edited (e.g. shop swapped) -> HMAC fails.
    const dir2 = await unpack(ownArchive);
    const m = JSON.parse(fs.readFileSync(path.join(dir2, 'manifest.json'), 'utf8'));
    m.shopName = 'Somebody else';
    fs.writeFileSync(path.join(dir2, 'manifest.json'), JSON.stringify(m));
    const edited = path.join(work, 'edited.tar.gz');
    await tar.c({ gzip: true, file: edited, cwd: dir2 }, fs.readdirSync(dir2));
    expect((await upload(edited)).body.data.reasons[0]).toMatch(/changed after it was made/);
  });

  it('rejects a backup from a newer version of the app', async () => {
    const dir = await unpack(ownArchive);
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    delete m.hmac;
    m.migrations.push('999_from_the_future.sql');
    m.appVersion = '99.0.0';
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
    const newer = path.join(work, 'newer.tar.gz');
    await tar.c({ gzip: true, file: newer, cwd: dir }, fs.readdirSync(dir));
    const r = await upload(newer);
    expect(r.body.data.status).toBe('rejected');
    expect(r.body.data.reasons[0]).toMatch(/newer version of Bytecra POS \(99\.0\.0\)/);
  });

  it('warns about a different shop and needs the risks accepted', async () => {
    // Only a warning when this installation has data to lose.
    const { rows: [p] } = await db.query(`INSERT INTO products (name) VALUES ('Existing stock') RETURNING id`);
    const dir = await unpack(ownArchive);
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    delete m.hmac;
    m.shopId = randomUUID();
    m.shopName = 'Other Shop LLC';
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
    const other = path.join(work, 'other.tar.gz');
    await tar.c({ gzip: true, file: other, cwd: dir }, fs.readdirSync(dir));
    const r = await upload(other);
    expect(r.body.data.status).toBe('needs_confirm');
    expect(r.body.data.warnings.join(' ')).toMatch(/different shop \("Other Shop LLC"\)/);
    const refused = await confirm(r.body.data.uploadId, {});
    expect(refused.status).toBe(409);
    await request(app).delete(`/api/backup/restore-from-file/${r.body.data.uploadId}`).auth(token, { type: 'bearer' });
    expect((await confirm(r.body.data.uploadId, { acceptRisks: true })).status).toBe(404);
    await db.query(`DELETE FROM products WHERE id = $1`, [p.id]);
  });

  it('restores its own backup after confirmation, replacing (not merging) uploads', async () => {
    fs.writeFileSync(path.join(uploadsDir, 'stale-after-backup.txt'), 'should disappear');
    const r = await upload(ownArchive);
    expect(r.body.data.status).toBe('ok');
    expect(r.body.data.summary).toMatchObject({ sameShop: true, signature: 'valid' });
    restoredDump = null;
    const go = await confirm(r.body.data.uploadId, { acceptRisks: true });
    expect(go.status).toBe(200);
    await waitIdle();
    expect(restoredDump).toBe(DUMP);
    expect(fs.existsSync(path.join(uploadsDir, 'kept.txt'))).toBe(true);
    expect(fs.existsSync(path.join(uploadsDir, 'stale-after-backup.txt'))).toBe(false);
    expect(maintenanceMode.status().reason).toMatch(/Restore complete/);
    maintenanceMode.disable();
    // One use only.
    expect((await confirm(r.body.data.uploadId, {})).status).toBe(404);
  });

  it('opens an encrypted backup from another PC only with its backup key', async () => {
    await db.query(`UPDATE backup_settings SET encryption_enabled = true`);
    const { jobId } = await backupService.runBackup({ type: 'db_only', triggeredBy: 'manual', scheduleKey: 'manual:db_only' });
    await db.query(`UPDATE backup_settings SET encryption_enabled = false`);
    const enc = (await db.query(`SELECT local_file_path FROM backup_jobs WHERE id = $1`, [jobId])).rows[0].local_file_path;
    const copy = path.join(work, 'enc-copy.tar.gz.enc');
    fs.copyFileSync(enc, copy);
    process.env.MAHALI_BACKUP_SECRET = 'a-different-pc-secret-000000000000000000';
    try {
      const no = await upload(copy);
      expect(no.body.data.status).toBe('rejected');
      expect(no.body.data.reasons[0]).toMatch(/encrypted/);
      fs.copyFileSync(enc, copy);
      const yes = await upload(copy, { backupKey: SECRET });
      expect(yes.body.data.status).not.toBe('rejected');
      expect(yes.body.data.summary.signature).toBe('valid');
      await request(app).delete(`/api/backup/restore-from-file/${yes.body.data.uploadId}`).auth(token, { type: 'bearer' });
    } finally {
      process.env.MAHALI_BACKUP_SECRET = SECRET;
    }
  });
});
