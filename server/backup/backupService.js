const fs = require('fs');
const os = require('os');
const path = require('path');
const tar = require('tar');

const { query, withTransaction, getPool } = require('../db/postgres');
const { logActivity } = require('../utils/activityLog');
const notificationService = require('../services/notificationService');

const dbBackup = require('./strategies/dbBackup');
const uploadsBackup = require('./strategies/uploadsBackup');
const configBackup = require('./strategies/configBackup');

const localDestination = require('./destinations/localDestination');
const nasDestination = require('./destinations/nasDestination');
const usbDestination = require('./destinations/usbDestination');

const maintenanceMode = require('./maintenanceMode');
const encryption = require('./encryption');
const manifest = require('./manifest');
const archiveSafety = require('./archiveSafety');
const { emitEvent } = require('../socket/events');

// =======================================================================
// Schedule keys map to local-disk sub-directories AND drive retention.
// =======================================================================
const SCHEDULE_KEYS = {
  '6h': 'db-6h',
  nightly: 'full-nightly',
  weekly: 'full-weekly',
  monthly: 'full-monthly',
  'manual:full': 'manual-full',
  'manual:db_only': 'manual-db',
  'pre-migration': 'pre-migration',
};

let ioInstance = null;
function setIoInstance(io) {
  ioInstance = io;
}

function emit(event, payload) {
  if (!ioInstance) return;
  try {
    // Restore events reach every screen; the rest go to backup.view
    // (server/socket/events.js).
    emitEvent(ioInstance, event, payload);
  } catch (_err) {
    /* best-effort */
  }
}

async function loadSettings() {
  const { rows } = await query(
    `SELECT * FROM backup_settings ORDER BY updated_at DESC LIMIT 1`,
  );
  if (!rows.length) {
    const { rows: created } = await query(
      `INSERT INTO backup_settings (id) VALUES (gen_random_uuid()) RETURNING *`,
    );
    return created[0];
  }
  return rows[0];
}

// =======================================================================
// Job-number sequence — BKP-YYYY-NNNNN, per-year monotonic.
// =======================================================================
async function nextJobNumber() {
  return withTransaction(async (client) => {
    const year = new Date().getFullYear();
    const { rows } = await client.query(
      `INSERT INTO document_sequences (doc_type, year, scope, last_value)
       VALUES ('BKP', $1, '', 1)
       ON CONFLICT (doc_type, year, scope)
       DO UPDATE SET last_value = document_sequences.last_value + 1
       RETURNING last_value`,
      [year],
    );
    const n = String(rows[0].last_value).padStart(5, '0');
    return `BKP-${year}-${n}`;
  });
}

