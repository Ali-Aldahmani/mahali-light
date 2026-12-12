'use strict';

// License and request-code formats, signing and verification.
// Shared by the app (verify only — it ships the PUBLIC key) and the vendor
// tools (tools/licensing/mint.js signs with the PRIVATE key). The online
// portal (partner.edaratech.com) will reuse sign() unchanged.
//
//   Request code  BPR1-<base64url(JSON)>          what the shop sends you
//   License code  BPL1-<base64url(JSON)>.<base64url(Ed25519 signature)>
//
// Design: docs/ELECTRON_MIGRATION_PLAN.md §8.

const crypto = require('crypto');

const REQ_PREFIX = 'BPR1-';
const LIC_PREFIX = 'BPL1-';
const PLANS = ['short', 'long', 'lifetime'];

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(String(s), 'base64url');

function clean(code) {
  return String(code || '').replace(/\s+/g, '');
}

// ------------------------------------------------------------------ request

function makeRequestCode({ installId, fingerprint, hostname = '', appVersion = '' }) {
  const body = { v: 1, i: installId, f: fingerprint, h: String(hostname).slice(0, 40), a: appVersion, t: new Date().toISOString() };
  const json = JSON.stringify(body);
  const sum = crypto.createHash('sha256').update(json).digest('hex').slice(0, 8);
  return REQ_PREFIX + b64u(JSON.stringify({ ...body, c: sum }));
}

function parseRequestCode(code) {
  const c = clean(code);
  if (!c.startsWith(REQ_PREFIX)) throw new Error('Not a Bytecra POS request code');
  let obj;
  try { obj = JSON.parse(unb64u(c.slice(REQ_PREFIX.length)).toString('utf8')); } catch (_e) { throw new Error('Request code is damaged — copy it again'); }
  const { c: sum, ...body } = obj;
  const expect = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 8);
  if (sum !== expect) throw new Error('Request code is damaged — copy it again');
  if (body.v !== 1 || !body.i || !body.f || !Array.isArray(body.f) || body.f.length !== 3) throw new Error('Request code is not supported');
  return { installId: body.i, fingerprint: body.f, hostname: body.h, appVersion: body.a, createdAt: body.t };
}

// ------------------------------------------------------------------ license

function canonicalPayload(p) {
  // Fixed key order so the signed bytes never depend on object construction.
  const keys = ['v', 'id', 'plan', 'shop', 'issuedAt', 'expiresAt', 'updatesUntil', 'tills', 'installId', 'fingerprint'];
  const out = {};
  for (const k of keys) out[k] = p[k] === undefined ? null : p[k];
  return JSON.stringify(out);
}

function validatePayload(p) {
  if (!PLANS.includes(p.plan)) throw new Error(`plan must be one of ${PLANS.join(', ')}`);
  if (p.plan !== 'lifetime' && !p.expiresAt) throw new Error(`${p.plan} licenses need an expiry date`);
  if (p.plan === 'lifetime' && p.expiresAt) throw new Error('lifetime licenses have no expiry');
  if (p.tills != null && !(Number.isInteger(p.tills) && p.tills >= 0)) throw new Error('tills must be a whole number');
  if (!Array.isArray(p.fingerprint) || p.fingerprint.length !== 3) throw new Error('fingerprint must have 3 parts');
}

function sign(payload, privateKey) {
  const p = { v: 1, id: crypto.randomUUID(), issuedAt: new Date().toISOString(), ...payload };
  validatePayload(p);
  const data = Buffer.from(canonicalPayload(p));
  const sig = crypto.sign(null, data, privateKey);
  return { code: `${LIC_PREFIX}${b64u(data)}.${b64u(sig)}`, payload: JSON.parse(data.toString()) };
}

/**
 * Verify signature only. Returns the payload, or throws.
 * Dates and machine binding are checked by evaluate().
 */
function verify(code, publicKey) {
  const c = clean(code);
  if (!c.startsWith(LIC_PREFIX)) throw new Error('Not a Bytecra POS license code');
  const [dataPart, sigPart] = c.slice(LIC_PREFIX.length).split('.');
  if (!dataPart || !sigPart) throw new Error('License code is incomplete — copy it again');
  const data = unb64u(dataPart);
  const sig = unb64u(sigPart);
  let ok = false;
  try { ok = crypto.verify(null, data, publicKey, sig); } catch (_e) { ok = false; }
  if (!ok) throw new Error('License code is not genuine or was changed');
  let p;
  try { p = JSON.parse(data.toString('utf8')); } catch (_e) { throw new Error('License code is damaged'); }
  if (canonicalPayload(p) !== data.toString('utf8')) throw new Error('License code is damaged');
  validatePayload(p);
  return p;
}

// 2 of the 3 machine parts must still match (one hardware change is fine).
function fingerprintMatches(licensed, current) {
  if (!Array.isArray(licensed) || !Array.isArray(current)) return false;
  let same = 0;
  for (let i = 0; i < 3; i += 1) if (licensed[i] && licensed[i] === current[i]) same += 1;
  return same >= 2;
}

const DAY = 86400000;
const WARN_DAYS = 14;
const GRACE_DAYS = 7;

/**
 * The license state the app acts on.
 *   valid         everything works
 *   grace         expired less than GRACE_DAYS ago — works, with a warning
 *   expired       new sales/purchases/stock changes blocked; data stays readable
 *   wrong_machine license belongs to another PC
 *   invalid       not genuine / damaged
 *   missing       no license yet
 */
function evaluate({ payload, error, currentFingerprint, now = new Date() }) {
  if (error) return { state: 'invalid', reason: error, writable: false };
  if (!payload) return { state: 'missing', writable: false };
  const base = {
    id: payload.id,
    plan: payload.plan,
    shop: payload.shop,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    updatesUntil: payload.updatesUntil,
    tills: payload.tills,
  };
  if (!fingerprintMatches(payload.fingerprint, currentFingerprint)) {
    return { ...base, state: 'wrong_machine', writable: false, reason: 'This license is for a different computer.' };
  }
  if (!payload.expiresAt) return { ...base, state: 'valid', writable: true, daysLeft: null, warn: false };
  const left = Math.floor((new Date(payload.expiresAt) - now) / DAY);
  if (left >= 0) return { ...base, state: 'valid', writable: true, daysLeft: left, warn: left <= WARN_DAYS };
  if (left >= -GRACE_DAYS) return { ...base, state: 'grace', writable: true, daysLeft: left, warn: true, graceDaysLeft: GRACE_DAYS + left };
  return { ...base, state: 'expired', writable: false, daysLeft: left, warn: true };
}

// May this app version install updates released on `releaseDate`?
function updatesAllowed(payload, releaseDate) {
  if (!payload) return false;
  const until = payload.updatesUntil || payload.expiresAt;
  if (!until) return true;
  return new Date(releaseDate) <= new Date(until);
}

module.exports = {
  REQ_PREFIX,
  LIC_PREFIX,
  PLANS,
  WARN_DAYS,
  GRACE_DAYS,
  makeRequestCode,
  parseRequestCode,
  sign,
  verify,
  evaluate,
  fingerprintMatches,
  updatesAllowed,
  canonicalPayload,
};
