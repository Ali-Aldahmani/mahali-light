const { z } = require('zod');
const { ok, created, parsePagination } = require('../utils/response');
const { AppError, ERROR_CODES } = require('../../shared/errorCodes');
const errorLogService = require('../services/errorLogService');
const { getRecentEscalations } = require('../services/escalationService');
const { logActivity } = require('../utils/activityLog');

// The Error logs page shows 5, 25 or 50 rows a page. Exports and the summary
// cards have their own queries, so the list never has to load every row.
const LIST_DEFAULT_LIMIT = 5;
const LIST_MAX_LIMIT = 50;

async function list(req, res, next) {
  try {
    const { page, limit, offset } = parsePagination(req, {
      defaultLimit: LIST_DEFAULT_LIMIT,
      maxLimit: LIST_MAX_LIMIT,
    });
    const result = await errorLogService.listErrors({
      page,
      limit,
      offset,
      code: req.query.code || null,
      severity: req.query.severity || null,
      resolved: req.query.resolved,
      search: req.query.search || null,
      from: req.query.from || null,
      to: req.query.to || null,
    });
    ok(res, result.rows, {
      pagination: {
        page,
        limit,
        total: result.total,
        pages: Math.ceil(result.total / limit),
      },
      summary: await errorLogService.getSummary(),
      escalations: await getRecentEscalations(),
    });
  } catch (err) {
    next(err);
  }
}

async function getOne(req, res, next) {
  try {
    const row = await errorLogService.getErrorById(req.params.id);
    if (!row) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, undefined, { status: 404 });
    }
    ok(res, row);
  } catch (err) {
    next(err);
  }
}

const resolveSchema = z.object({
  resolution_note: z.string().max(2000).optional(),
});

async function resolve(req, res, next) {
  try {
    const body = resolveSchema.parse(req.body || {});
    const row = await errorLogService.resolveError(req.params.id, {
      resolvedBy: req.user.id,
      resolutionNote: body.resolution_note,
    });
    if (!row) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, undefined, { status: 404 });
    }
    await logActivity({
      entityType: 'error_log',
      entityId: row.id,
      action: 'error.resolved',
      performedBy: req.user.id,
      newValue: { code: row.code },
    });
    ok(res, row);
  } catch (err) {
    next(err);
  }
}

async function cleanup(req, res, next) {
  try {
    // At least a day: ?days=-1 used to delete every resolved row.
    const days = Math.max(1, Number(req.query.days) || 90);
    const result = await errorLogService.cleanupResolvedOlderThan(days);
    ok(res, result);
  } catch (err) {
    next(err);
  }
}

// ---------------------------------------------------------------------
// Client-side errors (plan §10.3): React error boundaries on tills and the
// desktop shell report here, so browser crashes are saved too.
// ---------------------------------------------------------------------
const clientErrorSchema = z.object({
  message: z.string().min(1).max(2000),
  stack: z.string().max(8000).optional().nullable(),
  componentStack: z.string().max(4000).optional().nullable(),
  url: z.string().max(500).optional().nullable(),
  source: z.enum(['web', 'desktop', 'hardware-agent']).optional(),
  digest: z.string().max(100).optional().nullable(),
  appVersion: z.string().max(40).optional().nullable(),
});

async function ingestClient(req, res, next) {
  try {
    const body = clientErrorSchema.parse(req.body || {});
    const stack = [body.stack, body.componentStack ? `Component stack:${body.componentStack}` : null].filter(Boolean).join('\n\n') || null;
    const saved = await errorLogService.logError({
      code: ERROR_CODES.CLIENT_RUNTIME_ERROR,
      message: body.message,
      details: { url: body.url || null, digest: body.digest || null, appVersion: body.appVersion || null, userAgent: String(req.headers['user-agent'] || '').slice(0, 300) },
      severity: 'error',
      source: body.source || 'web',
      userId: req.user?.id || null,
      pcIdentifier: req.headers['x-pc-identifier'] || null,
      endpoint: body.url || null,
      method: 'CLIENT',
      stackTrace: stack,
      requestId: req.id || null,
    });
    created(res, { saved: Boolean(saved), id: saved?.id || null });
  } catch (err) {
    next(err);
  }
}

// ---------------------------------------------------------------------
// Diagnostics bundle (plan §10.4) — Admin only: holds stack traces and logs.
// ---------------------------------------------------------------------
const diagnosticsService = require('../services/diagnosticsService');
const { isAdminActor } = require('../../shared/authzPolicy');

async function exportDiagnostics(req, res, next) {
  try {
    if (!isAdminActor(req.user)) {
      throw new AppError(ERROR_CODES.AUTH_NO_PERMISSION, 'Only an Admin can export diagnostics.', { status: 403 });
    }
    const { files, filename } = await diagnosticsService.build({
      from: req.query.from || null,
      to: req.query.to || null,
      pcIdentifier: req.headers['x-pc-identifier'] || null,
    });
    await logActivity({
      entityType: 'error_log',
      entityId: null,
      action: 'errors.diagnostics_exported',
      performedBy: req.user.id,
      newValue: { files: files.map((f) => f.name), from: req.query.from || null, to: req.query.to || null },
    });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    await diagnosticsService.streamZip(files, res);
  } catch (err) {
    next(err);
  }
}

module.exports = {
  ingestClient,
  exportDiagnostics, list, getOne, resolve, cleanup };
