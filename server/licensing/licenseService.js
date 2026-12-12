'use strict';

// License state for this install (desktop builds). Offline: the license is
// verified with the public key baked into the app, every boot and hourly
// (so an expiry date passing is noticed without a restart).
//
// Enforcement is on only when MAHALI_LICENSE_REQUIRED=1 — the Electron
// supervisor sets it for every desktop install. Docker installs (existing
// customers) and development are unaffected.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const format = require('./format');
const { getFingerprint } = require('./fingerprint');

const PUBLIC_KEY_FILE = path.join(__dirname, 'public-key.pem');

function required(env = process.env) {
  return env.MAHALI_LICENSE_REQUIRED === '1';
}

function licenseFile(env = process.env) {
  return env.MAHALI_LICENSE_FILE || path.resolve(__dirname, '..', '..', 'license.json');
}

function installId(env = process.env) {
  if (env.MAHALI_INSTALL_ID) return env.MAHALI_INSTALL_ID;
  // Non-desktop runs: a stable id stored beside the license file.
  const f = `${licenseFile(env)}.install-id`;
  try { return fs.readFileSync(f, 'utf8').trim(); } catch (_e) { /* create */ }
  const id = crypto.randomUUID();
  try { fs.writeFileSync(f, id); } catch (_e) { /* read-only: per-process id */ }
  return id;
}

// The public key ships with the app. A test may supply its own, but never a
// production process: otherwise setting one environment variable would let
// anyone sign their own licenses.
function publicKey(env = process.env) {
  if (env.NODE_ENV === 'test' && env.MAHALI_LICENSE_PUBLIC_KEY) {
    return crypto.createPublicKey(env.MAHALI_LICENSE_PUBLIC_KEY);
  }
  if (!fs.existsSync(PUBLIC_KEY_FILE)) return null;
  return crypto.createPublicKey(fs.readFileSync(PUBLIC_KEY_FILE));
}

let state = { state: 'missing', writable: false };
let refreshTimer = null;

function readStored() {
  try {
    const data = JSON.parse(fs.readFileSync(licenseFile(), 'utf8'));
    return data && data.code ? data : null;
  } catch (_e) {
    return null;
  }
}

async function compute(code) {
  const key = publicKey();
  if (!key) return { state: 'invalid', writable: false, reason: 'This build has no license key installed. Contact your supplier.' };
  if (!code) return { state: 'missing', writable: false };
  let payload = null;
  let error = null;
  try { payload = format.verify(code, key); } catch (err) { error = err.message; }
  return format.evaluate({ payload, error, currentFingerprint: await getFingerprint() });
}

async function refresh() {
  const stored = readStored();
  state = await compute(stored?.code);
  return state;
}

async function init() {
  await refresh();
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => { refresh().catch(() => {}); }, 3600 * 1000);
  refreshTimer.unref?.();
  console.log(`[license] ${required() ? 'required' : 'not required'} — state: ${state.state}${state.plan ? ` (${state.plan})` : ''}`);
  return state;
}

function stop() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
}

function status() {
  return { required: required(), ...state };
}

/** May business data be changed right now? */
function writable() {
  return !required() || state.writable === true;
}

async function requestCode() {
  return format.makeRequestCode({
    installId: installId(),
    fingerprint: await getFingerprint(),
    hostname: os.hostname(),
    appVersion: process.env.MAHALI_APP_VERSION || require('../../package.json').version,
  });
}

/**
 * Check a pasted license code and, if it is genuine and for this PC, store
 * it. A code that fails is never stored (the current license stays).
 */
async function activate(code) {
  const cleaned = String(code || '').replace(/\s+/g, '');
  const next = await compute(cleaned);
  if (next.state === 'invalid' || next.state === 'wrong_machine' || next.state === 'missing') {
    const err = new Error(next.reason || 'That license code could not be accepted.');
    err.licenseState = next;
    throw err;
  }
  const file = licenseFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ code: cleaned, activatedAt: new Date().toISOString() }, null, 2));
  fs.renameSync(tmp, file);
  state = next;
  return status();
}

module.exports = { init, stop, refresh, status, writable, required, requestCode, activate, publicKey, licenseFile, _set: (s) => { state = s; } };
