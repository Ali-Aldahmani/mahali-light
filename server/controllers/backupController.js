const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { z } = require('zod');
const { ok, parsePagination } = require('../utils/response');
const { AppError, ERROR_CODES } = require('../../shared/errorCodes');
const { isAdminActor } = require('../../shared/authzPolicy');

let restoreInProgress = false;
const { query } = require('../db/postgres');
const { logActivity } = require('../utils/activityLog');

const backupService = require('../backup/backupService');
const nasDestination = require('../backup/destinations/nasDestination');
const usbDestination = require('../backup/destinations/usbDestination');
const retention = require('../backup/retention/retentionManager');
const folderBrowser = require('../backup/folderBrowser');

function zodFail(err) {
  return new AppError(
    ERROR_CODES.VALIDATION_FAILED,
    err.errors?.[0]?.message || 'Invalid request.',
    { status: 400, details: err.errors },
  );
}

function shapeJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    job_number: row.job_number,
    type: row.type,
    status: row.status,
    triggered_by: row.triggered_by,
    triggered_by_user: row.triggered_by_user,
    triggered_by_username: row.triggered_by_username || null,
    started_at: row.started_at,
    completed_at: row.completed_at,
    duration_seconds: row.duration_seconds,
    size_bytes: Number(row.size_bytes || 0),
    destinations: row.destinations || [],
    db_included: row.db_included,
    uploads_included: row.uploads_included,
    config_included: row.config_included,
    local_file_path: row.local_file_path,
    local_file_available:
      Boolean(row.local_file_path) && !row.deleted_at && fs.existsSync(row.local_file_path),
    error_message: row.error_message,
    deleted_at: row.deleted_at,
    notes: row.notes,
    created_at: row.created_at,
  };
}

