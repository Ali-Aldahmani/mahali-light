/**
 * F-INF-02: certificates are generated in pure JS (no openssl on shop PCs):
 * a local CA + an 800-day leaf for this PC's IPs. Tills pin the CA.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const tls = require('../../server/utils/tlsCert');
const pin = require('../../electron/lib/certPin');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btls-'));
const saved = { SERVER_USE_HTTPS: process.env.SERVER_USE_HTTPS, TLS_DIR: process.env.TLS_DIR };
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('pure-JS certificates', () => {
  it('creates a CA and a leaf chain that a client trusting the CA accepts', async () => {
    process.env.SERVER_USE_HTTPS = 'true';
    process.env.TLS_DIR = dir;
    const opts = tls.loadTlsOptions();
    expect(opts).not.toBeNull();
    for (const f of ['ca.pem', 'ca-key.pem', 'cert.pem', 'key.pem']) expect(fs.existsSync(path.join(dir, f))).toBe(true);

    const caPem = fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8');
    const leaf = new crypto.X509Certificate(opts.cert.toString().split(/(?=-----BEGIN CERTIFICATE-----)/)[0]);
    expect(leaf.subjectAltName).toContain('IP Address:127.0.0.1');
    const days = (new Date(leaf.validTo) - Date.now()) / 86400000;
    expect(days).toBeGreaterThan(790);
    expect(days).toBeLessThan(826);

    const server = https.createServer(opts, (_q, r) => r.end('ok'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const body = await new Promise((resolve, reject) => {
        https.get({ host: '127.0.0.1', port: server.address().port, path: '/', ca: caPem }, (res) => {
          let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve(b));
        }).on('error', reject);
      });
      expect(body).toBe('ok');
    } finally {
      server.close();
    }
  }, 30000);

  it('keeps the CA and leaf on restart, renews a leaf missing an IP', () => {
    const caBefore = fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8');
    const leafBefore = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8');
    tls.ensureGenerated(dir);
    expect(fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8')).toBe(leafBefore);
    const leafOnly = leafBefore.split(/(?=-----BEGIN CERTIFICATE-----)/)[0];
    expect(tls.leafNeedsRenewal(leafOnly, caBefore)).toBe(false);
    expect(tls.leafNeedsRenewal(leafOnly, caBefore, ['127.0.0.1', '10.9.8.7'])).toBe(true);
  }, 30000);

  it('leaves an operator-supplied certificate alone', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'btls2-'));
    fs.writeFileSync(path.join(d, 'cert.pem'), 'X');
    fs.writeFileSync(path.join(d, 'key.pem'), 'Y');
    expect(tls.ensureGenerated(d)).toBe(true);
    expect(fs.existsSync(path.join(d, 'ca.pem'))).toBe(false);
  });
});

describe('till certificate pinning', () => {
  it('accepts only a chain containing the pinned CA, for the server host', () => {
    const caPem = fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8');
    const fp = pin.fingerprintOfPem(caPem);
    expect(fp).toBe(tls.caFingerprint(dir));
    const leafPem = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8').split(/(?=-----BEGIN CERTIFICATE-----)/)[0];
    const chain = { data: leafPem, issuerCert: { data: caPem } };
    const cfg = { serverHost: '192.168.1.20', pinnedCaFingerprint: fp };
    expect(pin.verifyDecision({ hostname: '192.168.1.20', certificate: chain }, cfg)).toBe(0);
    expect(pin.verifyDecision({ hostname: '192.168.1.20', certificate: { data: leafPem } }, { ...cfg, pinnedCaFingerprint: 'AA:'.repeat(31) + 'AA' })).toBe(-2);
    expect(pin.verifyDecision({ hostname: '192.168.1.20', certificate: chain }, { ...cfg, pinnedCaFingerprint: null })).toBe(-2);
    expect(pin.verifyDecision({ hostname: 'example.com', certificate: chain }, cfg)).toBe(-3);
  });
});