function timestampForFile() {
  const d = new Date();
  const yy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${yy}${mm}${dd}-${hh}${mi}${ss}`;
}

async function tempJobDir(jobId) {
  const dir = path.join(os.tmpdir(), 'mahali-backups', jobId);
  await fs.promises.mkdir(dir, { recursive: true });
  return dir;
}

async function safeRm(p) {
  if (!p) return;
  try {
    await fs.promises.rm(p, { recursive: true, force: true });
  } catch (_e) {
    /* ignore */
  }
}

// =======================================================================
// One backup at a time — enforced by a Postgres advisory lock, not by the
// job row's status. A status check alone meant a crash, power loss or
// restart mid-backup (the self-updater restarts the container) left a row
// stuck at 'running' forever, and every later backup — scheduled or
// manual — was refused as "already in progress", silently. A session
// advisory lock is released by Postgres the moment its connection dies, so
// it can't outlive the process that holds it.
// =======================================================================
const BACKUP_LOCK_KEY = 717171001; // arbitrary, app-wide constant
const INTERRUPTED_MESSAGE = 'Interrupted — the server stopped before this backup finished.';

async function anyRunning() {
  const { rows } = await query(
    `SELECT id, job_number, started_at FROM backup_jobs
      WHERE status = 'running' ORDER BY started_at DESC LIMIT 1`,
  );
  return rows[0] || null;
}

// Only called while holding the lock: no backup can be live anywhere, so
// any 'running' row was orphaned by a process that died mid-backup.
async function failInterruptedJobs(client) {
  const { rows } = await client.query(
    `UPDATE backup_jobs
        SET status = 'failed',
            completed_at = COALESCE(completed_at, NOW()),
            error_message = COALESCE(error_message, $1)
      WHERE status = 'running'
      RETURNING id, job_number, type`,
    [INTERRUPTED_MESSAGE],
  );
  return rows;
}

async function reportInterruptedJobs(jobs) {
  if (!jobs.length) return;
  const settings = await loadSettings().catch(() => ({ notify_on_failure: true }));
  for (const job of jobs) {
    console.warn(`[backupService] ${job.job_number} was interrupted; marked failed.`);
    await logActivity({
      entityType: 'backup',
      entityId: job.id,
      action: 'backup.failed',
      newValue: { error: INTERRUPTED_MESSAGE },
    });
    await notifyFailure({
      settings, job, jobNumber: job.job_number, type: job.type,
      destinationResults: [], message: INTERRUPTED_MESSAGE,
    });
    emit('backup_failed', { jobId: job.id, jobNumber: job.job_number, type: job.type, error: INTERRUPTED_MESSAGE });
  }
}

// Runs fn while holding the backup lock. Returns { locked: false } without
// running fn if another backup holds it.
async function withBackupLock(fn) {
  const client = await getPool().connect();
  let locked = false;
  let broken = false;
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [BACKUP_LOCK_KEY]);
    locked = rows[0].ok === true;
    if (!locked) return { locked: false };
    const interrupted = await failInterruptedJobs(client);
    await reportInterruptedJobs(interrupted);
    return { locked: true, result: await fn() };
  } finally {
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [BACKUP_LOCK_KEY]);
      } catch (_e) {
        broken = true;
      }
    }
    // Destroy (not pool) a connection we couldn't unlock, so the lock dies with it.
    client.release(broken);
  }
}

// Also cleans up orphaned 'running' rows as a side effect. Used at boot and
// by the manual-run endpoint to answer 409 instead of queueing a no-op.
async function isBackupRunning() {
  const { locked } = await withBackupLock(async () => null);
  return !locked;
}

async function recoverInterruptedJobs() {
  await withBackupLock(async () => null);
}

function inProgressError(running) {
  const err = new Error(
    `Backup already in progress${running ? ` (${running.job_number})` : ''}.`,
  );
  err.code = 'BIZ_BACKUP_IN_PROGRESS';
  err.runningJob = running || null;
  return err;
}

// =======================================================================
// Run a backup.
//   type:        'full' | 'db_only'
//   triggeredBy: 'scheduled' | 'manual' | 'pre_migration'
//   scheduleKey: '6h' | 'nightly' | 'weekly' | 'monthly' | 'manual:full' | 'manual:db_only'
//   userId:      uuid (manual only)
// =======================================================================
async function runBackup(opts) {
  const outcome = await withBackupLock(() => runBackupLocked(opts));
  if (!outcome.locked) throw inProgressError(await anyRunning());
  return outcome.result;
}

let scheduleKeyColumn = false; // only ever flips to true
async function hasScheduleKeyColumn() {
  if (scheduleKeyColumn) return true;
  const { rows } = await query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_name = 'backup_jobs' AND column_name = 'schedule_key'
        AND table_schema = current_schema()`,
  );
  scheduleKeyColumn = rows.length > 0;
  return scheduleKeyColumn;
}

