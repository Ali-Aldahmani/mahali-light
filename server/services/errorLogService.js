const { query } = require('../db/postgres');
const {
  ERROR_CODES,
  AppError,
  defaultSeverityForCode,
  getErrorDef,
} = require('../../shared/errorCodes');
const { checkEscalation } = require('./escalationService');
const fs = require('fs');
const path = require('path');

// Where errors go when the database can't take them (plan §10.3): one JSON
// line each, in the app's log folder. The diagnostics bundle includes it.
function fallbackFile() {
  const dir = process.env.MAHALI_LOG_DIR || path.resolve(__dirname, '..', '..', 'logs');
  return path.join(dir, 'errors-fallback.jsonl');
}
const FALLBACK_MAX_BYTES = 5 * 1024 * 1024;

function writeFallback(entry) {
  try {
    const file = fallbackFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > FALLBACK_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch (_e) { /* no file yet */ }
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
    return true;
  } catch (err) {
    console.error('[errorLogService] could not write the fallback error file', err.message);
    return false;
  }
}

const cut = (v, n) => (v == null ? v : String(v).slice(0, n));

// error_logs.request_id arrives with migration 074; errors can be logged at
// boot before migrations run.
let requestIdColumn = null;
async function hasRequestIdColumn() {
  if (requestIdColumn === true) return true;
  const { rows } = await query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = 'error_logs' AND column_name = 'request_id'`,
  );
  requestIdColumn = rows.length > 0;
  return requestIdColumn;
}

// Append-only error log writer. Called from the global error handler and
// from process-level handlers for uncaught exceptions.
async function logError({
  code,
  message,
  details = null,
  severity = null,
  source = 'api',
  userId = null,
  pcIdentifier = null,
  endpoint = null,
  method = null,
  stackTrace = null,
  requestId = null,
}) {
  const def = getErrorDef(code);
  const sev =
    severity || def?.severity || defaultSeverityForCode(code, def?.status || 500);

  const storeStack =
    sev === 'error' || sev === 'critical' ? stackTrace || null : null;

  try {
    const withRequestId = requestId ? await hasRequestIdColumn() : false;
    const { rows } = await query(
      `INSERT INTO error_logs
         (code, message, details, severity, source, user_id, pc_identifier,
          endpoint, method, stack_trace${withRequestId ? ', request_id' : ''})
       VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10${withRequestId ? ',$11' : ''})
       RETURNING id, code, severity, created_at`,
      [
        // Trimmed to the column sizes: an over-long URL or PC name must not
        // turn into a lost error.
        cut(code, 100),
        message,
        details ? JSON.stringify(details) : null,
        cut(sev, 20),
        cut(source, 30),
        userId,
        cut(pcIdentifier, 50),
        cut(endpoint, 200),
        cut(method, 10),
        storeStack,
        ...(withRequestId ? [String(requestId).slice(0, 64)] : []),
      ],
    );

    // Auto-escalation runs after every insert (deduped in-memory).
    if (rows[0]) {
      checkEscalation({
        errorCode: code,
        message,
        severity: sev,
        logId: rows[0].id,
      }).catch(() => {});
    }

    return rows[0];
  } catch (err) {
    // The worst moments (database down) used to leave no record at all.
    console.warn('[errorLogService] failed to persist error log', err.message);
    writeFallback({
      at: new Date().toISOString(),
      code, message, severity: sev, source, userId, pcIdentifier, endpoint, method, requestId,
      details, stackTrace: stackTrace || null,
      notSavedBecause: err.message,
    });
    return null;
  }
}

async function listErrors({
  page = 1,
  limit = 30,
  offset = 0,
  code = null,
  severity = null,
  resolved = null,
  search = null,
  from = null,
  to = null,
}) {
  const where = [];
  const params = [];
  if (code) {
    params.push(code);
    where.push(`e.code = $${params.length}`);
  }
  if (severity) {
    params.push(severity);
    where.push(`e.severity = $${params.length}`);
  }
  if (resolved === 'true' || resolved === true) {
    where.push('e.resolved = true');
  } else if (resolved === 'false' || resolved === false) {
    where.push('e.resolved = false');
  }
  if (search) {
    params.push(`%${search}%`);
    where.push(
      `(e.code ILIKE $${params.length} OR e.message ILIKE $${params.length})`,
    );
  }
  if (from) {
    params.push(from);
    where.push(`e.created_at >= $${params.length}::timestamptz`);
  }
  if (to) {
    params.push(to);
    where.push(`e.created_at <= $${params.length}::timestamptz`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const { rows } = await query(
    `SELECT e.*, u.username AS user_username,
            r.username AS resolved_by_username
       FROM error_logs e
       LEFT JOIN users u ON u.id = e.user_id
       LEFT JOIN users r ON r.id = e.resolved_by
       ${whereSql}
      ORDER BY e.created_at DESC
      LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  const count = await query(
    `SELECT COUNT(*)::int AS count FROM error_logs e ${whereSql}`,
    params,
  );
  return { rows, total: count.rows[0].count, page, limit };
}

