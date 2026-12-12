'use strict';

// Desktop front door (replaces the Caddy container on an Electron install).
// With MAHALI_SERVE_WEB=1, Express serves the whole POS on one HTTPS
// address: /api, /files and /socket.io are its own, everything else is
// passed to the Next.js server listening on loopback (WEB_INTERNAL_URL).
// Docker installs leave MAHALI_SERVE_WEB unset and keep Caddy.

const http = require('http');

const OWN_PATHS = /^\/(api|files|socket\.io)(\/|$|\?)/;

// Hop-by-hop headers are never forwarded (RFC 7230 §6.1).
const HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function webServingEnabled(env = process.env) {
  return env.MAHALI_SERVE_WEB === '1';
}

function createWebProxy({ target = process.env.WEB_INTERNAL_URL || 'http://127.0.0.1:3001', agent } = {}) {
  const t = new URL(target);
  const keepAlive = agent || new http.Agent({ keepAlive: true, maxSockets: 64 });

  return function webProxy(req, res, next) {
    if (OWN_PATHS.test(req.url)) return next();

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP.has(k.toLowerCase())) headers[k] = v;
    }
    // The browser's own X-Forwarded-* are dropped: only what this server saw
    // reaches Next (its forwarded-for.cjs trusts loopback).
    headers['x-forwarded-for'] = req.socket.remoteAddress || '';
    headers['x-forwarded-proto'] = req.socket.encrypted ? 'https' : 'http';
    headers['x-forwarded-host'] = req.headers.host || '';
    headers.host = t.host;

    const upstream = http.request({
      protocol: t.protocol,
      hostname: t.hostname,
      port: t.port,
      method: req.method,
      path: req.url,
      headers,
      agent: keepAlive,
    }, (up) => {
      const out = {};
      for (const [k, v] of Object.entries(up.headers)) {
        if (!HOP.has(k.toLowerCase())) out[k] = v;
      }
      res.writeHead(up.statusCode || 502, out);
      up.pipe(res);
    });

    upstream.on('error', (err) => {
      if (res.headersSent) { res.destroy(err); return; }
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'retry-after': '5' });
      res.end('<!doctype html><meta http-equiv="refresh" content="5"><title>Starting…</title>'
        + '<p style="font-family:sans-serif">The POS is starting. This page will reload in a moment.</p>');
    });
    req.on('aborted', () => upstream.destroy());
    req.pipe(upstream);
  };
}

// Plain HTTP :80 → https:// on the same host (desktop installs only).
function startHttpRedirect(port, httpsPort) {
  const server = http.createServer((req, res) => {
    const host = String(req.headers.host || '127.0.0.1').replace(/:\d+$/, '');
    if (!/^[a-zA-Z0-9.\-[\]:]+$/.test(host)) { res.writeHead(400); res.end(); return; }
    const p = Number(httpsPort) === 443 ? '' : `:${httpsPort}`;
    res.writeHead(301, { location: `https://${host}${p}${req.url}` });
    res.end();
  });
  server.on('error', (err) => {
    console.warn(`[web] HTTP redirect on :${port} not started: ${err.message}`);
  });
  server.listen(port, '0.0.0.0');
  return server;
}

module.exports = { createWebProxy, webServingEnabled, startHttpRedirect, OWN_PATHS };
