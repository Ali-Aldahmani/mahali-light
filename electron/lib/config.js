'use strict';

// Desktop config (C:\ProgramData\BytecraPOS\config.json). Every key the
// renderer may change goes through validatePatch(): the window loads pages
// from the server, so the config channel must refuse anything unexpected.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULTS = Object.freeze({
  mode: null, // 'server' | 'client' — null until the first-run chooser
  installId: null, // stable per install; till identity + pcIdentifier
  pcIdentifier: null,
  serverHost: null, // client mode: IP / hostname of the server PC
  serverPort: 443,
  pinnedCaFingerprint: null, // client mode: SHA-256 of the server's local CA
  httpsPort: 443,
  httpPort: 80,
  kiosk: false,
  printers: {
    a4: null,
    thermal: null,
    thermalWidth: 80,
    silentPrint: true,
    autoPrintReceipt: false,
    copies: 1,
  },
});

const HOST_RE = /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const FP_RE = /^[A-F0-9]{2}(:[A-F0-9]{2}){31}$/;
const PRINTER_RE = /^[^\u0000-\u001f]{1,200}$/;

function isHost(v) {
  if (typeof v !== 'string') return false;
  if (/^[\d.]+$/.test(v)) return IPV4_RE.test(v); // all digits: must be a real IPv4
  return HOST_RE.test(v);
}
function isPort(v) {
  return Number.isInteger(v) && v > 0 && v < 65536;
}

// Keys the renderer is allowed to set, each with its validator.
const VALIDATORS = {
  mode: (v) => v === 'server' || v === 'client',
  serverHost: (v) => v === null || isHost(v),
  serverPort: isPort,
  pinnedCaFingerprint: (v) => v === null || (typeof v === 'string' && FP_RE.test(v)),
  kiosk: (v) => typeof v === 'boolean',
  printers: (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
    const rules = {
      a4: (x) => x === null || (typeof x === 'string' && PRINTER_RE.test(x)),
      thermal: (x) => x === null || (typeof x === 'string' && PRINTER_RE.test(x)),
      thermalWidth: (x) => x === 58 || x === 80,
      silentPrint: (x) => typeof x === 'boolean',
      autoPrintReceipt: (x) => typeof x === 'boolean',
      copies: (x) => Number.isInteger(x) && x >= 1 && x <= 5,
    };
    return Object.entries(v).every(([k, x]) => rules[k] && rules[k](x));
  },
};

class ConfigError extends Error {}

function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new ConfigError('Config patch must be an object');
  }
  for (const [key, value] of Object.entries(patch)) {
    const check = VALIDATORS[key];
    if (!check) throw new ConfigError(`Config key not allowed: ${key}`);
    if (!check(value)) throw new ConfigError(`Invalid value for ${key}`);
  }
  return patch;
}

function merge(base, patch) {
  return {
    ...base,
    ...patch,
    printers: { ...base.printers, ...(patch.printers || {}) },
  };
}

function load(file) {
  let data = {};
  try {
    if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (err) {
    console.warn('[config] unreadable, using defaults:', err.message);
    data = {};
  }
  return merge(DEFAULTS, data);
}

function writeAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

// Internal save: no validation (main process sets installId etc.).
function saveInternal(file, patch) {
  const next = merge(load(file), patch);
  writeAtomic(file, next);
  return next;
}

// Renderer-facing save: validated.
function save(file, patch) {
  validatePatch(patch);
  return saveInternal(file, patch);
}

function ensureIdentity(file) {
  const cfg = load(file);
  if (cfg.installId && cfg.pcIdentifier) return cfg;
  const installId = cfg.installId || crypto.randomUUID();
  const host = os.hostname().replace(/[^a-zA-Z0-9-]/g, '').slice(0, 30) || 'pc';
  const pcIdentifier = cfg.pcIdentifier || `${host}-${installId.slice(0, 8)}`;
  return saveInternal(file, { installId, pcIdentifier });
}

function localIps() {
  const ips = [];
  for (const iface of Object.values(os.networkInterfaces())) {
    for (const addr of iface || []) {
      if (addr.family === 'IPv4' && !addr.internal) ips.push(addr.address);
    }
  }
  return ips;
}

module.exports = {
  DEFAULTS,
  ConfigError,
  validatePatch,
  load,
  save,
  saveInternal,
  ensureIdentity,
  localIps,
  isHost,
};
