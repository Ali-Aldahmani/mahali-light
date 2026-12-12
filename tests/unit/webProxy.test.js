import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import http from 'node:http';
import express from 'express';

const require = createRequire(import.meta.url);
const { createWebProxy, OWN_PATHS } = require('../../server/utils/webProxy');

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const get = (port, p, headers = {}) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => {
    let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers }));
  }).on('error', reject);
});

describe('desktop web proxy (MAHALI_SERVE_WEB)', () => {
  it('sends pages to Next and keeps /api, /files, /socket.io on Express', async () => {
    const seen = [];
    const next = http.createServer((req, res) => {
      seen.push({ url: req.url, xff: req.headers['x-forwarded-for'] });
      res.setHeader('x-from', 'next');
      res.end(`page ${req.url}`);
    });
    const nextPort = await listen(next);
    const app = express();
    app.use(createWebProxy({ target: `http://127.0.0.1:${nextPort}` }));
    app.get('/api/health', (_q, r) => r.json({ ok: true }));
    app.use((_q, r) => r.status(404).end('express 404'));
    const srv = http.createServer(app);
    const port = await listen(srv);
    try {
      const page = await get(port, '/pos?x=1', { 'x-forwarded-for': '6.6.6.6' });
      expect(page.body).toBe('page /pos?x=1');
      expect(page.headers['x-from']).toBe('next');
      expect(seen[0].xff).toBe('127.0.0.1'); // browser's own header dropped
      expect((await get(port, '/api/health')).body).toBe('{"ok":true}');
      expect((await get(port, '/files/x.png')).body).toBe('express 404');
      expect(OWN_PATHS.test('/socket.io/?EIO=4')).toBe(true);
      expect(OWN_PATHS.test('/apiary')).toBe(false);
    } finally {
      srv.close(); next.close();
    }
  });

  it('shows a self-refreshing "starting" page while Next is down', async () => {
    const app = express();
    app.use(createWebProxy({ target: 'http://127.0.0.1:1' }));
    const srv = http.createServer(app);
    const port = await listen(srv);
    try {
      const r = await get(port, '/login');
      expect(r.status).toBe(502);
      expect(r.body).toContain('starting');
    } finally {
      srv.close();
    }
  });
});
