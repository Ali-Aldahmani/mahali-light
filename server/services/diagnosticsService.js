'use strict';

// Diagnostics bundle (plan §10.4): one zip the shop sends to support.
//   manifest.json   sha256 + size of every file (tells you it arrived intact)
//   system.json     versions, mode, license, PC, database, backup state
//   errors.json     error_logs in the range, WITH stack traces
//   logs/*          last part of each app log + the DB-down fallback file
// Secrets are not included; tokens/passwords that slip into log lines are
// masked.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ZipArchive } = require('archiver');
const { query } = require('../db/postgres');
const errorLogService = require('./errorLogService');

const LOG_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_ERRORS = 5000;

function logDir() {
  return process.env.MAHALI_LOG_DIR || path.resolve(__dirname, '..', '..', 'logs');
}

function redact(text) {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g, '$1[redacted]')
    .replace(/((?:password|passwd|secret|token|apikey|api_key)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[redacted]')
    .replace(/(BPL1-)[A-Za-z0-9_-]{20,}/g, '$1[redacted]');
}

function tail(file, bytes = LOG_TAIL_BYTES) {
  const { size } = fs.statSync(file);
  const start = Math.max(0, size - bytes);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) text = `[… ${start} earlier bytes not included …]\n${text.slice(text.indexOf('\n') + 1)}`;
    return redact(text);
  } finally {
    fs.closeSync(fd);
  }
}

async function safe(fn, fallback = null) {
  try {
    return await fn();
  } catch (err) {
    return { unavailable: err.message };
  }
}

async function systemInfo({ pcIdentifier }) {
  const lic = await safe(() => {
    const s = require('../licensing/licenseService').status();
    return {
      required: s.required,
      state: s.state,
      licenseId: s.licenseId || s.id || null,
      plan: s.plan || null,
      expiresAt: s.expiresAt || null,
      updatesUntil: s.updatesUntil || null,
      tills: s.tills ?? null,
    };
  });
  return {
    generatedAt: new Date().toISOString(),
    app: {
      version: require('../../package.json').version,
      nodeEnv: process.env.NODE_ENV || null,
      desktop: process.env.MAHALI_DESKTOP === '1',
      installId: process.env.MAHALI_INSTALL_ID || null,
      serverPcId: process.env.MAHALI_SERVER_PC_ID || null,
      requestedFromPc: pcIdentifier || null,
    },
    runtime: {
      node: process.version,
      electron: process.versions.electron || null,
      platform: `${os.platform()} ${os.release()} ${os.arch()}`,
      hostname: os.hostname(),
      uptimeSeconds: Math.round(process.uptime()),
      osUptimeSeconds: Math.round(os.uptime()),
      memory: { rssMb: Math.round(process.memoryUsage().rss / 1048576), freeMb: Math.round(os.freemem() / 1048576), totalMb: Math.round(os.totalmem() / 1048576) },
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    license: lic,
    database: await safe(async () => {
      const v = await query(`SELECT version() AS v, pg_database_size(current_database()) AS size`);
      const m = await query(`SELECT COUNT(*)::int AS n, MAX(filename) AS last FROM _migrations`);
      return { version: v.rows[0].v, sizeBytes: Number(v.rows[0].size), migrations: m.rows[0].n, lastMigration: m.rows[0].last };
    }),
    maintenance: await safe(() => require('../backup/maintenanceMode').status()),
    lastBackups: await safe(async () => (await query(
      `SELECT job_number, type, status, triggered_by, started_at, completed_at, size_bytes, error_message
         FROM backup_jobs ORDER BY started_at DESC LIMIT 10`,
    )).rows),
    errorCounts7d: await safe(async () => (await query(
      `SELECT severity, COUNT(*)::int AS n FROM error_logs WHERE created_at > NOW() - INTERVAL '7 days' GROUP BY severity`,
    )).rows),
  };
}

async function errorRows({ from, to }) {
  const { rows } = await query(
    `SELECT e.*, u.username AS user_username
       FROM error_logs e LEFT JOIN users u ON u.id = e.user_id
      WHERE e.created_at >= $1::timestamptz AND e.created_at <= $2::timestamptz
      ORDER BY e.created_at DESC
      LIMIT ${MAX_ERRORS}`,
    [from, to],
  );
  return rows;
}

function logFiles() {
  const dir = logDir();
  if (!fs.existsSync(dir)) return [];
  const fallback = path.basename(errorLogService.fallbackFile());
  return fs.readdirSync(dir)
    .filter((f) => /\.(log|jsonl)(\.\d+)?$/.test(f) || f.startsWith(fallback))
    .map((f) => path.join(dir, f))
    .filter((p) => fs.statSync(p).isFile());
}

// -> { files: [{ name, data: Buffer }], filename }
async function build({ from, to, pcIdentifier }) {
  const toIso = to ? new Date(to).toISOString() : new Date().toISOString();
  const fromIso = from ? new Date(from).toISOString() : new Date(Date.now() - 7 * 86400000).toISOString();
  const files = [];
  const add = (name, data) => files.push({ name, data: Buffer.isBuffer(data) ? data : Buffer.from(data) });

  add('system.json', JSON.stringify(await systemInfo({ pcIdentifier }), null, 2));
  const errors = await safe(() => errorRows({ from: fromIso, to: toIso }));
  add('errors.json', JSON.stringify({ from: fromIso, to: toIso, rows: errors }, null, 2));
  // Also include the fallback file from the default folder when the log dir is elsewhere.
  const seen = new Set();
  for (const p of [...logFiles(), errorLogService.fallbackFile()]) {
    if (seen.has(p) || !fs.existsSync(p)) continue;
    seen.add(p);
    add(`logs/${path.basename(p)}`, tail(p));
  }
  const manifest = {
    format: 'bytecra-diagnostics',
    formatVersion: 1,
    createdAt: new Date().toISOString(),
    range: { from: fromIso, to: toIso },
    files: Object.fromEntries(files.map((f) => [f.name, {
      sha256: crypto.createHash('sha256').update(f.data).digest('hex'),
      size: f.data.length,
    }])),
  };
  files.unshift({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  return { files, filename: `bytecra-diagnostics-${os.hostname().replace(/[^\w-]/g, '')}-${stamp}.zip` };
}

function streamZip(files, out) {
  return new Promise((resolve, reject) => {
    const zip = new ZipArchive({ zlib: { level: 6 } });
    zip.on('error', reject);
    out.on('finish', resolve);
    out.on('close', resolve);
    zip.pipe(out);
    for (const f of files) zip.append(f.data, { name: f.name });
    zip.finalize().catch(reject);
  });
}

module.exports = { build, streamZip, redact, systemInfo, logDir };