// =======================================================================
// Jobs
// =======================================================================
async function listJobs(req, res, next) {
  try {
    const { page, limit, offset } = parsePagination(req, { defaultLimit: 30, maxLimit: 100 });
    const type = req.query.type || null;
    const status = req.query.status || null;
    const where = [];
    const params = [];
    if (type) {
      params.push(type);
      where.push(`j.type = $${params.length}`);
    }
    if (status) {
      params.push(status);
      where.push(`j.status = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const { rows } = await query(
      `SELECT j.*, u.username AS triggered_by_username
         FROM backup_jobs j
         LEFT JOIN users u ON u.id = j.triggered_by_user
         ${whereSql}
        ORDER BY j.started_at DESC
        LIMIT ${limit} OFFSET ${offset}`,
      params,
    );
    const total = await query(
      `SELECT COUNT(*)::int AS count FROM backup_jobs j ${whereSql}`,
      params,
    );
    ok(res, rows.map(shapeJob), {
      pagination: { page, limit, total: total.rows[0].count },
    });
  } catch (err) {
    next(err);
  }
}

async function getJob(req, res, next) {
  try {
    const { rows } = await query(
      `SELECT j.*, u.username AS triggered_by_username
         FROM backup_jobs j
         LEFT JOIN users u ON u.id = j.triggered_by_user
        WHERE j.id = $1`,
      [req.params.id],
    );
    if (!rows.length) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, undefined, { status: 404 });
    }
    ok(res, shapeJob(rows[0]));
  } catch (err) {
    next(err);
  }
}

// =======================================================================
// Run manual backup
// =======================================================================
const runSchema = z.object({
  type: z.enum(['full', 'db_only']).default('db_only'),
});

async function runManual(req, res, next) {
  try {
    const body = runSchema.parse(req.body || {});
    // The run itself is fire-and-forget, so an in-progress refusal would
    // never reach the client — answer 409 up front instead of "queued".
    if (await backupService.isBackupRunning()) {
      const running = await backupService.anyRunning();
      throw new AppError(
        ERROR_CODES.BIZ_BACKUP_IN_PROGRESS,
        `Backup already in progress${running ? ` (${running.job_number})` : ''}.`,
        { status: 409 },
      );
    }
    const settings = await backupService.loadSettings();
    if (settings.encryption_enabled && !process.env.MAHALI_BACKUP_SECRET) {
      throw new AppError(
        ERROR_CODES.VALIDATION_FAILED,
        'Backup encryption is enabled but MAHALI_BACKUP_SECRET is not set on the server.',
        { status: 409 },
      );
    }
    const scheduleKey = body.type === 'full' ? 'manual:full' : 'manual:db_only';
    // Kick off in background — return immediately so HTTP doesn't time out.
    backupService
      .runBackup({
        type: body.type,
        triggeredBy: 'manual',
        scheduleKey,
        userId: req.user.id,
      })
      .catch((err) => {
        if (err?.code !== 'BIZ_BACKUP_IN_PROGRESS') {
          console.warn('[backupController] manual backup failed', err.message);
        }
      });
    ok(res, { queued: true });
  } catch (err) {
    if (err.code === 'BIZ_BACKUP_IN_PROGRESS') {
      return next(
        new AppError(
          ERROR_CODES.BIZ_BACKUP_IN_PROGRESS,
          err.message,
          { status: 409 },
        ),
      );
    }
    next(err.errors ? zodFail(err) : err);
  }
}

// =======================================================================
// Restore — confirmation token must equal 'RESTORE'
// =======================================================================
const restoreSchema = z.object({
  confirm: z.literal('RESTORE'),
  confirmDelaySeconds: z.number().int().min(0).max(600).optional(),
});

async function restore(req, res, next) {
  try {
    restoreSchema.parse(req.body || {});
    if (!isAdminActor(req.user)) {
      throw new AppError(
        ERROR_CODES.AUTH_NO_PERMISSION,
        'Only an Admin can restore a backup.',
        { status: 403 },
      );
    }
    // Validate file exists before kicking off so we return 4xx (not 500)
    // when the operator picks an unavailable archive.
    const { rows } = await query(
      `SELECT * FROM backup_jobs WHERE id = $1`,
      [req.params.jobId],
    );
    if (!rows.length) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, 'Backup job not found.', {
        status: 404,
      });
    }
    if (!rows[0].local_file_path || !fs.existsSync(rows[0].local_file_path)) {
      throw new AppError(
        ERROR_CODES.BIZ_BACKUP_FILE_MISSING,
        'Backup file is not available on the local disk.',
        { status: 409 },
      );
    }

    // Two restores at once would delete each other's files, and one failing
    // would reopen the API while the other is still writing.
    // Refuse a job that can't be restored now, while the operator is watching.
    // This check used to run only after the reply said {queued: true}.
    if (rows[0].status !== 'completed' && rows[0].status !== 'partial') {
      throw new AppError(ERROR_CODES.BIZ_INVALID_STATE, `This backup is ${rows[0].status} and can't be restored.`, { status: 409 });
    }
    if (restoreInProgress) {
      throw new AppError(ERROR_CODES.BIZ_INVALID_STATE, 'A restore is already running.', { status: 409 });
    }
    restoreInProgress = true;
    backupService
      .restoreFromBackup({
        jobId: req.params.jobId,
        userId: req.user.id,
        confirmDelaySeconds: Number(req.body?.confirmDelaySeconds ?? 120),
      })
      .catch((err) => {
        console.warn('[backupController] restore failed', err.message);
      })
      .finally(() => {
        restoreInProgress = false;
      });
    ok(res, { queued: true });
  } catch (err) {
    next(err.errors ? zodFail(err) : err);
  }
}

// =======================================================================
// Settings
// =======================================================================
const settingsSchema = z.object({
  schedule_6h_enabled: z.boolean().optional(),
  schedule_nightly_enabled: z.boolean().optional(),
  schedule_weekly_enabled: z.boolean().optional(),
  schedule_monthly_enabled: z.boolean().optional(),
  local_enabled: z.boolean().optional(),
  local_path: z.string().max(500).optional(),
  nas_enabled: z.boolean().optional(),
  nas_ip: z.string().max(50).nullable().optional(),
  nas_path: z.string().max(500).nullable().optional(),
  nas_username: z.string().max(100).nullable().optional(),
  nas_password: z.string().max(500).nullable().optional(),
  usb_enabled: z.boolean().optional(),
  usb_auto_detect: z.boolean().optional(),
  retention_6h_days: z.number().int().min(1).max(365).optional(),
  retention_nightly_days: z.number().int().min(1).max(365).optional(),
  retention_weekly_weeks: z.number().int().min(1).max(520).optional(),
  retention_monthly_months: z.number().int().min(1).max(600).optional(),
  notify_on_success: z.boolean().optional(),
  notify_on_failure: z.boolean().optional(),
  notify_user_ids: z.array(z.string().uuid()).optional(),
  compression_enabled: z.boolean().optional(),
  compression_level: z.number().int().min(1).max(9).optional(),
  encryption_enabled: z.boolean().optional(),
  pg_dump_path: z.string().max(500).nullable().optional(),
  pg_restore_path: z.string().max(500).nullable().optional(),
});

function getBackupKey() {
  const raw = process.env.MAHALI_BACKUP_SECRET;
  if (!raw) {
    throw new AppError(
      ERROR_CODES.CONFIGURATION_ERROR || 'CONFIGURATION_ERROR',
      'MAHALI_BACKUP_SECRET is not set — cannot encrypt NAS credentials.',
      { status: 500 },
    );
  }
  // Derive a 32-byte AES-256 key from the secret via scrypt rather than
  // truncating/zero-padding the raw string, so short secrets aren't weakened.
  return crypto.scryptSync(raw, 'mahali-light-backup-key-v1', 32);
}

function encryptCredentials(value) {
  if (!value) return null;
  const key = getBackupKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: enc.toString('base64'),
  });
}

