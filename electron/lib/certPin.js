'use strict';

// Client (till) certificate pinning. The server generates a local CA
// (server/utils/tlsCert.js); on first connect the admin confirms the CA's
// SHA-256 fingerprint and the till stores it. From then on the till accepts
// a certificate only if:
//   • the request goes to the configured server host, and
//   • the chain presented by the server contains that pinned CA.
// Anything else falls back to Chromium's normal verification (so a public
// site with a real certificate still works; a MITM certificate does not).

const crypto = require('crypto');

function fingerprintOfPem(pem) {
  const b64 = String(pem)
    .replace(/-----BEGIN CERTIFICATE-----/, '')
    .replace(/-----END CERTIFICATE-----/, '')
    .replace(/\s+/g, '');
  const der = Buffer.from(b64, 'base64');
  return formatFingerprint(crypto.createHash('sha256').update(der).digest('hex'));
}

function formatFingerprint(hex) {
  return String(hex).replace(/[^a-fA-F0-9]/g, '').toUpperCase().match(/.{2}/g).join(':');
}

// Walk an Electron Certificate (has .data PEM and .issuerCert) chain.
function chainFingerprints(cert) {
  const out = [];
  let c = cert;
  let guard = 0;
  while (c && guard < 10) {
    if (c.data) out.push(fingerprintOfPem(c.data));
    if (!c.issuerCert || c.issuerCert === c) break;
    c = c.issuerCert;
    guard += 1;
  }
  return out;
}

/**
 * Decide a certificate-verify request.
 * @returns 0 = accept, -2 = reject, -3 = use Chromium's own verification
 */
function verifyDecision({ hostname, certificate }, { serverHost, pinnedCaFingerprint }) {
  if (!serverHost || hostname !== serverHost) return -3;
  if (!pinnedCaFingerprint) return -2; // server host but not paired yet
  const fps = chainFingerprints(certificate);
  return fps.includes(pinnedCaFingerprint) ? 0 : -2;
}

module.exports = { fingerprintOfPem, formatFingerprint, chainFingerprints, verifyDecision };
