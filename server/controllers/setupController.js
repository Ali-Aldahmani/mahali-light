const { z } = require('zod');
const os = require('os');
const { ok, created } = require('../utils/response');
const { AppError, ERROR_CODES } = require('../../shared/errorCodes');
const appSettingsService = require('../services/appSettingsService');
const setupService = require('../services/setupService');
const setupTokenService = require('../services/setupTokenService');
const { logActivity } = require('../utils/activityLog');
const { assertPasswordAllowed } = require('../utils/password');
const { SYSTEM_ADMIN_ROLE_NAME } = require('../../shared/authzPolicy');

async function status(_req, res, next) {
  try {
    const setupComplete = await appSettingsService.isSetupComplete();
    const settings = await appSettingsService.getPublicSettings();
    const hasAdmin = await setupService.hasAdminUser();

    if (setupComplete) {
      return ok(res, {
        setup_completed: true,
        has_admin: hasAdmin,
        server_port: Number(process.env.PORT || 3000),
      });
    }

    const nets = os.networkInterfaces();
    const ips = [];
    for (const iface of Object.values(nets)) {
      for (const addr of iface || []) {
        if (addr.family === 'IPv4' && !addr.internal) ips.push(addr.address);
      }
    }
    // The setup code is never returned here: it lives only in the server
    // log / setup-code.txt (see setupTokenService). Only an expired code is
    // replaced — a live one is never rotated by a status check.
    await setupTokenService.ensureLiveSetupToken();
    ok(res, {
      ...settings,
      setup_completed: false,
      has_admin: hasAdmin,
      local_ips: ips,
      server_port: Number(process.env.PORT || 3000),
      setup_code_required: true,
    });
  } catch (err) {
    next(err);
  }
}

const completeSchema = z.object({
  store: z.object({
    store_name: z.string().min(1),
    store_name_ar: z.string().optional(),
    store_address: z.string().min(1),
    store_phone: z.string().min(1),
    store_email: z.string().email().optional().or(z.literal('')),
    store_trn: z.string().optional(),
  }),
  vat: z.object({
    vat_enabled: z.boolean().default(true),
    vat_rate: z.coerce.number().default(5),
    vat_number: z.string().optional(),
  }),
  network: z.object({
    mode: z.enum(['server', 'client']),
    server_ip: z.string().optional(),
    server_port: z.coerce.number().optional(),
    pc_identifier: z.string().optional(),
  }),
  admin: z
    .object({
      full_name: z.string().min(1),
      username: z.string().min(3),
      password: z.string().min(1).max(200),
    })
    .optional(),
  cash_drawer: z
    .object({
      opening_balance: z.coerce.number().min(0),
    })
    .optional(),
  bank: z
    .object({
      bank_name: z.string().optional(),
      account_name: z.string().optional(),
      account_number: z.string().optional(),
      iban: z.string().optional(),
    })
    .optional(),
});

async function complete(req, res, next) {
  try {
    const body = completeSchema.parse(req.body || {});
    if (await appSettingsService.isSetupComplete()) {
      throw new AppError(
        ERROR_CODES.BIZ_INVALID_STATE,
        'Setup has already been completed.',
        { status: 409 },
      );
    }
    await setupTokenService.assertValidSetupToken(req.headers['x-setup-token']);
    const hasAdmin = await setupService.hasAdminUser();
    if (hasAdmin && body.admin) {
      throw new AppError(
        ERROR_CODES.BIZ_INVALID_STATE,
        'An Admin account already exists. Setup cannot create another privileged user.',
        { status: 409 },
      );
    }
    if (!hasAdmin && !body.admin) {
      throw new AppError(
        ERROR_CODES.VAL_REQUIRED_FIELD,
        'Admin account is required for first-time setup.',
        { status: 400 },
      );
    }
    if (body.admin) {
      assertPasswordAllowed(body.admin.password, {
        roleName: SYSTEM_ADMIN_ROLE_NAME, username: body.admin.username,
      });
    }
    const settings = await setupService.completeSetup({
      store: body.store,
      vat: body.vat,
      network: body.network,
      admin: body.admin,
      cashDrawer: body.cash_drawer,
      bank: body.bank,
    });
    await logActivity({
      entityType: 'app_settings',
      action: 'setup.completed',
      performedBy: null,
      newValue: { store_name: settings.store_name },
    });
    setupTokenService.removeSetupCodeFile();
    created(res, settings);
  } catch (err) {
    if (err.code === 'SETUP_ALREADY_DONE' || err.code === 'SETUP_ADMIN_EXISTS') {
      return next(
        new AppError(ERROR_CODES.BIZ_INVALID_STATE, err.message, { status: 409 }),
      );
    }
    if (err.code === 'SETUP_ADMIN_REQUIRED') {
      return next(
        new AppError(ERROR_CODES.VAL_REQUIRED_FIELD, err.message, { status: 400 }),
      );
    }
    next(err);
  }
}

