/**
 * Vendor tools end to end: keygen → mint from a shop's request code →
 * the app's verify accepts it; ledger lists it.
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const format = require('../../server/licensing/format');

const tools = path.resolve(__dirname, '../../tools/licensing');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'blic-'));
const env = { ...process.env, BYTECRA_LICENSING_HOME: home, BYTECRA_KEY_PASSPHRASE: 'correct horse battery staple' };
const run = (script, args, e = env) => execFileSync(process.execPath, [path.join(tools, script), ...args], { env: e, encoding: 'utf8' });

describe('licensing tools', () => {
  it('creates an encrypted key, mints a license and records it in the ledger', () => {
    run('keygen.js', ['--no-install']);
    const priv = fs.readFileSync(path.join(home, 'private-key.pem'), 'utf8');
    expect(priv).toContain('ENCRYPTED PRIVATE KEY');
    expect(() => run('keygen.js', ['--no-install'])).toThrow(); // never overwrites

    const fp = ['1'.repeat(32), '2'.repeat(32), '3'.repeat(32)];
    const req = format.makeRequestCode({ installId: 'inst-9', fingerprint: fp, hostname: 'SHOP', appVersion: '1.13.0' });
    const out = run('mint.js', ['--request', req, '--plan', 'long', '--days', '365', '--shop', 'Al Noor', '--tills', '4']);
    const code = out.match(/BPL1-\S+/)[0];
    const pub = crypto.createPublicKey(fs.readFileSync(path.join(home, 'public-key.pem')));
    const p = format.verify(code, pub);
    expect(p).toMatchObject({ plan: 'long', shop: 'Al Noor', tills: 4, installId: 'inst-9', fingerprint: fp });

    const csv = run('ledger.js', ['--csv']);
    expect(csv).toContain('Al Noor');
    expect(run('ledger.js', ['--expiring', '400'])).toContain('Al Noor');
    expect(run('ledger.js', ['--expired'])).toContain('No licenses match');
  });

  it('refuses a wrong passphrase', () => {
    const fp = ['1'.repeat(32), '2'.repeat(32), '3'.repeat(32)];
    const req = format.makeRequestCode({ installId: 'i', fingerprint: fp });
    expect(() => run('mint.js', ['--request', req, '--plan', 'lifetime', '--shop', 'X'], { ...env, BYTECRA_KEY_PASSPHRASE: 'nope nope nope' }))
      .toThrow(/Wrong passphrase/);
  });
});