async function getErrorById(id) {
  const { rows } = await query(
    `SELECT e.*, u.username AS user_username,
            r.username AS resolved_by_username
       FROM error_logs e
       LEFT JOIN users u ON u.id = e.user_id
       LEFT JOIN users r ON r.id = e.resolved_by
      WHERE e.id = $1`,
    [id],
  );
  return rows[0] || null;
}

async function resolveError(id, { resolvedBy, resolutionNote }) {
  const { rows } = await query(
    `UPDATE error_logs
        SET resolved = true,
            resolved_by = $2,
            resolved_at = NOW(),
            resolution_note = $3
      WHERE id = $1
      RETURNING *`,
    [id, resolvedBy, resolutionNote || null],
  );
  return rows[0] || null;
}

async function getSummary() {
  const { rows } = await query(
    `SELECT
       COUNT(*) FILTER (WHERE severity = 'critical' AND created_at > NOW() - INTERVAL '7 days')::int AS critical_7d,
       COUNT(*) FILTER (WHERE severity = 'error' AND created_at > NOW() - INTERVAL '7 days')::int AS error_7d,
       COUNT(*) FILTER (WHERE severity = 'warning' AND created_at > NOW() - INTERVAL '7 days')::int AS warning_7d,
       COUNT(*) FILTER (WHERE severity = 'info' AND created_at > NOW() - INTERVAL '7 days')::int AS info_7d,
       COUNT(*) FILTER (WHERE resolved = false)::int AS unresolved,
       COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour')::int AS last_hour
     FROM error_logs`,
  );
  return rows[0];
}

async function cleanupResolvedOlderThan(days = 90) {
  const { rowCount } = await query(
    `DELETE FROM error_logs
      WHERE resolved = true
        AND resolved_at < NOW() - ($1 || ' days')::interval`,
    [String(days)],
  );
  return { deleted: rowCount };
}

// node-postgres server errors carry a five-character SQLSTATE plus the
// server's severity text; connection failures carry a Node errno code.
function isPgError(err) {
  if (!err || typeof err !== 'object') return false;
  const code = String(err.code || '');
  if (/^[0-9A-Z]{5}$/.test(code) && (err.severity || err.routine || err.file)) return true;
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND'].includes(code)) return true;
  // Pool exhaustion / dropped connection from node-postgres (no code).
  return /timeout exceeded when trying to connect|Connection terminated/i.test(err.message || '');
}

