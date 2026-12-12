/**
 * Offline licensing (design §8): Ed25519-signed license codes, verified with
 * the public key only; 2-of-3 machine binding; expiry never locks records.
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const format = require('../../server/licensing/format');
const { hashPart } = require('../../server/licensing/fingerprint');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const fp = ['a'.repeat(32), 'b'.repeat(32), 'c'.repeat(32)];
const DAY = 86400000;
const base = { shop: 'Test Shop', installId: 'inst-1', fingerprint: fp, tills: 3 };

describe('license codes', () => {
  it('round-trips a request code and rejects a damaged one', () => {
    const code = format.makeRequestCode({ installId: 'inst-1', fingerprint: fp, hostname: 'SHOP-PC', appVersion: '1.13.0' });
    expect(code.startsWith('BPR1-')).toBe(true);
    expect(format.parseRequestCode(` ${code.slice(0, 20)}\n${code.slice(20)} `)).toMatchObject({ installId: 'inst-1', fingerprint: fp, hostname: 'SHOP-PC' });
    const bad = code.slice(0, -3) + (code.endsWith('A') ? 'B' : 'A') + code.slice(-2);
    expect(() => format.parseRequestCode(bad)).toThrow(/damaged|supported/);
    expect(() => format.parseRequestCode('hello')).toThrow(/Not a Bytecra/);
  });

  it('signs with the private key and verifies with the public key only', () => {
    const { code, payload } = format.sign({ ...base, plan: 'lifetime', updatesUntil: new Date(Date.now() + 365 * DAY).toISOString() }, privateKey);
    expect(format.verify(code, publicKey)).toEqual(payload);
  });

  it('rejects a changed license, a forged one and a lifetime with expiry', () => {
    const { code } = format.sign({ ...base, plan: 'long', expiresAt: new Date(Date.now() + DAY).toISOString() }, privateKey);
    const [data, sig] = code.slice(5).split('.');
    const p = JSON.parse(Buffer.from(data, 'base64url'));
    p.expiresAt = '2099-01-01T00:00:00.000Z';
    const tampered = `BPL1-${Buffer.from(format.canonicalPayload(p)).toString('base64url')}.${sig}`;
    expect(() => format.verify(tampered, publicKey)).toThrow(/not genuine/);

    const other = crypto.generateKeyPairSync('ed25519');
    const { code: forged } = format.sign({ ...base, plan: 'lifetime' }, other.privateKey);
    expect(() => format.verify(forged, publicKey)).toThrow(/not genuine/);

    expect(() => format.sign({ ...base, plan: 'lifetime', expiresAt: '2030-01-01' }, privateKey)).toThrow(/no expiry/);
    expect(() => format.sign({ ...base, plan: 'short' }, privateKey)).toThrow(/expiry/);
    expect(() => format.sign({ ...base, plan: 'gold' }, privateKey)).toThrow(/plan/);
  });

  it('binds to the machine: any 2 of the 3 parts must match', () => {
    expect(format.fingerprintMatches(fp, fp)).toBe(true);
    expect(format.fingerprintMatches(fp, [fp[0], fp[1], 'x'])).toBe(true); // new disk
    expect(format.fingerprintMatches(fp, ['x', fp[1], fp[2]])).toBe(true); // Windows reinstall
    expect(format.fingerprintMatches(fp, ['x', 'y', fp[2]])).toBe(false);
    expect(format.fingerprintMatches([null, null, 'c'], [null, null, 'c'])).toBe(false); // nulls never match
  });

  it('evaluates expiry: warn, grace, then block writes (never reads)', () => {
    const now = new Date('2027-06-01T00:00:00Z');
    const lic = (days) => ({ ...base, plan: 'long', expiresAt: new Date(now.getTime() + days * DAY).toISOString() });
    const ev = (p) => format.evaluate({ payload: p, currentFingerprint: fp, now });
    expect(ev(lic(100))).toMatchObject({ state: 'valid', writable: true, warn: false });
    expect(ev(lic(10))).toMatchObject({ state: 'valid', writable: true, warn: true });
    expect(ev(lic(-3))).toMatchObject({ state: 'grace', writable: true, warn: true });
    expect(ev(lic(-30))).toMatchObject({ state: 'expired', writable: false });
    expect(ev({ ...base, plan: 'lifetime', expiresAt: null })).toMatchObject({ state: 'valid', writable: true, daysLeft: null });
    expect(format.evaluate({ payload: lic(100), currentFingerprint: ['x', 'y', 'z'], now })).toMatchObject({ state: 'wrong_machine', writable: false });
    expect(format.evaluate({ payload: null, currentFingerprint: fp })).toMatchObject({ state: 'missing', writable: false });
    expect(format.evaluate({ error: 'bad', currentFingerprint: fp })).toMatchObject({ state: 'invalid', writable: false });
  });

  it('lifetime licenses get updates only until updatesUntil', () => {
    const p = { plan: 'lifetime', expiresAt: null, updatesUntil: '2027-01-01T00:00:00Z' };
    expect(format.updatesAllowed(p, '2026-12-01')).toBe(true);
    expect(format.updatesAllowed(p, '2027-03-01')).toBe(false);
  });

  it('hashes machine parts and ignores vendor junk values case-insensitively', () => {
    expect(hashPart('ABC-123')).toBe(hashPart(' abc-123 '));
    expect(hashPart('ABC-123')).toHaveLength(32);
    expect(hashPart(null)).toBeNull();
  });
});
