'use strict';

// Backup manifest (plan §9.2): manifest.json inside every archive.
//
//   { format: 'bytecra-backup', formatVersion: 1, appVersion, createdAt,
//     shopId, shopName, migrations: [...applied files], type,
//     files: { '<name>': { sha256, size } }, hmac }
//
// Integrity: sha256 of every component. Origin: HMAC-SHA256 with this
// shop's MAHALI_BACKUP_SECRET when it is set — proves the archive was made
// (and not altered) by a server holding that secret, i.e. this shop. The
// vendor's Ed25519 private key never leaves the vendor, so shops cannot
// sign with it; a verifiable "made by this shop" is what matters here.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { query } = require('../db/postgres');

const FORMAT = 'bytecra-backup';
const FORMAT_VERSION = 1;
const NAME = 'manifest.json';

function appVersion() {
  try {
    return require('../../package.json').version;
  } catch (_e) {
    return null;
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    let size = 0;
    fs.createReadStream(file)
      .on('data', (c) => { h.update(c); size += c.length; })
      .on('error', reject)
      .on('end', () => resolve({ sha256: h.digest('hex'), size }));
  });
}

// Stable JSON: sorted keys, so the HMAC does not depend on key order.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

function hmacOf(body, secret) {
  return crypto.createHmac('sha256', `bytecra-backup-manifest:${secret}`).update(canonical(body)).digest('hex');
}

async function currentIdentity() {
  // Tolerates an old schema: the pre-migration backup runs before 073.
  const shop = await query(`SELECT shop_id FROM shop_identity LIMIT 1`).then((r) => r.rows[0]?.shop_id || null, () => null);
  const name = await query(`SELECT store_name FROM app_settings LIMIT 1`).then((r) => r.rows[0]?.store_name || null, () => null);
  const migrations = await query(`SELECT filename FROM _migrations ORDER BY filename`).then((r) => r.rows.map((x) => x.filename), () => []);
  return { shopId: shop, shopName: name, migrations };
}

async function build(componentPaths, { type, secret = process.env.MAHALI_BACKUP_SECRET } = {}) {
  const files = {};
  for (const p of componentPaths) files[path.basename(p)] = await sha256File(p);
  const id = await currentIdentity();
  const body = {
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    appVersion: appVersion(),
    createdAt: new Date().toISOString(),
    type: type || null,
    shopId: id.shopId,
    shopName: id.shopName,
    migrations: id.migrations,
    files,
  };
  return secret ? { ...body, hmac: hmacOf(body, secret) } : body;
}

async function write(dir, componentPaths, opts) {
  const manifest = await build(componentPaths, opts);
  const file = path.join(dir, NAME);
  await fs.promises.writeFile(file, JSON.stringify(manifest, null, 2));
  return file;
}

// -> { ok, problems[], hmac: 'valid' | 'invalid' | 'unsigned' | 'unchecked' }
async function verify(manifest, dir, { secret = process.env.MAHALI_BACKUP_SECRET } = {}) {
  const problems = [];
  if (!manifest || manifest.format !== FORMAT) return { ok: false, problems: ['not a Bytecra POS backup manifest'], hmac: 'unsigned' };
  if (manifest.formatVersion > FORMAT_VERSION) problems.push(`made by a newer app (manifest v${manifest.formatVersion})`);
  for (const [name, want] of Object.entries(manifest.files || {})) {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) { problems.push(`${name} is missing`); continue; }
    const got = await sha256File(p);
    if (got.sha256 !== want.sha256 || got.size !== want.size) problems.push(`${name} is corrupted (checksum mismatch)`);
  }
  let hmac = 'unsigned';
  if (manifest.hmac) {
    if (!secret) hmac = 'unchecked';
    else {
      const { hmac: given, ...body } = manifest;
      const want = hmacOf(body, secret);
      hmac = given.length === want.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want)) ? 'valid' : 'invalid';
    }
  }
  return { ok: problems.length === 0, problems, hmac };
}

module.exports = { NAME, FORMAT, build, write, verify, canonical, hmacOf, currentIdentity, sha256File, appVersion };