async function runBackupLocked({ type, triggeredBy, scheduleKey, userId = null }) {
  const settings = await loadSettings();
  const compressionLevel = settings.compression_enabled ? settings.compression_level : 0;

  const jobNumber = await nextJobNumber();
  // schedule_key (migration 072) is written only once it exists: the
  // pre-migration backup runs BEFORE migrations, on the old schema.
  const withKey = await hasScheduleKeyColumn();
  const { rows: created } = await query(
    `INSERT INTO backup_jobs
       (job_number, type, status, triggered_by, triggered_by_user,
        db_included, uploads_included, config_included${withKey ? ', schedule_key' : ''})
     VALUES ($1,$2,'running',$3,$4,$5,$6,$7${withKey ? ',$8' : ''})
     RETURNING *`,
    [
      jobNumber,
      type,
      triggeredBy,
      userId,
      true,
      type === 'full',
      type === 'full',
      ...(withKey ? [scheduleKey || null] : []),
    ],
  );
  const job = created[0];
  emit('backup_started', { jobId: job.id, jobNumber, type, triggeredBy });

  const startedAt = Date.now();
  const tempDir = await tempJobDir(job.id);
  const timestamp = timestampForFile();
  let archiveName = `${type === 'full' ? 'full' : 'db'}-${timestamp}.tar.gz`;
  let finalArchivePath = null;
  const destinationResults = [];
  let errorMessage = null;
  let strategiesSucceeded = false;

  try {
    // Fail before dumping anything rather than silently writing plaintext.
    if (settings.encryption_enabled) encryption.backupSecret();

    // -------------------- 1. Strategies --------------------
    const dbOut = path.join(tempDir, `${timestamp}-db.dump`);
    await dbBackup.backupDatabase(dbOut, { pgDumpPath: settings.pg_dump_path });
    const componentPaths = [dbOut];

    if (type === 'full') {
      try {
        const uploadsOut = path.join(tempDir, `${timestamp}-uploads.zip`);
        await uploadsBackup.backupUploads(uploadsOut, { compressionLevel });
        componentPaths.push(uploadsOut);
      } catch (err) {
        console.warn('[backupService] uploads backup failed', err.message);
        // We continue — partial backup is still useful.
        errorMessage = `uploads: ${err.message}`;
      }
      try {
        const configOut = path.join(tempDir, `${timestamp}-config.zip`);
        await configBackup.backupConfig(configOut, { compressionLevel });
        componentPaths.push(configOut);
      } catch (err) {
        console.warn('[backupService] config backup failed', err.message);
        errorMessage = `${errorMessage ? errorMessage + ' | ' : ''}config: ${err.message}`;
      }
    }

    // -------------------- 2. Package into archive --------------------
    // manifest.json: checksums, app/schema version, shop identity, HMAC
    // (plan §9.2) — checked by every restore.
    componentPaths.push(await manifest.write(tempDir, componentPaths, { type }));
    finalArchivePath = path.join(tempDir, archiveName);
    await tar.c(
      {
        gzip: { level: compressionLevel || 1 },
        file: finalArchivePath,
        cwd: tempDir,
      },
      componentPaths.map((p) => path.basename(p)),
    );
    if (settings.encryption_enabled) {
      // Only the encrypted copy ever leaves the temp dir (local, NAS, USB).
      const plainArchive = finalArchivePath;
      archiveName = `${archiveName}.enc`;
      finalArchivePath = path.join(tempDir, archiveName);
      await encryption.encryptFile(plainArchive, finalArchivePath);
      await safeRm(plainArchive);
    }
    strategiesSucceeded = true;

    // -------------------- 3. Save to destinations --------------------
    const dests = [];
    if (settings.local_enabled) {
      dests.push(
        localDestination.save(finalArchivePath, archiveName, SCHEDULE_KEYS[scheduleKey] || scheduleKey, {
          localPath: settings.local_path,
        }),
      );
    }
    if (settings.nas_enabled) {
      dests.push(
        nasDestination.save(finalArchivePath, archiveName, SCHEDULE_KEYS[scheduleKey] || scheduleKey, {
          nasIp: settings.nas_ip,
          nasPath: settings.nas_path,
        }),
      );
    }
    if (settings.usb_enabled) {
      dests.push(usbDestination.save(finalArchivePath, archiveName, SCHEDULE_KEYS[scheduleKey] || scheduleKey));
    }
    const settled = await Promise.all(dests);
    destinationResults.push(...settled);

    // -------------------- 4. Determine status --------------------
    const anySucceeded = destinationResults.some((d) => d.success);
    const anyFailed = destinationResults.some((d) => !d.success);
    const status = anySucceeded
      ? (anyFailed || errorMessage ? 'partial' : 'completed')
      : 'failed';
    const sizeStat = await fs.promises.stat(finalArchivePath).catch(() => null);
    const localResult = destinationResults.find((d) => d.type === 'local' && d.success);

    const durationSeconds = Math.round((Date.now() - startedAt) / 1000);
    await query(
      `UPDATE backup_jobs
          SET status = $1,
              completed_at = NOW(),
              duration_seconds = $2,
              size_bytes = $3,
              destinations = $4::jsonb,
              local_file_path = $5,
              error_message = $6
        WHERE id = $7`,
      [
        status,
        durationSeconds,
        sizeStat?.size || 0,
        JSON.stringify(destinationResults),
        localResult?.path || null,
        errorMessage,
        job.id,
      ],
    );

    await logActivity({
      entityType: 'backup',
      entityId: job.id,
      action:
        triggeredBy === 'scheduled'
          ? 'backup.scheduled_started'
          : triggeredBy === 'pre_migration'
            ? 'backup.pre_migration_started'
            : 'backup.manual_started',
      performedBy: userId,
      newValue: { jobNumber, type, scheduleKey },
    });
    await logActivity({
      entityType: 'backup',
      entityId: job.id,
      action: status === 'failed' ? 'backup.failed' : 'backup.completed',
      performedBy: userId,
      newValue: { status, sizeBytes: sizeStat?.size || 0, durationSeconds },
    });

    // -------------------- 5. Notifications --------------------
    if (status === 'failed' || destinationResults.some((d) => !d.success)) {
      await notifyFailure({ settings, job, jobNumber, type, destinationResults });
      emit('backup_failed', {
        jobId: job.id,
        jobNumber,
        type,
        error: errorMessage || destinationResults.find((d) => !d.success)?.error,
        destinations: destinationResults,
      });
    } else if (status === 'completed' && settings.notify_on_success) {
      await notifySuccess({ settings, job, jobNumber, type, sizeBytes: sizeStat?.size || 0 });
    }
    emit('backup_completed', {
      jobId: job.id,
      jobNumber,
      type,
      status,
      sizeBytes: sizeStat?.size || 0,
      destinations: destinationResults,
    });

    // -------------------- 6. Retention cleanup --------------------
    try {
      const retention = require('./retention/retentionManager');
      await retention.cleanupAll(settings).catch(() => {});
    } catch (_e) {
      /* best-effort */
    }

    return { jobId: job.id, jobNumber, status };
  } catch (err) {
    const durationSeconds = Math.round((Date.now() - startedAt) / 1000);
    await query(
      `UPDATE backup_jobs
          SET status = 'failed',
              completed_at = NOW(),
              duration_seconds = $1,
              error_message = $2,
              destinations = $3::jsonb
        WHERE id = $4`,
      [
        durationSeconds,
        err.message,
        JSON.stringify(destinationResults),
        job.id,
      ],
    );
    await logActivity({
      entityType: 'backup',
      entityId: job.id,
      action: 'backup.failed',
      performedBy: userId,
      newValue: { error: err.message, after: strategiesSucceeded ? 'archive_or_destinations' : 'strategies' },
    });
    await notifyFailure({ settings, job, jobNumber, type, destinationResults, message: err.message });
    emit('backup_failed', {
      jobId: job.id,
      jobNumber,
      type,
      error: err.message,
      destinations: destinationResults,
    });
    // Admins were already notified above — the scheduler must not repeat it.
    err.notified = true;
    throw err;
  } finally {
    await safeRm(tempDir);
  }
}