async function getSettings(req, res, next) {
  try {
    const s = await backupService.loadSettings();
    const sanitized = { ...s };
    if (sanitized.nas_password_encrypted) {
      sanitized.nas_password_set = true;
      delete sanitized.nas_password_encrypted;
    } else {
      sanitized.nas_password_set = false;
    }
    ok(res, sanitized);
  } catch (err) {
    next(err);
  }
}

async function updateSettings(req, res, next) {
  try {
    const body = settingsSchema.parse(req.body || {});
    // These choose the program the server runs and where every full database
    // dump lands, which is more than configuring a schedule.
    // The settings page sends every field, so compare with what is stored.
    const current = await backupService.loadSettings();
    const pathChange = ['pg_dump_path', 'pg_restore_path', 'local_path', 'nas_path', 'nas_ip']
      .some((key) => body[key] !== undefined && (body[key] || null) !== (current?.[key] || null));
    if (pathChange && !isAdminActor(req.user)) {
      throw new AppError(ERROR_CODES.AUTH_NO_PERMISSION, 'Only an Admin can change backup locations.', { status: 403 });
    }
    if (body.encryption_enabled === true && !process.env.MAHALI_BACKUP_SECRET) {
      // Refuse rather than save a setting every backup would then fail on.
      throw new AppError(
        ERROR_CODES.VALIDATION_FAILED,
        'Set MAHALI_BACKUP_SECRET on the server before enabling backup encryption.',
        { status: 400, field: 'encryption_enabled' },
      );
    }
    const fields = [];
    const params = [];
    const colMap = {
      schedule_6h_enabled: 'schedule_6h_enabled',
      schedule_nightly_enabled: 'schedule_nightly_enabled',
      schedule_weekly_enabled: 'schedule_weekly_enabled',
      schedule_monthly_enabled: 'schedule_monthly_enabled',
      local_enabled: 'local_enabled',
      local_path: 'local_path',
      nas_enabled: 'nas_enabled',
      nas_ip: 'nas_ip',
      nas_path: 'nas_path',
      nas_username: 'nas_username',
      usb_enabled: 'usb_enabled',
      usb_auto_detect: 'usb_auto_detect',
      retention_6h_days: 'retention_6h_days',
      retention_nightly_days: 'retention_nightly_days',
      retention_weekly_weeks: 'retention_weekly_weeks',
      retention_monthly_months: 'retention_monthly_months',
      notify_on_success: 'notify_on_success',
      notify_on_failure: 'notify_on_failure',
      compression_enabled: 'compression_enabled',
      compression_level: 'compression_level',
      encryption_enabled: 'encryption_enabled',
      pg_dump_path: 'pg_dump_path',
      pg_restore_path: 'pg_restore_path',
    };
    for (const [k, col] of Object.entries(colMap)) {
      if (body[k] !== undefined) {
        params.push(body[k]);
        fields.push(`${col} = $${params.length}`);
      }
    }
    if (body.notify_user_ids !== undefined) {
      params.push(JSON.stringify(body.notify_user_ids));
      fields.push(`notify_user_ids = $${params.length}::jsonb`);
    }
    if (body.nas_password !== undefined) {
      params.push(body.nas_password ? encryptCredentials(body.nas_password) : null);
      fields.push(`nas_password_encrypted = $${params.length}`);
    }
    if (!fields.length) {
      const s = await backupService.loadSettings();
      return ok(res, s);
    }
    fields.push(`updated_at = NOW()`);
    const sql = `UPDATE backup_settings SET ${fields.join(', ')}
                  WHERE id = (SELECT id FROM backup_settings ORDER BY updated_at DESC LIMIT 1)
                RETURNING *`;
    const { rows } = await query(sql, params);
    delete rows[0].nas_password_encrypted;
    await logActivity({
      entityType: 'backup',
      action: 'backup.settings_updated',
      performedBy: req.user.id,
      newValue: { ...body, nas_password: body.nas_password ? '***' : undefined },
    });
    ok(res, rows[0]);
  } catch (err) {
    next(err.errors ? zodFail(err) : err);
  }
}

