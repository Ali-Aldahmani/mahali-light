#!/usr/bin/env node
'use strict';

// One-time: create the licensing key pair.
//   node tools/licensing/keygen.js [--home DIR] [--no-install]
//
// • private-key.pem — encrypted with your passphrase (AES-256). Stays in
//   --home (default ~/.bytecra-licensing). NEVER commit, email or ship it.
//   Back it up offline (USB in a safe). Lose it with no backup and you can't
//   issue licenses for existing builds. See docs/LICENSING.md.
// • public-key.pem — copied into server/licensing/ so the app can verify.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { homeDir, parseArgs, askPassphrase } = require('./common');

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const home = homeDir(args);
  const priv = path.join(home, 'private-key.pem');
  if (fs.existsSync(priv) && !args.force) {
    console.error(`A private key already exists at ${priv}. Refusing to overwrite it (--force replaces it; every license issued with the old key would stop verifying in new builds).`);
    process.exit(1);
  }
  const pass = await askPassphrase('New passphrase (12+ characters): ');
  if (!pass || pass.length < 12) { console.error('Passphrase must be at least 12 characters.'); process.exit(1); }
  if (!process.env.BYTECRA_KEY_PASSPHRASE) {
    const again = await askPassphrase('Repeat passphrase: ');
    if (again !== pass) { console.error('Passphrases do not match.'); process.exit(1); }
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(priv, privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: pass }), { mode: 0o600 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  fs.writeFileSync(path.join(home, 'public-key.pem'), pubPem);
  if (!args.noInstall) {
    const target = path.resolve(__dirname, '..', '..', 'server', 'licensing', 'public-key.pem');
    fs.writeFileSync(target, pubPem);
    console.log(`Public key installed in ${target} — commit this file.`);
  }
  const id = crypto.createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);
  console.log(`Key pair created in ${home} (key id ${id}).`);
  console.log('NEXT: back up private-key.pem and your passphrase offline, separately.');
})().catch((err) => { console.error(err.message); process.exit(1); });
