'use strict';

// Till limit (design §8.1): only the server PC holds a license; it may cap
// how many OTHER devices are signed in at once. A device already signed in
// is never refused; the server PC itself never counts.

const { AppError, ERROR_CODES } = require('../../shared/errorCodes');
const licenseService = require('./licenseService');

async function assertTillAllowed(pcIdentifier, { query, env = process.env } = {}) {
  const s = licenseService.status();
  if (!s.required || s.tills == null) return;
  const serverPc = env.MAHALI_SERVER_PC_ID || '';
  if (pcIdentifier && pcIdentifier === serverPc) return;
  const { rows } = await query(
    `SELECT DISTINCT pc_identifier FROM user_sessions
      WHERE logout_at IS NULL
        AND (absolute_expires_at IS NULL OR absolute_expires_at > NOW())
        AND pc_identifier <> $1`,
    [serverPc],
  );
  const inUse = new Set(rows.map((r) => r.pc_identifier));
  if (inUse.has(pcIdentifier)) return;
  if (inUse.size >= s.tills) {
    throw new AppError(ERROR_CODES.LICENSE_TILL_LIMIT, undefined, {
      status: 403,
      details: { tills: s.tills, inUse: inUse.size },
    });
  }
}

module.exports = { assertTillAllowed };
