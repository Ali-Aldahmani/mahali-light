import { describe, expect, it } from 'vitest';
import { licenseMessage, type LicenseStatus } from './licenseService';

const s = (over: Partial<LicenseStatus>): LicenseStatus => ({
  required: true, state: 'valid', writable: true, plan: 'long', expiresAt: null,
  updatesUntil: null, daysLeft: 100, graceDaysLeft: null, warn: false, ...over,
});

describe('licenseMessage', () => {
  it('says nothing for Docker installs or a healthy license', () => {
    expect(licenseMessage(s({ required: false, state: 'missing' }))).toBeNull();
    expect(licenseMessage(s({}))).toBeNull();
    expect(licenseMessage(null)).toBeNull();
  });
  it('warns before the end and during grace', () => {
    expect(licenseMessage(s({ warn: true, daysLeft: 1 }))).toEqual({ tone: 'warn', text: expect.stringContaining('1 day.') });
    expect(licenseMessage(s({ state: 'grace', graceDaysLeft: 3, warn: true }))?.tone).toBe('warn');
  });
  it('explains that records stay available when writes are paused', () => {
    expect(licenseMessage(s({ state: 'expired', writable: false }))?.text).toMatch(/reports, reprints and backups still work/);
    expect(licenseMessage(s({ state: 'missing', writable: false }))?.tone).toBe('error');
    expect(licenseMessage(s({ state: 'wrong_machine', writable: false }))?.text).toMatch(/different computer/);
  });
});
