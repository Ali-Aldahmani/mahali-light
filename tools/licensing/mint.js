#!/usr/bin/env node
'use strict';

// Issue a license for a shop's server PC (offline activation, design §8.4).
//   node tools/licensing/mint.js --request "BPR1-..." --plan lifetime --shop "Al Noor Electricals" [--tills 5] [--updates-days 365]
//   node tools/licensing/mint.js --request "BPR1-..." --plan long --days 365 --shop "..."
//   node tools/licensing/mint.js --request "BPR1-..." --plan short --days 30 --shop "..."
// Prints the License Code to send back, and appends the issue to the ledger
// (ledger.jsonl beside your private key) — the MVP "admin portal".

const fs = require('fs');
const crypto = require('crypto');
const format = require('../../server/licensing/format');
const { homeDir, parseArgs, loadPrivateKey, ledgerFile } = require('./common');

const DAY = 86400000;

(async () => {
  const args = parseArgs(process.argv.slice(2));
  if (!args.request || !args.plan || !args.shop) {
    console.error('Usage: mint.js --request <code> --plan short|long|lifetime --shop "<name>" [--days N] [--updates-days N] [--tills N] [--note "..."]');
    process.exit(2);
  }
  const req = format.parseRequestCode(args.request);
  const plan = String(args.plan);
  const now = Date.now();
  let expiresAt = null;
  if (plan !== 'lifetime') {
    const days = Number(args.days || (plan === 'short' ? 30 : 365));
    if (!(days > 0 && days <= 3660)) throw new Error('--days must be between 1 and 3660');
    expiresAt = new Date(now + days * DAY).toISOString();
  }
  const updatesDays = args.updatesDays != null ? Number(args.updatesDays) : (plan === 'lifetime' ? 365 : null);
  const updatesUntil = updatesDays ? new Date(now + updatesDays * DAY).toISOString() : null;
  const tills = args.tills != null ? Number(args.tills) : null;

  const home = homeDir(args);
  const key = await loadPrivateKey(home);
  const { code, payload } = format.sign({
    plan,
    shop: String(args.shop).slice(0, 120),
    expiresAt,
    updatesUntil,
    tills,
    installId: req.installId,
    fingerprint: req.fingerprint,
  }, key);

  // Self-check with the matching public key before handing it out.
  format.verify(code, crypto.createPublicKey(key));

  fs.mkdirSync(home, { recursive: true });
  fs.appendFileSync(ledgerFile(home), `${JSON.stringify({
    id: payload.id,
    shop: payload.shop,
    plan,
    issuedAt: payload.issuedAt,
    expiresAt,
    updatesUntil,
    tills,
    installId: req.installId,
    hostname: req.hostname,
    appVersion: req.appVersion,
    fingerprint: req.fingerprint,
    status: 'active',
    note: args.note ? String(args.note) : null,
  })}\n`);

  console.log('\nLicense code (send this to the shop):\n');
  console.log(code);
  console.log(`\n${payload.shop} — ${plan}${expiresAt ? `, expires ${expiresAt.slice(0, 10)}` : ''}${updatesUntil ? `, updates until ${updatesUntil.slice(0, 10)}` : ''}${tills != null ? `, ${tills} tills` : ''}. Ledger: ${ledgerFile(home)}`);
})().catch((err) => { console.error(`mint: ${err.message}`); process.exit(1); });