async function notifyFailure({ settings, job, jobNumber, type, destinationResults, message = null }) {
  const failures = destinationResults.filter((d) => !d.success);
  const baseMessage = failures.length
    ? `Failed destinations: ${failures.map((f) => `${f.type} (${f.error || 'error'})`).join(', ')}`
    : (message || 'Backup failed.');
  try {
    if (settings.notify_on_failure) {
      const userIds = Array.isArray(settings.notify_user_ids) && settings.notify_user_ids.length
        ? settings.notify_user_ids
        : null;
      await notificationService.createNotification({
        type: 'system.backup_failed',
        category: 'system',
        severity: 'critical',
        title: `Backup ${jobNumber} failed`,
        message: baseMessage,
        referenceType: 'backup_job',
        referenceId: job.id,
        actionUrl: '/settings/backup',
        targetRoles: userIds ? null : ['Admin'],
        targetUserIds: userIds,
      });
    }
  } catch (_e) { /* best-effort */ }
}

async function notifySuccess({ settings, job, jobNumber, type, sizeBytes }) {
  try {
    const userIds = Array.isArray(settings.notify_user_ids) && settings.notify_user_ids.length
      ? settings.notify_user_ids
      : null;
    await notificationService.createNotification({
      type: 'system.backup_success',
      category: 'system',
      severity: 'info',
      title: `Backup ${jobNumber} completed`,
      message: `${type === 'full' ? 'Full' : 'Database-only'} backup — ${formatBytes(sizeBytes)}.`,
      referenceType: 'backup_job',
      referenceId: job.id,
      actionUrl: '/settings/backup',
      targetRoles: userIds ? null : ['Admin'],
      targetUserIds: userIds,
    });
  } catch (_e) { /* best-effort */ }
}

