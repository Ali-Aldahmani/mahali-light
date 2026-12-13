'use strict';

// Finding the server PC on the shop network without typing an IP address.
//
// The server answers a UDP broadcast ("is there a Bytecra POS server?") with
// its name, HTTPS port and CA fingerprint. A till broadcasts, lists what
// answered and pairs with one after the operator compares a short pairing
// code. A paired till also uses this to follow the server when the router
// gives it a new IP address: it only accepts an answer carrying the
// fingerprint it already pinned, so a different PC cannot take over.
//
// The answer contains nothing secret (the fingerprint is what any client
// sees during the TLS handshake). Trust still comes only from the pinned CA.

const crypto = require('crypto');
const os = require('os');

const DISCOVERY_PORT = 41730;
const REQUEST = Buffer.from('BYTECRA-POS-DISCOVER/1');
const FP_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

// Six digits a person can compare between two screens ("482 913"), derived
// from the CA fingerprint. The full fingerprint stays available under
// "details" for anyone who wants the strong check.
function pairingCode(fingerprint) {
  if (!fingerprint) return null;
  const h = crypto.createHash('sha256').update(String(fingerprint).toUpperCase()).digest();
  const n = h.readUInt32BE(0) % 1000000;
  const s = String(n).padStart(6, '0');
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}

// Directed broadcast addresses of this PC's IPv4 networks, plus the global one.
function broadcastAddresses(interfaces = os.networkInterfaces()) {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(interfaces)) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      if (ip.length !== 4 || mask.length !== 4) continue;
      out.add(ip.map((b, i) => (b & mask[i]) | (~mask[i] & 255)).join('.'));
    }
  }
  return [...out];
}

function parseAnswer(msg, rinfo) {
  let j;
  try { j = JSON.parse(String(msg)); } catch (_e) { return null; }
  if (!j || j.app !== 'bytecra-pos' || j.v !== 1) return null;
  if (!FP_RE.test(String(j.fingerprint || ''))) return null;
  const port = Number(j.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    host: rinfo.address,
    port,
    name: String(j.name || '').slice(0, 63) || rinfo.address,
    fingerprint: j.fingerprint,
    code: pairingCode(j.fingerprint),
  };
}

// Server side: answer discovery requests. getInfo() -> { port, fingerprint }
// is read per request, so a changed port or new certificate is picked up.
function startResponder({ getInfo, port = DISCOVERY_PORT, dgram = require('dgram'), name = os.hostname(), onError = () => {} } = {}) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('error', (err) => { onError(err); try { sock.close(); } catch (_e) { /* closed */ } });
  sock.on('message', (msg, rinfo) => {
    if (!REQUEST.equals(msg)) return;
    const info = getInfo() || {};
    if (!info.fingerprint || !info.port) return;
    const body = Buffer.from(JSON.stringify({ app: 'bytecra-pos', v: 1, name, port: info.port, fingerprint: info.fingerprint }));
    sock.send(body, rinfo.port, rinfo.address, () => {});
  });
  sock.bind(port);
  return { close: () => new Promise((r) => { try { sock.close(r); } catch (_e) { r(); } }) };
}

// Till side: broadcast and collect answers for timeoutMs. One entry per
// server (by fingerprint); a server with several network cards keeps the
// first address that answered.
function search({ timeoutMs = 1500, port = DISCOVERY_PORT, dgram = require('dgram'), targets = broadcastAddresses() } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { sock.close(); } catch (_e) { /* closed */ }
      resolve([...found.values()]);
    };
    sock.on('error', finish);
    sock.on('message', (msg, rinfo) => {
      const a = parseAnswer(msg, rinfo);
      if (a && !found.has(a.fingerprint)) found.set(a.fingerprint, a);
    });
    sock.bind(0, () => {
      try { sock.setBroadcast(true); } catch (_e) { /* not supported */ }
      for (const t of targets) sock.send(REQUEST, port, t, () => {});
    });
    setTimeout(finish, timeoutMs);
  });
}

// Paired till: where is OUR server now? Only an answer with the pinned
// fingerprint counts.
async function relocate(pinnedFingerprint, opts) {
  if (!pinnedFingerprint) return null;
  const list = await search(opts);
  return list.find((s) => s.fingerprint === pinnedFingerprint) || null;
}

module.exports = { DISCOVERY_PORT, REQUEST, pairingCode, broadcastAddresses, parseAnswer, startResponder, search, relocate };
