'use strict';

// Till (client) mode: find the server, show its CA fingerprint for the admin
// to confirm against the server's tray ("Server address for tills…"), pin
// it, then load the POS from the server. See lib/certPin.js.

const tls = require('tls');
const https = require('https');
const config = require('./lib/config');

// Connect without trusting anything yet, and read the certificate chain the
// server presents. Returns the root (CA) fingerprint and the health result.
function probe(host, port = 443, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    if (!config.isHost(host)) { resolve({ ok: false, error: 'Enter a valid IP address or computer name.' }); return; }
    const socket = tls.connect({ host, port, servername: /^[\d.]+$/.test(host) ? undefined : host, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const chain = [];
      let c = socket.getPeerCertificate(true);
      let guard = 0;
      while (c && c.fingerprint256 && guard < 10) {
        chain.push({ fp: c.fingerprint256, subject: c.subject?.CN, ca: Boolean(c.ca) });
        if (!c.issuerCertificate || c.issuerCertificate === c) break;
        c = c.issuerCertificate;
        guard += 1;
      }
      socket.end();
      const root = [...chain].reverse().find((x) => x.ca) || chain[chain.length - 1];
      if (!root) { resolve({ ok: false, error: 'The server sent no certificate.' }); return; }
      resolve({ ok: true, caFingerprint: root.fp, caName: root.subject || '', chainLength: chain.length });
    });
    socket.on('timeout', () => { socket.destroy(); resolve({ ok: false, error: 'No answer from that address. Check the IP and that the server PC is on.' }); });
    socket.on('error', (err) => resolve({ ok: false, error: err.code === 'ECONNREFUSED' ? 'The server PC refused the connection — is Bytecra POS running there?' : err.message }));
  });
}

// Health check that only trusts the pinned CA.
function probeHealth(c, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    const req = https.get({
      host: c.serverHost,
      port: c.serverPort || 443,
      path: '/api/health',
      rejectUnauthorized: false,
      timeout: timeoutMs,
    }, (res) => {
      const sock = res.socket;
      let ok = false;
      let cert = sock.getPeerCertificate(true);
      let guard = 0;
      while (cert && cert.fingerprint256 && guard < 10) {
        if (cert.fingerprint256 === c.pinnedCaFingerprint) { ok = true; break; }
        if (!cert.issuerCertificate || cert.issuerCertificate === cert) break;
        cert = cert.issuerCertificate;
        guard += 1;
      }
      res.resume();
      resolve(ok && res.statusCode === 200);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

function registerIpc({ handle, P, onPaired }) {
  handle('client:probe', async (_e, { host, port }) => probe(String(host || '').trim(), Number(port) || 443));
  handle('client:pair', async (_e, { host, port, fingerprint }) => {
    const h = String(host || '').trim();
    const p = Number(port) || 443;
    // Re-probe: pin only what the server presents now, and only if it is
    // the fingerprint the admin saw and confirmed.
    const now = await probe(h, p);
    if (!now.ok) return now;
    if (now.caFingerprint !== fingerprint) return { ok: false, error: 'The server certificate changed. Check the address and try again.' };
    config.save(P.config, { mode: 'client', serverHost: h, serverPort: p, pinnedCaFingerprint: fingerprint });
    setTimeout(onPaired, 200);
    return { ok: true };
  });
  handle('client:retry', async () => { setTimeout(onPaired, 100); return { ok: true }; });
  handle('client:reset-pairing', async () => {
    config.save(P.config, { serverHost: null, pinnedCaFingerprint: null });
    setTimeout(onPaired, 100);
    return { ok: true };
  });
}

module.exports = { probe, probeHealth, registerIpc };
