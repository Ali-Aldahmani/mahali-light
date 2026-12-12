'use strict';

// Unlicensed or expired desktop install: refuse NEW business changes
// (sales, purchases, stock, prices…) but never lock the shop out of its own
// records — reads, reports, reprints, exports and backups keep working
// (UAE VAT: a business must be able to produce its records). Design §8.4.

const { AppError, ERROR_CODES } = require('../../shared/errorCodes');
const licenseService = require('./licenseService');

const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Writes that stay allowed without a license: signing in and out, the
// license itself, first-run setup, backups/restore, support (errors, bug
// reports), presence and notification read-marks, printing and report
// exports (some are POST).
const ALWAYS_ALLOWED = [
  /^\/api\/auth\//,
  /^\/api\/license(\/|$)/,
  /^\/api\/setup(\/|$)/,
  /^\/api\/backup(\/|$)/,
  /^\/api\/error-logs(\/|$)/,
  /^\/api\/bug-reports(\/|$)/,
  /^\/api\/presence(\/|$)/,
  /^\/api\/notifications(\/|$)/,
  /^\/api\/print(\/|$)/,
  /^\/api\/reports(\/|$)/,
];

function requireLicenseForWrites() {
  return (req, _res, next) => {
    if (!WRITE.has(req.method)) return next();
    if (licenseService.writable()) return next();
    const p = req.originalUrl.split('?')[0];
    if (!p.startsWith('/api/') || ALWAYS_ALLOWED.some((re) => re.test(p))) return next();
    const s = licenseService.status();
    return next(new AppError(ERROR_CODES.LICENSE_REQUIRED, undefined, {
      status: 403,
      details: { licenseState: s.state },
    }));
  };
}

module.exports = { requireLicenseForWrites, ALWAYS_ALLOWED };
