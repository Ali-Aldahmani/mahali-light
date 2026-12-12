'use strict';

// Pure helpers for electron/native.js (no 'electron' import — unit-tested).

const { posOrigin } = require('./originGate');

const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const SAFE_NAME = (s, fallback) => (String(s || '').replace(/[^A-Za-z0-9._ -]+/g, '_').slice(0, 120) || fallback);

// Only URLs on the POS server, only under /api — the renderer can't make
// the main process fetch anything else with the user's token.
function apiUrl(cfg, url) {
  const origin = posOrigin(cfg);
  if (!origin) throw new Error('Not connected to a server');
  const u = new URL(url, origin);
  if (u.origin !== origin || !u.pathname.startsWith('/api/')) throw new Error('URL not allowed');
  return u.toString();
}

function authHeaders(token) {
  return token ? { Authorization: `Bearer ${String(token).replace(/[\r\n]/g, '')}` } : {};
}

function printSettings(cfg) {
  const p = cfg().printers;
  // Shape the web app already uses (web/types/global.d.ts).
  return {
    defaultPrinter: p.a4,
    thermalPrinter: p.thermal,
    thermalWidth: p.thermalWidth,
    silentPrint: p.silentPrint,
    autoPrintReceipt: p.autoPrintReceipt,
    printCopies: p.copies,
  };
}

function toConfigPatch(patch = {}) {
  const out = {};
  if ('defaultPrinter' in patch) out.a4 = patch.defaultPrinter || null;
  if ('thermalPrinter' in patch) out.thermal = patch.thermalPrinter || null;
  if ('thermalWidth' in patch) out.thermalWidth = Number(patch.thermalWidth);
  if ('silentPrint' in patch) out.silentPrint = Boolean(patch.silentPrint);
  if ('autoPrintReceipt' in patch) out.autoPrintReceipt = Boolean(patch.autoPrintReceipt);
  if ('printCopies' in patch) out.copies = Number(patch.printCopies);
  return { printers: out };
}

module.exports = { ID_RE, SAFE_NAME, apiUrl, authHeaders, printSettings, toConfigPatch };