// Lets the wizard check the code on its first screen instead of failing at
// the very end. Rate-limited (index.js) like /complete.
async function verifyCode(req, res, next) {
  try {
    await setupTokenService.assertValidSetupToken(req.body?.code || req.headers['x-setup-token']);
    ok(res, { valid: true });
  } catch (err) {
    next(err);
  }
}

async function testConnection(req, res, next) {
  try {
    ok(res, { ok: true, message: 'Server is reachable.' });
  } catch (err) {
    next(err);
  }
}

// ---------------------------------------------------------------------
// First-run import (plan Phase 8): restore an existing installation's
// backup instead of setting up a new store — moving from the Docker
// version or to a new PC. Only before setup is finished, and only with the
// setup code (there is no Admin yet). Same validation gate as Settings ->
// Backup -> Restore from a file.
// ---------------------------------------------------------------------
const restoreFromFile = require('../backup/restoreFromFile');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { LIMITS } = require('../backup/archiveSafety');

let importRunning = false;
const importUpload = multer({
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

async function assertImportAllowed(req) {
  if (await appSettingsService.isSetupComplete()) {
    throw new AppError(ERROR_CODES.BIZ_INVALID_STATE, 'Setup has already been completed. Use Settings -> Backup to restore.', { status: 409 });
  }
  await setupTokenService.assertValidSetupToken(req.headers['x-setup-token']);
}

async function importCheck(req, res, next) {
  try {
    await assertImportAllowed(req);
  } catch (err) {
    return next(err);
  }
  return importUpload(req, res, async (uploadErr) => {
    try {
      if (uploadErr) {
        throw new AppError(ERROR_CODES.VALIDATION_FAILED,
          uploadErr.code === 'LIMIT_FILE_SIZE' ? 'This file is larger than allowed for a restore.' : `Upload failed: ${uploadErr.message}`,
          { status: 400 });
      }
      if (!req.file) throw new AppError(ERROR_CODES.VALIDATION_FAILED, 'Choose a backup file to upload.', { status: 400 });
      const verdict = await restoreFromFile.preflight({
        filePath: req.file.path,
        originalName: String(req.file.originalname || 'backup').slice(0, 200),
        userId: null,
        secret: typeof req.body?.backupKey === 'string' && req.body.backupKey.trim() ? req.body.backupKey.trim() : null,
      });
      ok(res, verdict);
    } catch (err) {
      if (req.file?.path) fs.promises.rm(req.file.path, { force: true }).catch(() => {});
      next(err);
    }
  });
}

async function importConfirm(req, res, next) {
  try {
    await assertImportAllowed(req);
    if (req.body?.confirm !== 'RESTORE') {
      throw new AppError(ERROR_CODES.VALIDATION_FAILED, 'Type RESTORE to confirm.', { status: 400 });
    }
    if (importRunning) throw new AppError(ERROR_CODES.BIZ_INVALID_STATE, 'An import is already running.', { status: 409 });
    let claimed;
    try {
      claimed = restoreFromFile.claim({ uploadId: req.params.uploadId, userId: null, acceptRisks: req.body?.acceptRisks === true });
    } catch (err) {
      throw new AppError(ERROR_CODES[err.code] || ERROR_CODES.BIZ_INVALID_STATE, err.message, { status: err.status || 409 });
    }
    importRunning = true;
    restoreFromFile
      .run({ claimed, uploadId: req.params.uploadId, userId: null, confirmDelaySeconds: 0, source: 'setup_import' })
      .then(() => setupTokenService.removeSetupCodeFile())
      .catch((err) => console.warn('[setup] import failed', err.message))
      .finally(() => { importRunning = false; });
    ok(res, { queued: true, restartsItself: process.env.MAHALI_RESTART_AFTER_RESTORE === '1' });
  } catch (err) {
    next(err);
  }
}

async function importCancel(req, res, next) {
  try {
    await assertImportAllowed(req);
    await restoreFromFile.drop(req.params.uploadId);
    ok(res, { cancelled: true });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  importCheck,
  importConfirm,
  importCancel, status, complete, verifyCode, testConnection };
