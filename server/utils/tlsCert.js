'use strict';
/**
 * TLS certificate loader / generator for LAN HTTPS.
 *
 * Called at server startup when SERVER_USE_HTTPS=true. Returns options for
 * https.createServer(), or null (caller falls back to HTTP with a warning).
 *
 * Resolution order:
 *   1. TLS_CERT_FILE + TLS_KEY_FILE env vars — existing PEM files (company
 *      CA, Let's Encrypt …).
 *   2. <TLS_DIR>/cert.pem + key.pem (TLS_DIR defaults to <repo>/tls) — a
 *      certificate placed there, or one generated earlier.
 *   3. Generate in pure JavaScript (node-forge; engineering audit F-INF-02 —
 *      shop PCs usually have no openssl):
 *        • a local CA (ca.pem / ca-key.pem), valid 10 years, made once;
 *        • a server ("leaf") certificate signed by it, valid 800 days (Apple
 *          rejects longer server certificates), with this PC's hostname and
 *          every LAN IP in its Subject Alternative Names.
 *      Tills pin the CA's fingerprint, so renewing the leaf (when it is near
 *      expiry or the PC's IP changed) does not break pairing.
 *   4. Return null.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const CA_YEARS = 10;
const LEAF_DAYS = 800;
const RENEW_BEFORE_DAYS = 30;

function getTlsDir() {
  return process.env.TLS_DIR || path.resolve(__dirname, '..', '..', 'tls');
}

function lanIps() {
  const ips = new Set(['127.0.0.1']);
  for (const iface of Object.values(os.networkInterfaces())) {
    for (const a of iface || []) {
      if (a.family === 'IPv4' && !a.internal) ips.add(a.address);
    }
  }
  if (process.env.SERVER_IP) {
    for (const ip of process.env.SERVER_IP.split(',').map((s) => s.trim()).filter(Boolean)) ips.add(ip);
  }
  return [...ips];
}

function dnsNames() {
  const names = new Set(['localhost']);
  const h = os.hostname();
  if (/^[a-zA-Z0-9-]{1,63}$/.test(h)) {
    names.add(h);
    names.add(h.toLowerCase());
  }
  return [...names];
}

const forge = () => require('node-forge');

function serial() {
  // Positive 16-byte serial (leading nibble < 8).
  const b = crypto.randomBytes(16);
  b[0] &= 0x7f;
  return b.toString('hex');
}

function generateCa() {
  const f = forge();
  const keys = f.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const cert = f.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  cert.validity.notAfter = new Date(now.getTime() + CA_YEARS * 365 * 24 * 3600 * 1000);
  const attrs = [
    { name: 'commonName', value: `Bytecra POS Local CA (${os.hostname().slice(0, 30)})` },
    { name: 'organizationName', value: 'Bytecra POS' },
    { name: 'countryName', value: 'AE' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, f.md.sha256.create());
  return {
    certPem: f.pki.certificateToPem(cert),
    keyPem: f.pki.privateKeyToPem(keys.privateKey),
  };
}

function generateLeaf(caCertPem, caKeyPem, { ips = lanIps(), names = dnsNames() } = {}) {
  const f = forge();
  const caCert = f.pki.certificateFromPem(caCertPem);
  const caKey = f.pki.privateKeyFromPem(caKeyPem);
  const keys = f.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const cert = f.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  cert.validity.notAfter = new Date(now.getTime() + LEAF_DAYS * 24 * 3600 * 1000);
  cert.setSubject([
    { name: 'commonName', value: names[1] || 'bytecra-pos-server' },
    { name: 'organizationName', value: 'Bytecra POS' },
  ]);
  cert.setIssuer(caCert.subject.attributes);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    {
      name: 'subjectAltName',
      altNames: [
        ...names.map((value) => ({ type: 2, value })),
        ...ips.map((ip) => ({ type: 7, ip })),
      ],
    },
    { name: 'subjectKeyIdentifier' },
    { name: 'authorityKeyIdentifier', keyIdentifier: caCert.generateSubjectKeyIdentifier().getBytes() },
  ]);
  cert.sign(caKey, f.md.sha256.create());
  return {
    certPem: f.pki.certificateToPem(cert),
    keyPem: f.pki.privateKeyToPem(keys.privateKey),
  };
}

function fingerprint256(pem) {
  return new crypto.X509Certificate(pem).fingerprint256;
}

// Does the leaf on disk still fit: not near expiry, issued by our CA, and
// covering every current IP?
function leafNeedsRenewal(leafPem, caPem, ips = lanIps()) {
  try {
    const leaf = new crypto.X509Certificate(leafPem);
    const ca = new crypto.X509Certificate(caPem);
    if (!leaf.checkIssued(ca) || !leaf.verify(ca.publicKey)) return true;
    const left = new Date(leaf.validTo).getTime() - Date.now();
    if (left < RENEW_BEFORE_DAYS * 24 * 3600 * 1000) return true;
    const san = leaf.subjectAltName || '';
    return ips.some((ip) => !san.includes(`IP Address:${ip}`));
  } catch (_e) {
    return true;
  }
}

/**
 * Make sure <dir> holds a local CA + a current leaf signed by it.
 * Leaves alone a cert.pem that was not made by this module (no ca.pem).
 * @returns {boolean} true when a usable cert.pem/key.pem exist afterwards
 */
