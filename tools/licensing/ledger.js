#!/usr/bin/env node
'use strict';

// The license ledger (MVP admin portal, design §8.6).
//   node tools/licensing/ledger.js                 all licenses
//   node tools/licensing/ledger.js --expiring 30   ending in the next 30 days
//   node tools/licensing/ledger.js --expired
//   node tools/licensing/ledger.js --lifetime
//   node tools/licensing/ledger.js --shop "noor"   search by shop
//   node tools/licensing/ledger.js --csv > licenses.csv
//   node tools/licensing/ledger.js --set-status <id> replaced|refunded|active

const fs = require('fs');
const { homeDir, parseArgs, readLedger, ledgerFile } = require('./common');

const DAY = 86400000;
const args = parseArgs(process.argv.slice(2));
const home = homeDir(args);
let rows = readLedger(home);

if (args.setStatus) {
  const [id, status] = [args.setStatus, args._[0]];
  if (!['active', 'replaced', 'refunded'].includes(status)) { console.error('status must be active, replaced or refunded'); process.exit(2); }
  let found = false;
  rows = rows.map((r) => (r.id === id ? (found = true, { ...r, status, statusChangedAt: new Date().toISOString() }) : r));
  if (!found) { console.error(`No license ${id}`); process.exit(1); }
  fs.writeFileSync(ledgerFile(home), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.log(`${id} → ${status}`);
  process.exit(0);
}

const now = Date.now();
const daysLeft = (r) => (r.expiresAt ? Math.floor((new Date(r.expiresAt) - now) / DAY) : null);
if (args.expiring) rows = rows.filter((r) => { const d = daysLeft(r); return d != null && d >= 0 && d <= Number(args.expiring); });
if (args.expired) rows = rows.filter((r) => { const d = daysLeft(r); return d != null && d < 0; });
if (args.lifetime) rows = rows.filter((r) => r.plan === 'lifetime');
if (args.shop) rows = rows.filter((r) => String(r.shop).toLowerCase().includes(String(args.shop).toLowerCase()));

const cols = ['id', 'shop', 'plan', 'issuedAt', 'expiresAt', 'updatesUntil', 'tills', 'hostname', 'status'];
if (args.csv) {
  const esc = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  console.log([...cols, 'daysLeft'].join(','));
  for (const r of rows) console.log([...cols.map((c) => esc(r[c])), esc(daysLeft(r))].join(','));
} else if (rows.length === 0) {
  console.log('No licenses match.');
} else {
  console.table(rows.map((r) => ({
    id: r.id.slice(0, 8),
    shop: r.shop,
    plan: r.plan,
    issued: r.issuedAt?.slice(0, 10),
    expires: r.expiresAt ? r.expiresAt.slice(0, 10) : 'never',
    daysLeft: daysLeft(r) ?? '',
    updatesUntil: r.updatesUntil ? r.updatesUntil.slice(0, 10) : '',
    tills: r.tills ?? '∞',
    status: r.status,
  })));
}