// =======================================================================
// Disk + destinations + USB
// =======================================================================
async function diskUsage(req, res, next) {
  try {
    const usage = await backupService.diskUsage();
    ok(res, usage);
  } catch (err) {
    next(err);
  }
}

async function destinations(req, res, next) {
  try {
    const data = await backupService.destinationsHealth();
    ok(res, data);
  } catch (err) {
    next(err);
  }
}

const nasTestSchema = z.object({
  nas_ip: z.string().min(1),
  nas_path: z.string().min(1),
  nas_username: z.string().optional(),
  nas_password: z.string().optional(),
});

async function testNas(req, res, next) {
  try {
    const body = nasTestSchema.parse(req.body || {});
    const result = await nasDestination.testConnection({
      nasIp: body.nas_ip,
      nasPath: body.nas_path,
    });
    if (!result.ok) {
      return next(
        new AppError(
          ERROR_CODES.BIZ_NAS_CONNECTION_FAILED,
          result.error || 'NAS connection failed.',
          { status: 502 },
        ),
      );
    }
    ok(res, result);
  } catch (err) {
    next(err.errors ? zodFail(err) : err);
  }
}

async function usbDrives(req, res, next) {
  try {
    const drives = await usbDestination.detectUSB();
    ok(res, drives);
  } catch (err) {
    next(err);
  }
}

// =======================================================================
// Folder picker for the Local path (folders on the server machine)
// =======================================================================
// Same rule as saving a new location: only an Admin can look around the
// server's disk or create folders on it.
function requireAdminForPaths(req) {
  if (!isAdminActor(req.user)) {
    throw new AppError(ERROR_CODES.AUTH_NO_PERMISSION, 'Only an Admin can choose backup locations.', { status: 403 });
  }
}

// folderBrowser throws plain Errors carrying a status; give them an error code.
function folderError(err) {
  if (err instanceof AppError || !err.status) return err;
  const code = err.status === 409 ? ERROR_CODES.RESOURCE_CONFLICT : ERROR_CODES.VALIDATION_FAILED;
  return new AppError(code, err.message, { status: err.status });
}

async function browseFolders(req, res, next) {
  try {
    requireAdminForPaths(req);
    const requested = typeof req.query.path === 'string' ? req.query.path.slice(0, 500) : '';
    ok(res, await folderBrowser.browse(requested));
  } catch (err) {
    next(folderError(err));
  }
}

const createFolderSchema = z.object({
  parent: z.string().min(1).max(500),
  name: z.string().min(1).max(255),
});

async function createFolder(req, res, next) {
  try {
    requireAdminForPaths(req);
    const body = createFolderSchema.parse(req.body || {});
    const result = await folderBrowser.createFolder(body.parent, body.name);
    await logActivity({
      entityType: 'backup',
      action: 'backup.folder_created',
      performedBy: req.user.id,
      newValue: { path: result.path },
    });
    ok(res, result);
  } catch (err) {
    next(err.errors ? zodFail(err) : folderError(err));
  }
}

// =======================================================================
// Download (only if local file is still present)
// =======================================================================
async function downloadJob(req, res, next) {
  try {
    const { rows } = await query(
      `SELECT * FROM backup_jobs WHERE id = $1`,
      [req.params.id],
    );
    if (!rows.length) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, undefined, { status: 404 });
    }
    const job = rows[0];
    if (!job.local_file_path || !fs.existsSync(job.local_file_path)) {
      throw new AppError(
        ERROR_CODES.BIZ_BACKUP_FILE_MISSING,
        'Download not available — this backup is stored off-site only.',
        { status: 410 },
      );
    }
    const encrypted = job.local_file_path.endsWith('.enc');
    res.setHeader('Content-Type', encrypted ? 'application/octet-stream' : 'application/gzip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${path.basename(job.local_file_path)}"`,
    );
    fs.createReadStream(job.local_file_path).pipe(res);
  } catch (err) {
    next(err);
  }
}

// =======================================================================
// Maintenance status (front-end uses this to detect restore-in-progress)
// =======================================================================
async function maintenanceStatus(req, res, next) {
  try {
    ok(res, backupService.maintenanceMode.status());
  } catch (err) {
    next(err);
  }
}