function ensureGenerated(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const caPath = path.join(dir, 'ca.pem');
    const caKeyPath = path.join(dir, 'ca-key.pem');
    const certPath = path.join(dir, 'cert.pem');
    const keyPath = path.join(dir, 'key.pem');
    const haveCert = fs.existsSync(certPath) && fs.existsSync(keyPath);
    const haveCa = fs.existsSync(caPath) && fs.existsSync(caKeyPath);

    if (haveCert && !haveCa) return true; // operator-supplied certificate

    if (!haveCa) {
      const ca = generateCa();
      fs.writeFileSync(caKeyPath, ca.keyPem, { mode: 0o600 });
      fs.writeFileSync(caPath, ca.certPem);
      console.log(`[tls] local certificate authority created in ${dir}`);
    }
    const caPem = fs.readFileSync(caPath, 'utf8');
    const leafPem = haveCert ? fs.readFileSync(certPath, 'utf8') : null;
    if (!leafPem || leafNeedsRenewal(leafPem.split(/(?=-----BEGIN CERTIFICATE-----)/)[0], caPem)) {
      const leaf = generateLeaf(caPem, fs.readFileSync(caKeyPath, 'utf8'));
      fs.writeFileSync(keyPath, leaf.keyPem, { mode: 0o600 });
      // Full chain: leaf then CA, so clients can see (and pin) the CA.
      fs.writeFileSync(certPath, leaf.certPem + caPem);
      console.log(`[tls] server certificate issued for ${lanIps().join(', ')}`);
    }
    return true;
  } catch (err) {
    console.warn('[tls] certificate generation failed:', err.message);
    return false;
  }
}

/** Fingerprint of the local CA, for till pairing (null if none). */
function caFingerprint(dir = getTlsDir()) {
  const caPath = path.join(dir, 'ca.pem');
  if (!fs.existsSync(caPath)) return null;
  try { return fingerprint256(fs.readFileSync(caPath, 'utf8')); } catch (_e) { return null; }
}

/**
 * Load TLS options for https.createServer().
 * @returns {{ cert: Buffer, key: Buffer } | null}
 */
function loadTlsOptions() {
  if (process.env.SERVER_USE_HTTPS !== 'true') return null;

  const envCert = process.env.TLS_CERT_FILE;
  const envKey = process.env.TLS_KEY_FILE;
  if (envCert || envKey) {
    if (envCert && envKey && fs.existsSync(envCert) && fs.existsSync(envKey)) {
      try {
        console.log('[tls] loading certificate from TLS_CERT_FILE / TLS_KEY_FILE');
        return { cert: fs.readFileSync(envCert), key: fs.readFileSync(envKey) };
      } catch (err) {
        console.warn('[tls] failed to read TLS_CERT_FILE / TLS_KEY_FILE:', err.message);
      }
    } else {
      console.warn('[tls] TLS_CERT_FILE / TLS_KEY_FILE set but one or both files are missing — trying default location');
    }
  }

  const dir = getTlsDir();
  if (!ensureGenerated(dir)) return null;
  try {
    console.log(`[tls] loading certificate from ${dir}`);
    return {
      cert: fs.readFileSync(path.join(dir, 'cert.pem')),
      key: fs.readFileSync(path.join(dir, 'key.pem')),
    };
  } catch (err) {
    console.warn('[tls] failed to read cert.pem / key.pem:', err.message);
    return null;
  }
}

module.exports = {
  loadTlsOptions,
  ensureGenerated,
  generateCa,
  generateLeaf,
  leafNeedsRenewal,
  caFingerprint,
  fingerprint256,
  lanIps,
  getTlsDir,
};
