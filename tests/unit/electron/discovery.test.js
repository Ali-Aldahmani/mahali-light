/**
 * Tills find the server PC without typing an IP (electron/lib/discovery.js):
 * UDP request/answer, a short pairing code, and following a paired server to
 * a new address only when its pinned fingerprint matches.
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const d = require('../../../electron/lib/discovery');

const FP_A = Array.from({ length: 32 }, (_, i) => (i * 7 % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');
const FP_B = Array.from({ length: 32 }, (_, i) => (i * 11 % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');
const freePort = () => 42000 + Math.floor(Math.random() * 2000);

describe('till discovery', () => {
  it('derives a stable six-digit pairing code from the fingerprint', () => {
    expect(d.pairingCode(FP_A)).toMatch(/^\d{3} \d{3}$/);
    expect(d.pairingCode(FP_A)).toBe(d.pairingCode(FP_A.toLowerCase()));
    expect(d.pairingCode(FP_A)).not.toBe(d.pairingCode(FP_B));
    expect(d.pairingCode(null)).toBeNull();
  });

  it('broadcasts to each local network and the global address', () => {
    const list = d.broadcastAddresses({
      eth: [{ family: 'IPv4', internal: false, address: '192.168.1.50', netmask: '255.255.255.0' }],
      wifi: [{ family: 'IPv4', internal: false, address: '10.0.5.9', netmask: '255.255.0.0' }],
      lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1', netmask: '255.0.0.0' }],
      v6: [{ family: 'IPv6', internal: false, address: 'fe80::1', netmask: 'ffff::' }],
    });
    expect(list.sort()).toEqual(['10.0.255.255', '192.168.1.255', '255.255.255.255']);
  });

  it('ignores answers that are not a Bytecra POS server', () => {
    const r = { address: '192.168.1.50' };
    expect(d.parseAnswer('not json', r)).toBeNull();
    expect(d.parseAnswer(JSON.stringify({ app: 'other', v: 1, port: 443, fingerprint: FP_A }), r)).toBeNull();
    expect(d.parseAnswer(JSON.stringify({ app: 'bytecra-pos', v: 1, port: 443, fingerprint: 'AB:CD' }), r)).toBeNull();
    expect(d.parseAnswer(JSON.stringify({ app: 'bytecra-pos', v: 1, port: 99999, fingerprint: FP_A }), r)).toBeNull();
    expect(d.parseAnswer(JSON.stringify({ app: 'bytecra-pos', v: 1, port: 8443, fingerprint: FP_A, name: 'SHOP-PC' }), r))
      .toMatchObject({ host: '192.168.1.50', port: 8443, name: 'SHOP-PC', fingerprint: FP_A, code: d.pairingCode(FP_A) });
  });

  it('finds a running server over UDP and follows only the pinned one', async () => {
    const port = freePort();
    const server = d.startResponder({ port, name: 'SHOP-PC', getInfo: () => ({ port: 8443, fingerprint: FP_A }) });
    try {
      await new Promise((r) => setTimeout(r, 100));
      const opts = { port, targets: ['127.0.0.1'], timeoutMs: 700 };
      const list = await d.search(opts);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ host: '127.0.0.1', port: 8443, name: 'SHOP-PC', fingerprint: FP_A });
      expect(await d.relocate(FP_A, opts)).toMatchObject({ host: '127.0.0.1', port: 8443 });
      expect(await d.relocate(FP_B, opts)).toBeNull(); // another PC cannot take over
    } finally {
      await server.close();
    }
  });

  it('a server not ready yet (no certificate) stays silent', async () => {
    const port = freePort();
    const server = d.startResponder({ port, getInfo: () => ({ port: 443, fingerprint: null }) });
    try {
      await new Promise((r) => setTimeout(r, 100));
      expect(await d.search({ port, targets: ['127.0.0.1'], timeoutMs: 500 })).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