// Classify raw errors into our standard codes (used by middleware).
function classifyError(err) {
  if (err instanceof AppError) {
    return {
      code: err.code,
      message: err.message,
      status: err.status || 400,
      details: err.details,
      field: err.field || null,
      severity: err.severity,
      stack: err.stack,
    };
  }

  // One barcode, one product (migration 052): the database refuses a code
  // another active product already has, from any screen or import.
  if (err?.code === '23505' && err?.constraint === 'uq_variant_barcodes_code') {
    const message = /^Barcode .+ is already used by .+\.$/.test(err.message || '')
      ? err.message
      : 'This barcode is already used by another product.';
    return {
      code: ERROR_CODES.RESOURCE_CONFLICT,
      message,
      status: 409,
      details: { field: 'barcode', value: err.detail || null },
      field: 'barcode',
      severity: 'warning',
      stack: err.stack,
    };
  }

  // One active category per name under the same parent (migration 071).
  if (err?.code === '23505' && err?.constraint === 'uq_product_categories_active_name') {
    return {
      code: ERROR_CODES.RESOURCE_CONFLICT,
      message: 'A category with this name already exists here.',
      status: 409,
      details: { field: 'name' },
      field: 'name',
      severity: 'warning',
      stack: err.stack,
    };
  }

  if (err?.name === 'JsonWebTokenError' || err?.name === 'TokenExpiredError') {
    const code =
      err.name === 'TokenExpiredError'
        ? ERROR_CODES.AUTH_SESSION_EXPIRED
        : ERROR_CODES.AUTH_TOKEN_INVALID;
    const e = new AppError(code);
    return {
      code: e.code,
      message: e.message,
      status: e.status,
      details: null,
      field: null,
      severity: e.severity,
      stack: err.stack,
    };
  }

  if (err?.name === 'MulterError') {
    const code =
      err.code === 'LIMIT_FILE_SIZE'
        ? ERROR_CODES.FILE_TOO_LARGE
        : ERROR_CODES.FILE_UPLOAD_FAILED;
    const e = new AppError(code, { allowed: err.field || 'file' });
    return {
      code: e.code,
      message: e.message,
      status: e.status,
      details: e.details,
      field: null,
      severity: e.severity,
      stack: err.stack,
    };
  }

  if (err?.type === 'entity.parse.failed') {
    const e = new AppError(ERROR_CODES.VALIDATION_FAILED, 'Malformed JSON body.');
    return {
      code: e.code,
      message: e.message,
      status: 400,
      details: null,
      field: null,
      severity: 'warning',
      stack: err.stack,
    };
  }

  // Zod validation errors — format into a human-readable message instead of
  // dumping the raw ZodError JSON string that Zod uses as its .message.
  if (err?.name === 'ZodError' && Array.isArray(err.errors)) {
    const structured = err.errors.map((ze) => ({
      field: ze.path.join('.') || null,
      message: ze.message,
      code: ze.code,
    }));

    // Build a short human-readable summary: "store_email: Invalid email"
    // or "3 errors: store_name: Required; store_email: Invalid email; …"
    const lines = structured.map((d) => {
      if (!d.field) return d.message;
      // Convert dotted path to a readable label: "store.store_email" → "store email"
      const label = d.field.split('.').pop().replace(/_/g, ' ');
      return `${label}: ${d.message}`;
    });
    const humanMessage =
      lines.length === 1
        ? lines[0]
        : `${lines.length} validation errors — ${lines.slice(0, 3).join('; ')}`;

    return {
      code: ERROR_CODES.VALIDATION_FAILED,
      message: humanMessage,
      status: 400,
      details: structured,
      field: structured[0]?.field || null,
      severity: 'warning',
      stack: err.stack,
    };
  }

  // PostgreSQL errors
  const pgCode = err?.code;
  if (pgCode && String(pgCode).startsWith('23')) {
    const e = new AppError(ERROR_CODES.DB_CONSTRAINT_VIOLATION, {
      constraint: err.constraint,
    });
    return {
      code: e.code,
      message: e.message,
      status: 409,
      details: { constraint: err.constraint },
      field: null,
      severity: 'warning',
      stack: err.stack,
    };
  }
  // Deadlock victim (40P01), serialization failure (40001), lock_timeout
  // (55P03) or statement_timeout (57014): PostgreSQL rolled the whole
  // transaction back, so nothing was saved and the request can be sent again
  // (audit F-TX-01 / F-OPS-03). Was a generic "database error" 500.
  if (['40P01', '40001', '55P03', '57014'].includes(pgCode)) {
    const e = new AppError(ERROR_CODES.DB_BUSY);
    return {
      code: e.code,
      message: e.message,
      status: 503,
      details: { reason: pgCode },
      field: null,
      severity: 'warning',
      stack: err.stack,
    };
  }
  if (pgCode === 'ECONNREFUSED' || pgCode === '57P01' || pgCode === '53300') {
    const e = new AppError(ERROR_CODES.DB_CONNECTION_FAILED);
    return {
      code: e.code,
      message: e.message,
      status: 500,
      details: null,
      field: null,
      severity: 'critical',
      stack: err.stack,
    };
  }

  // A malformed id or value in the request (22P02 bad text for a type, 22007/
  // 22008 bad date) is the caller's mistake, not a server fault. It came back
  // as a 500 logged at error severity, which fed the escalation alerts.
  if (['22P02', '22007', '22008'].includes(err?.code)) {
    return {
      code: ERROR_CODES.VALIDATION_FAILED,
      message: 'That value is not valid.',
      status: 400,
      details: null,
      field: null,
      severity: 'warning',
      stack: null,
    };
  }

  // A non-database error that carries an HTTP status (body-parser's 413/415,
  // a plain Error with .status) keeps that status instead of becoming a
  // "database failure" 500 that feeds the admin escalation (audit F-OPS-04).
  const httpStatus = Number(err?.status || err?.statusCode);
  if (!isPgError(err) && httpStatus >= 400 && httpStatus < 500) {
    const code =
      httpStatus === 403
        ? ERROR_CODES.AUTH_NO_PERMISSION
        : httpStatus === 404
          ? ERROR_CODES.RESOURCE_NOT_FOUND
          : httpStatus === 429
            ? ERROR_CODES.RATE_LIMIT_EXCEEDED
            : ERROR_CODES.VALIDATION_FAILED;
    const e = new AppError(code);
    return {
      code,
      message: err?.expose === false ? e.message : err?.message || e.message,
      status: httpStatus,
      details: null,
      field: null,
      severity: 'warning',
      stack: null,
    };
  }

  if (!isPgError(err)) {
    const e = new AppError(ERROR_CODES.INTERNAL_ERROR);
    return {
      code: ERROR_CODES.INTERNAL_ERROR,
      message: process.env.NODE_ENV === 'development' ? err?.message || e.message : e.message,
      status: 500,
      details: null,
      field: null,
      severity: 'error',
      stack: err?.stack,
    };
  }

  const e = new AppError(ERROR_CODES.DB_QUERY_FAILED);
  return {
    code: ERROR_CODES.DB_QUERY_FAILED,
    message: process.env.NODE_ENV === 'development' ? err?.message || e.message : e.message,
    status: 500,
    details: process.env.NODE_ENV === 'development' ? { hint: err?.hint } : null,
    field: null,
    severity: 'error',
    stack: err.stack,
  };
}

module.exports = {
  fallbackFile,
  logError,
  listErrors,
  getErrorById,
  resolveError,
  getSummary,
  cleanupResolvedOlderThan,
  classifyError,
};
