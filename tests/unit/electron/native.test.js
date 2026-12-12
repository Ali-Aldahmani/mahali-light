import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const h = require('../../../electron/lib/nativeHelpers');
const { validatePatch } = require('../../../electron/lib/config');
const { findBrowser } = require('../../../server/utils/browserPath');

const till = { mode: 'client', serverHost: '192.168.1.20', serverPort: 443 };

describe('desktop native helpers', () => {
  it('only lets the main process fetch /api URLs on the POS server', () => {
    expect(h.apiUrl(till, '/api/invoices/1/pdf')).toBe('https://192.168.1.20/api/invoices/1/pdf');
    expect(h.apiUrl(till, 'https://192.168.1.20/api/backup/jobs/x/download')).toContain('/api/backup/');
    expect(() => h.apiUrl(till, 'https://evil.example/api/x')).toThrow(/not allowed/);
    expect(() => h.apiUrl(till, '/files/../etc')).toThrow(/not allowed/);
    expect(() => h.apiUrl({ mode: 'client' }, '/api/x')).toThrow(/Not connected/);
  });

  it('maps the web print settings onto validated config', () => {
    const patch = h.toConfigPatch({ thermalPrinter: 'XP-80C', thermalWidth: 58, printCopies: 2, silentPrint: false });
    expect(() => validatePatch(patch)).not.toThrow();
    expect(patch.printers).toEqual({ thermal: 'XP-80C', thermalWidth: 58, copies: 2, silentPrint: false });
    expect(() => validatePatch(h.toConfigPatch({ printCopies: 50 }))).toThrow();
    expect(h.SAFE_NAME('../../x<>.pdf', 'd.pdf')).toBe('.._.._x_.pdf');
    expect(h.ID_RE.test('2f1c-9a')).toBe(true);
    expect(h.ID_RE.test('1/../2')).toBe(false);
    expect(h.authHeaders('a\r\nX-Evil: 1')).toEqual({ Authorization: 'Bearer aX-Evil: 1' });
  });
});

describe('PDF browser (no bundled Chromium on desktop)', () => {
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const env = { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files' };
  it('uses Edge on a Windows desktop install', () => {
    expect(findBrowser({ env: { ...env, MAHALI_DESKTOP: '1' }, platform: 'win32', exists: (p) => p === edge })).toBe(edge);
  });
  it('keeps an explicit override and Puppeteer\'s own browser in development', () => {
    expect(findBrowser({ env: { PUPPETEER_EXECUTABLE_PATH: '/usr/bin/chromium' }, platform: 'linux' })).toBe('/usr/bin/chromium');
    expect(findBrowser({ env, platform: 'win32', exists: () => true })).toBeNull();
    expect(findBrowser({ env: { ...env, MAHALI_DESKTOP: '1' }, platform: 'win32', exists: () => false })).toBeNull();
  });
});
