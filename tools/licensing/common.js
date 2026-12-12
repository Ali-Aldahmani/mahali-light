'use strict';

// Shared helpers for the vendor licensing tools. These run on YOUR machine
// (or a server you control) — never shipped to shops.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

function homeDir(args) {
  return path.resolve(args.home || process.env.BYTECRA_LICENSING_HOME || path.join(os.homedir(), '.bytecra-licensing'));
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i += 1; }
    } else out._.push(a);
  }
  return out;
}

// Passphrase from BYTECRA_KEY_PASSPHRASE, else asked on the terminal
// without echo.
function askPassphrase(prompt = 'Private key passphrase: ') {
  if (process.env.BYTECRA_KEY_PASSPHRASE) return Promise.resolve(process.env.BYTECRA_KEY_PASSPHRASE);
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(prompt)) rl.output.write(prompt); };
    rl.question(prompt, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
  });
}

async function loadPrivateKey(home) {
  const file = path.join(home, 'private-key.pem');
  if (!fs.existsSync(file)) throw new Error(`No private key at ${file}. Run keygen.js first (or pass --home).`);
  const pass = await askPassphrase();
  try {
    return crypto.createPrivateKey({ key: fs.readFileSync(file), format: 'pem', passphrase: pass });
  } catch (_e) {
    throw new Error('Wrong passphrase, or the key file is damaged.');
  }
}

function ledgerFile(home) {
  return path.join(home, 'ledger.jsonl');
}

function readLedger(home) {
  const f = ledgerFile(home);
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

module.exports = { homeDir, parseArgs, askPassphrase, loadPrivateKey, ledgerFile, readLedger };
