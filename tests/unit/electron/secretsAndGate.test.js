import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const secrets = require('../../../electron/lib/secrets');
const { isTrustedUrl, posOrigin } = require('../../../electron/lib/originGate');

// Stand-in for safeStorage: reversible, not plain text.
const codec = {
  encrypt: (s) => Buffer.from(Buffer.from(s).map((b) => b ^ 0x5a)),
  decrypt: (b) => Buffer.from(b.map((x) => x ^ 0x5a)).toString(),
};

describe('desktop secrets', () => {
  it('creates strong secrets once and reuses them', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bsec-')), 'secrets.bin');
    const a = secrets.loadOrCreate(f, codec);
    expect(a.created).toBe(true);
    expect(a.secrets.JWT_SECRET).toHaveLength(96);
    expect(fs.readFileSync(f, 'utf8')).not.toContain(a.secrets.JWT_SECRET);
    const b = secrets.loadOrCreate(f, codec);
    expect(b.created).toBe(false);
    expect(b.secrets).toEqual(a.secrets);
  });

  it('refuses to silently regenerate a partial secrets file', () => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bsec-')), 'secrets.bin');
    fs.writeFileSync(f, codec.encrypt(JSON.stringify({ JWT_SECRET: 'x' })));
    expect(() => secrets.loadOrCreate(f, codec)).toThrow(/missing/);
  });
});

describe('origin gate', () => {
  const server = { mode: 'server', httpsPort: 443 };
  const client = { mode: 'client', serverHost: '192.168.1.20', serverPort: 443 };
  it('trusts only the POS origin and local pages', () => {
    expect(posOrigin(server)).toBe('https://127.0.0.1');
    expect(isTrustedUrl('https://127.0.0.1/pos', server)).toBe(true);
    expect(isTrustedUrl('https://192.168.1.20/login', client)).toBe(true);
    expect(isTrustedUrl('file:///C:/app/pages/setup.html', client)).toBe(true);
    expect(isTrustedUrl('file:///C:/x.html', client, { allowFile: false })).toBe(false);
    expect(isTrustedUrl('https://192.168.1.21/login', client)).toBe(false);
    expect(isTrustedUrl('http://192.168.1.20/login', client)).toBe(false);
    expect(isTrustedUrl('https://evil.example/', server)).toBe(false);
    expect(isTrustedUrl('not a url', server)).toBe(false);
    expect(posOrigin({ mode: 'client' })).toBeNull();
    expect(posOrigin({ mode: 'server', httpsPort: 8443 })).toBe('https://127.0.0.1:8443');
  });
});

describe.skipIf(process.platform !== 'win32')('DPAPI machine-scope secrets (Windows)', () => {
  it('stores secrets readable on this PC, not in plain text, independent of any app profile', () => {
    const { machineCodec } = require('../../../electron/lib/dpapi');
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bdpapi-')), 'secrets.bin');
    const a = secrets.loadOrCreate(f, machineCodec());
    expect(fs.readFileSync(f).toString('latin1')).not.toContain(a.secrets.JWT_SECRET);
    // A fresh codec (as after a restart or for another Windows user) reads it.
    expect(secrets.loadOrCreate(f, machineCodec()).secrets).toEqual(a.secrets);
  }, 30000);
});
