'use strict';

// Server-mode secrets (replace .env on a desktop install). Generated once on
// first run, stored encrypted with Electron safeStorage (Windows DPAPI), and
// handed to the API child as environment variables.
//
// `codec` is injected so this module never requires 'electron' and can be
// tested with a fake: { encrypt(string) -> Buffer, decrypt(Buffer) -> string }.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEYS = ['JWT_SECRET', 'MAHALI_BACKUP_SECRET', 'PGPASSWORD'];

function generate() {
  return {
    JWT_SECRET: crypto.randomBytes(48).toString('hex'),
    MAHALI_BACKUP_SECRET: crypto.randomBytes(32).toString('hex'),
    // URL/conn-string safe: hex only.
    PGPASSWORD: crypto.randomBytes(24).toString('hex'),
  };
}

function loadOrCreate(file, codec) {
  if (fs.existsSync(file)) {
    const raw = codec.decrypt(fs.readFileSync(file));
    const parsed = JSON.parse(raw);
    const missing = KEYS.filter((k) => !parsed[k]);
    if (missing.length === 0) return { secrets: parsed, created: false };
    // A partial file is never silently regenerated: changing PGPASSWORD or
    // JWT_SECRET under an existing database would lock the shop out.
    throw new Error(`Secrets file is missing ${missing.join(', ')} — restore it from backup`);
  }
  const secrets = generate();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, codec.encrypt(JSON.stringify(secrets)));
  return { secrets, created: true };
}

module.exports = { KEYS, generate, loadOrCreate };
