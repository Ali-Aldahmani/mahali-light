'use strict';

// Restore from an uploaded backup file (plan §9). Two calls, never one:
//   1. preflight(upload)  -> extract with the untrusted-archive guards, check
//      checksums / signature / schema / shop, and return a verdict.
//   2. confirm(uploadId)  -> run the normal atomic restore from the prepared
//      folder. 'needs_confirm' verdicts also need acceptRisks: true.
// The file is guilty until proven ours: anything that is not a Bytecra POS
// backup, is damaged, or comes from a newer app is rejected outright.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const backupService = require('./backupService');
const manifest = require('./manifest');
const { query } = require('../db/postgres');

const TTL_MS = 30 * 60 * 1000;
const pending = new Map(); // uploadId -> { dir, verdict, userId, expires }

function workRoot() {
  return path.join(os.tmpdir(), 'mahali-restore-upload');
}

function shippedMigrations() {
  const dir = path.join(__dirname, '..', 'db', 'migrations');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
}

async function currentHasShopData() {
  // A fresh install (setup not finished, no sales) has nothing to lose.
  const r = await query(`SELECT
      (SELECT COUNT(*)::int FROM invoices) AS invoices,
      (SELECT COUNT(*)::int FROM products) AS products`).catch(() => ({ rows: [{ invoices: 0, products: 0 }] }));
  return r.rows[0].invoices > 0 || r.rows[0].products > 0;
}

async function drop(uploadId) {
  const p = pending.get(uploadId);
  pending.delete(uploadId);
  if (p) await fs.promises.rm(p.dir, { recursive: true, force: true }).catch(() => {});
}

function sweep() {
  const now = Date.now();
  for (const [id, p] of pending) if (p.expires < now) drop(id);
}

// -> verdict { uploadId, status: 'ok'|'needs_confirm'|'rejected', reasons[], warnings[], summary }
async function preflight({ filePath, originalName, userId, secret }) {
  sweep();
  const uploadId = crypto.randomUUID();
  const dir = path.join(workRoot(), uploadId);
  const reasons = [];
  const warnings = [];
  let prepared = null;
  try {
    prepared = await backupService.prepareArchive(filePath, dir, { secret: secret || undefined });
  } catch (err) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    let message = err.message;
    if (err.code === 'BIZ_BACKUP_DECRYPT_FAILED' || /decrypt|auth/i.test(err.message)) {
      message = 'This backup is encrypted and could not be opened. Enter the backup key of the installation that made it.';
    } else if (err.code === 'BIZ_BACKUP_ENCRYPTION_KEY_MISSING') {
      message = 'This backup is encrypted. Enter the backup key of the installation that made it.';
    } else if (!err.code || err.code === 'TAR_BAD_ARCHIVE') {
      message = "This isn't a Bytecra POS backup file.";
    }
    return { uploadId: null, status: 'rejected', reasons: [message], warnings, summary: { fileName: originalName } };
  } finally {
    await fs.promises.rm(filePath, { force: true }).catch(() => {});
  }

  const m = prepared.manifest;
  const summary = { fileName: originalName, files: prepared.files };
  if (!m) {
    warnings.push('This backup was made by an older version without a manifest: its origin, version and shop cannot be checked.');
  } else {
    Object.assign(summary, {
      appVersion: m.appVersion,
      createdAt: m.createdAt,
      shopName: m.shopName,
      type: m.type,
      signature: m.verification.hmac,
    });
    // Newer schema than this app knows -> would run old code on it (F-UPD-01).
    const shipped = new Set(shippedMigrations());
    const unknown = (m.migrations || []).filter((x) => !shipped.has(x));
    if (unknown.length) {
      reasons.push(`This backup comes from a newer version of Bytecra POS (${m.appVersion || 'unknown'}). Update this installation first, then restore.`);
    }
    const ours = await manifest.currentIdentity();
    summary.sameShop = Boolean(m.shopId && ours.shopId && m.shopId === ours.shopId);
    // On an empty install (a new PC, the first-run import) every backup is
    // "from another shop": only worth a warning when there is data to lose.
    if (!summary.sameShop && await currentHasShopData()) {
      warnings.push(`This backup is from a different shop${m.shopName ? ` ("${m.shopName}")` : ''}, made ${m.createdAt ? new Date(m.createdAt).toISOString().slice(0, 16).replace('T', ' ') : 'at an unknown time'}${m.appVersion ? ` by v${m.appVersion}` : ''}.`);
    }
    if (m.verification.hmac === 'unsigned' || m.verification.hmac === 'unchecked') {
      warnings.push('Its signature cannot be checked here (it was made without this installation\'s backup key).');
    }
    if (!(m.files && Object.keys(m.files).some((f) => f.endsWith('-uploads.zip')))) {
      warnings.push('Database only: product images and attachments are not in this backup.');
    }
  }

  const hasData = await currentHasShopData();
  summary.currentHasData = hasData;
  if (hasData) warnings.push('Everything currently in this installation will be REPLACED by the backup.');

  let status = 'ok';
  if (reasons.length) status = 'rejected';
  else if (warnings.length) status = 'needs_confirm';

  if (status === 'rejected') {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    return { uploadId: null, status, reasons, warnings, summary };
  }
  pending.set(uploadId, { dir, verdict: { status, warnings, summary }, userId, expires: Date.now() + TTL_MS });
  return { uploadId, status, reasons, warnings, summary };
}

function codedError(code, message, status) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

// Validates and claims the pending upload; the restore runs in the background.
function claim({ uploadId, userId, acceptRisks }) {
  sweep();
  const p = pending.get(uploadId);
  if (!p) throw codedError('BIZ_BACKUP_FILE_MISSING', 'This upload has expired. Upload the backup file again.', 404);
  if (p.userId !== userId) throw codedError('AUTH_NO_PERMISSION', 'Only the person who uploaded this backup can restore it.', 403);
  if (p.verdict.status === 'needs_confirm' && acceptRisks !== true) {
    throw codedError('BIZ_INVALID_STATE', 'Confirm the warnings before restoring this backup.', 409);
  }
  pending.delete(uploadId);
  return p;
}

async function run({ claimed, uploadId, userId, confirmDelaySeconds, source = 'file' }) {
  const result = await backupService.restoreExtracted({
    restoreDir: claimed.dir,
    entityId: uploadId,
    label: claimed.verdict.summary.fileName || 'uploaded file',
    userId,
    confirmDelaySeconds,
    source,
  });
  scheduleRestartAfterRestore();
  return result;
}

// A restored database needs a fresh API process (migrations for an older
// backup, caches, pools). The desktop app's supervisor restarts the API when
// it exits, so it can do that itself; Docker/PM2 installs keep the
// "restart the server" message instead.
function scheduleRestartAfterRestore({ exit = process.exit, delayMs = 3000 } = {}) {
  if (process.env.MAHALI_RESTART_AFTER_RESTORE !== '1') return false;
  const t = setTimeout(() => {
    console.log('[restore] restarting the API to load the restored database');
    exit(0);
  }, delayMs);
  if (typeof t.unref === 'function') t.unref();
  return true;
}

module.exports = { preflight, claim, run, drop, workRoot, scheduleRestartAfterRestore, _pending: pending };