function formatBytes(n) {
  const x = Number(n) || 0;
  if (x < 1024) return `${x} B`;
  if (x < 1024 * 1024) return `${(x / 1024).toFixed(1)} KB`;
  if (x < 1024 * 1024 * 1024) return `${(x / 1024 / 1024).toFixed(1)} MB`;
  return `${(x / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// =======================================================================
// Restore — admin-only, takes the whole API into maintenance mode.
// =======================================================================
async function restoreFromBackup({ jobId, userId, confirmDelaySeconds = 120 }) {
  const { rows } = await query(
    `SELECT * FROM backup_jobs WHERE id = $1`,
    [jobId],
  );
  if (!rows.length) {
    const err = new Error('Backup job not found.');
    err.code = 'BIZ_BACKUP_FILE_MISSING';
    throw err;
  }
  const job = rows[0];
  if (job.status !== 'completed' && job.status !== 'partial') {
    const err = new Error(`This backup is in '${job.status}' state and cannot be restored.`);
    err.code = 'BIZ_BACKUP_RESTORE_BLOCKED';
    throw err;
  }
  const filePath = job.local_file_path;
  if (!filePath || !fs.existsSync(filePath)) {
    const err = new Error(
      'Backup file is not available on the local disk. Copy it back before restoring.',
    );
    err.code = 'BIZ_BACKUP_FILE_MISSING';
    throw err;
  }

  // Decrypt + extract (guarded) + checksum check up front, so a wrong
  // MAHALI_BACKUP_SECRET or a corrupted file fails before users are warned
  // and the API goes into maintenance mode.
  const restoreDir = path.join(os.tmpdir(), 'mahali-restore', jobId);
  try {
    await prepareArchive(filePath, restoreDir);
  } catch (err) {
    await safeRm(restoreDir);
    await logActivity({
      entityType: 'backup',
      entityId: jobId,
      action: 'backup.restore_failed',
      performedBy: userId,
      notes: err.message,
    });
    emit('restore_progress', { step: 'error', percent: 0, message: err.message });
    throw err;
  }
  return restoreExtracted({
    restoreDir,
    entityId: jobId,
    label: job.job_number,
    userId,
    confirmDelaySeconds,
  });
}

// Decrypt (if needed) and extract an archive into restoreDir with the
// untrusted-archive guards, then check the manifest's checksums.
// -> { files, manifest (or null for archives made before manifests) }
async function prepareArchive(filePath, restoreDir, { secret } = {}) {
  await safeRm(restoreDir);
  await fs.promises.mkdir(restoreDir, { recursive: true });
  let archivePath = filePath;
  if (await encryption.isEncryptedFile(filePath)) {
    archivePath = path.join(restoreDir, '..', `${path.basename(restoreDir)}.tar.gz`);
    try {
      await encryption.decryptFile(filePath, archivePath, secret || encryption.backupSecret());
    } catch (err) {
      await safeRm(archivePath);
      throw err;
    }
  }
  try {
    const files = await archiveSafety.extractTarSafely(archivePath, restoreDir);
    let found = null;
    if (files.includes(manifest.NAME)) {
      try {
        found = JSON.parse(await fs.promises.readFile(path.join(restoreDir, manifest.NAME), 'utf8'));
      } catch (_e) {
        const err = new Error('The backup manifest is damaged.');
        err.code = 'BIZ_BACKUP_FILE_INVALID';
        throw err;
      }
      const check = await manifest.verify(found, restoreDir, { secret: secret || process.env.MAHALI_BACKUP_SECRET });
      if (!check.ok) {
        const err = new Error(`This backup file is corrupted: ${check.problems.join('; ')}.`);
        err.code = 'BIZ_BACKUP_FILE_INVALID';
        throw err;
      }
      // Signed with a different backup key. That is tampering only if it
      // should have been ours: our own shop, or the key the operator typed.
      // A backup from another installation (moving from Docker or an old
      // PC) is signed with that installation's key: "cannot check here".
      if (check.hmac === 'invalid' && !secret) {
        const ours = await manifest.currentIdentity();
        if (!found.shopId || found.shopId !== ours.shopId) check.hmac = 'unchecked';
      }
      if (check.hmac === 'invalid') {
        const err = new Error('This backup was changed after it was made (its signature does not match). It will not be restored.');
        err.code = 'BIZ_BACKUP_FILE_INVALID';
        throw err;
      }
      found.verification = check;
    }
    if (!files.some((f) => f.endsWith('-db.dump'))) {
      const err = new Error('No database dump inside backup archive.');
      err.code = 'BIZ_BACKUP_FILE_INVALID';
      throw err;
    }
    return { files, manifest: found };
  } finally {
    if (archivePath !== filePath) await safeRm(archivePath);
  }
}

// The restore itself, from an already prepared (extracted + checked) dir:
// warn users, maintenance mode, atomic pg_restore, swap uploads, announce.
async function restoreExtracted({ restoreDir, entityId, label, userId, confirmDelaySeconds = 120, source = 'job' }) {
  // -------------------- Step 1: warn users --------------------
  emit('restore_imminent', { startsIn: confirmDelaySeconds, jobId: entityId });
  await logActivity({
    entityType: 'backup',
    entityId,
    action: 'backup.restore_started',
    performedBy: userId,
    newValue: { jobNumber: label, source },
  });
  await sleep(confirmDelaySeconds * 1000);

  // Held for the whole restore, so a scheduled backup can't run alongside it.
  const outcome = await withBackupLock(async () => {
  // -------------------- Step 2: maintenance mode --------------------
  maintenanceMode.enable('System restore in progress — please wait.');
  emit('restore_progress', { step: 'extract', percent: 10, message: 'Preparing the backup…' });

  try {
    const files = await fs.promises.readdir(restoreDir);
    const dumpFile = files.find((f) => f.endsWith('-db.dump'));
    if (!dumpFile) throw new Error('No database dump inside backup archive.');

    // -------------------- Step 3: restore DB --------------------
    emit('restore_progress', { step: 'database', percent: 40, message: 'Restoring database…' });
    const settings = await loadSettings();
    const dbResult = await dbBackup.restoreDatabase(
      path.join(restoreDir, dumpFile),
      { pgRestorePath: settings.pg_restore_path },
    );
    if (!dbResult.success) {
      throw new Error(`Database restore failed: ${dbResult.error || 'unknown'}`);
    }

    // -------------------- Step 4: uploads (if present) --------------------
    // Replaces the uploads folder (stale files used to linger after a merge).
    let uploadsError = null;
    const uploadsFile = files.find((f) => f.endsWith('-uploads.zip'));
    if (uploadsFile) {
      emit('restore_progress', { step: 'uploads', percent: 75, message: 'Restoring uploads…' });
      try {
        await archiveSafety.replaceDirFromZip(path.join(restoreDir, uploadsFile), uploadsBackup.uploadsDir());
      } catch (err) {
        console.warn('[restore] uploads restore failed', err.message);
        uploadsError = err.message;
      }
    }

    // -------------------- Step 5: announce success --------------------
    emit('restore_progress', { step: 'finalize', percent: 95, message: 'Finalizing…' });
    await logActivity({
      entityType: 'backup',
      entityId,
      action: 'backup.restore_completed',
      performedBy: userId,
      newValue: { jobNumber: label, uploadsError, source },
    });
    // "Complete" used to be reported even when the uploaded files failed.
    const restartMessage = uploadsError
      ? `Database restored, but uploaded files could not be restored (${uploadsError}). Restart the server before using the POS again.`
      : 'Restore complete. Restart the server before using the POS again.';
    maintenanceMode.enable(restartMessage);
    emit('restore_completed', { jobId: entityId, requiresRestart: true, message: restartMessage });
    emit('restore_progress', {
      step: 'done',
      percent: 100,
      message: restartMessage,
      requiresRestart: true,
    });
    return { ok: !uploadsError, requiresRestart: true, uploadsError };
  } catch (err) {
    maintenanceMode.disable();
    await logActivity({
      entityType: 'backup',
      entityId,
      action: 'backup.restore_failed',
      performedBy: userId,
      notes: err.message,
    });
    emit('restore_progress', { step: 'error', percent: 0, message: err.message });
    throw err;
  } finally {
    await safeRm(restoreDir);
  }
  });
  if (!outcome.locked) {
    await safeRm(restoreDir);
    const message = 'A backup is running. Try the restore again when it has finished.';
    emit('restore_progress', { step: 'error', percent: 0, message });
    throw new Error(message);
  }
  return outcome.result;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function diskUsage() {
  // statfs is available on Node 18+. Fall back to a generous 'unknown' value
  // when not supported so the dashboard still renders.
  const target = path.resolve(process.cwd());
  try {
    if (typeof fs.statfs === 'function') {
      const st = await fs.promises.statfs(target);
      const totalBytes = Number(st.blocks) * Number(st.bsize);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      const usedBytes = totalBytes - freeBytes;
      return {
        path: target,
        totalBytes,
        freeBytes,
        usedBytes,
        usedPercent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
      };
    }
  } catch (_e) {
    /* fall through */
  }
  return { path: target, totalBytes: null, freeBytes: null, usedBytes: null, usedPercent: null };
}

async function destinationsHealth() {
  const settings = await loadSettings();
  const local = {
    enabled: settings.local_enabled,
    type: 'local',
    path: localDestination.resolveBaseDir(settings.local_path),
  };
  try {
    if (settings.local_enabled) {
      await fs.promises.mkdir(local.path, { recursive: true });
      local.ok = true;
    }
  } catch (err) {
    local.ok = false;
    local.error = err.message;
  }
  const nas = settings.nas_enabled
    ? { enabled: true, type: 'nas', ...(await nasDestination.testConnection({ nasIp: settings.nas_ip, nasPath: settings.nas_path })) }
    : { enabled: false, type: 'nas' };
  const usbDrives = settings.usb_enabled ? await usbDestination.detectUSB() : [];
  const usb = {
    enabled: settings.usb_enabled,
    type: 'usb',
    detected: usbDrives.length,
    drives: usbDrives,
    ok: settings.usb_enabled ? usbDrives.length > 0 : null,
  };
  return { local, nas, usb };
}

async function checkDiskSpace() {
  const usage = await diskUsage();
  if (usage.usedPercent == null) return usage;
  if (usage.usedPercent >= 95 || (usage.freeBytes != null && usage.freeBytes < 5 * 1024 * 1024 * 1024)) {
    emit('disk_space_warning', {
      usedPercent: usage.usedPercent,
      freeBytes: usage.freeBytes,
      severity: 'critical',
    });
    try {
      await notificationService.notifyRoles(['Admin'], {
        type: 'system.disk_low',
        category: 'system',
        severity: 'critical',
        title: `Disk almost full (${usage.usedPercent}%)`,
        message: `Only ${formatBytes(usage.freeBytes)} free on ${usage.path}. Consider running retention cleanup or expanding storage.`,
        dedupeKey: `system.disk_low.critical`,
        actionUrl: '/settings/backup',
      });
    } catch (_e) { /* best-effort */ }
  } else if (usage.usedPercent >= 85) {
    emit('disk_space_warning', {
      usedPercent: usage.usedPercent,
      freeBytes: usage.freeBytes,
      severity: 'warning',
    });
    try {
      await notificationService.notifyRoles(['Admin'], {
        type: 'system.disk_low',
        category: 'system',
        severity: 'warning',
        title: `Disk usage at ${usage.usedPercent}%`,
        message: `${formatBytes(usage.freeBytes)} free. Plan a cleanup soon.`,
        dedupeKey: `system.disk_low.warning`,
        actionUrl: '/settings/backup',
      });
    } catch (_e) { /* best-effort */ }
  }
  return usage;
}

module.exports = {
  setIoInstance,
  loadSettings,
  runBackup,
  isBackupRunning,
  recoverInterruptedJobs,
  anyRunning,
  notifyFailure,
  restoreFromBackup,
  prepareArchive,
  restoreExtracted,
  diskUsage,
  destinationsHealth,
  checkDiskSpace,
  formatBytes,
  SCHEDULE_KEYS,
  maintenanceMode,
};