// =======================================================================
// Manual retention sweep
// =======================================================================
async function runRetentionCleanup(req, res, next) {
  try {
    const settings = await backupService.loadSettings();
    const result = await retention.cleanupAll(settings);
    ok(res, result);
  } catch (err) {
    next(err);
  }
}

// =======================================================================
// Restore from an uploaded file (plan §9) — upload + preflight, then a
// separate confirmed call. Never restores on the first call.
// =======================================================================
const restoreFromFile = require('../backup/restoreFromFile');
const multer = require('multer');
const { LIMITS } = require('../backup/archiveSafety');

const restoreUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      const dir = path.join(restoreFromFile.workRoot(), 'incoming');
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (_req, _file, cb) => cb(null, `${crypto.randomUUID()}.upload`),
  }),
  limits: { fileSize: LIMITS.tarBytes, files: 1, fields: 4 },
}).single('file');

function requireAdmin(req) {
  if (!isAdminActor(req.user)) {
    throw new AppError(ERROR_CODES.AUTH_NO_PERMISSION, 'Only an Admin can restore a backup.', { status: 403 });
  }
}

function uploadRestoreFile(req, res, next) {
  try {
    requireAdmin(req);
  } catch (err) {
    return next(err);
  }
  return restoreUpload(req, res, async (uploadErr) => {
    try {
      if (uploadErr) {
        throw new AppError(ERROR_CODES.VALIDATION_FAILED,
          uploadErr.code === 'LIMIT_FILE_SIZE' ? 'This file is larger than allowed for a restore.' : `Upload failed: ${uploadErr.message}`,
          { status: 400 });
      }
      if (!req.file) throw new AppError(ERROR_CODES.VALIDATION_FAILED, 'Choose a backup file to upload.', { status: 400 });
      if (restoreInProgress) {
        await fs.promises.rm(req.file.path, { force: true });
        throw new AppError(ERROR_CODES.BIZ_INVALID_STATE, 'A restore is already running.', { status: 409 });
      }
      const verdict = await restoreFromFile.preflight({
        filePath: req.file.path,
        originalName: String(req.file.originalname || 'backup').slice(0, 200),
        userId: req.user.id,
        secret: typeof req.body?.backupKey === 'string' && req.body.backupKey.trim() ? req.body.backupKey.trim() : null,
      });
      await logActivity({
        entityType: 'backup',
        entityId: verdict.uploadId,
        action: 'backup.restore_file_checked',
        performedBy: req.user.id,
        newValue: { status: verdict.status, fileName: verdict.summary.fileName, reasons: verdict.reasons, warnings: verdict.warnings },
      });
      ok(res, verdict);
    } catch (err) {
      if (req.file?.path) fs.promises.rm(req.file.path, { force: true }).catch(() => {});
      next(err);
    }
  });
}

const restoreFileSchema = z.object({
  confirm: z.literal('RESTORE'),
  acceptRisks: z.boolean().optional(),
  confirmDelaySeconds: z.number().int().min(0).max(600).optional(),
});

async function confirmRestoreFile(req, res, next) {
  try {
    requireAdmin(req);
    const body = restoreFileSchema.parse(req.body || {});
    if (restoreInProgress) {
      throw new AppError(ERROR_CODES.BIZ_INVALID_STATE, 'A restore is already running.', { status: 409 });
    }
    let claimed;
    try {
      claimed = restoreFromFile.claim({ uploadId: req.params.uploadId, userId: req.user.id, acceptRisks: body.acceptRisks });
    } catch (err) {
      throw new AppError(ERROR_CODES[err.code] || ERROR_CODES.BIZ_INVALID_STATE, err.message, { status: err.status || 409 });
    }
    restoreInProgress = true;
    restoreFromFile
      .run({ claimed, uploadId: req.params.uploadId, userId: req.user.id, confirmDelaySeconds: body.confirmDelaySeconds ?? 120 })
      .catch((err) => console.warn('[backupController] restore from file failed', err.message))
      .finally(() => { restoreInProgress = false; });
    ok(res, { queued: true });
  } catch (err) {
    next(err.errors ? zodFail(err) : err);
  }
}

async function cancelRestoreFile(req, res, next) {
  try {
    requireAdmin(req);
    await restoreFromFile.drop(req.params.uploadId);
    ok(res, { cancelled: true });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listJobs,
  getJob,
  runManual,
  restore,
  uploadRestoreFile,
  confirmRestoreFile,
  cancelRestoreFile,
  getSettings,
  updateSettings,
  diskUsage,
  destinations,
  testNas,
  usbDrives,
  browseFolders,
  createFolder,
  downloadJob,
  maintenanceStatus,
  runRetentionCleanup,
};
