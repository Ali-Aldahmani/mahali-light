import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const config = require('../../../electron/lib/config');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bcfg-')), 'config.json');

describe('desktop config', () => {
  it('starts from defaults with no mode chosen', () => {
    const cfg = config.load(tmpFile());
    expect(cfg.mode).toBeNull();
    expect(cfg.printers.thermalWidth).toBe(80);
  });

  it('saves valid renderer patches and merges printers', () => {
    const f = tmpFile();
    config.save(f, { mode: 'client', serverHost: '192.168.1.10', printers: { thermal: 'EPSON TM-T20' } });
    const cfg = config.load(f);
    expect(cfg.mode).toBe('client');
    expect(cfg.serverHost).toBe('192.168.1.10');
    expect(cfg.printers.thermal).toBe('EPSON TM-T20');
    expect(cfg.printers.silentPrint).toBe(true);
  });

  it.each([
    [{ installId: 'x' }, /not allowed/],
    [{ mode: 'admin' }, /Invalid value for mode/],
    [{ serverHost: 'evil.com/path' }, /serverHost/],
    [{ serverHost: '999.1.1.1' }, /serverHost/],
    [{ serverPort: 70000 }, /serverPort/],
    [{ pinnedCaFingerprint: 'abc' }, /pinnedCaFingerprint/],
    [{ printers: { thermalWidth: 99 } }, /printers/],
    [{ printers: { unknown: 1 } }, /printers/],
    [[], /object/],
  ])('rejects %j', (patch, msg) => {
    expect(() => config.save(tmpFile(), patch)).toThrow(msg);
  });

  it('gives each install a stable identity', () => {
    const f = tmpFile();
    const a = config.ensureIdentity(f);
    const b = config.ensureIdentity(f);
    expect(a.installId).toMatch(/^[0-9a-f-]{36}$/);
    expect(b.installId).toBe(a.installId);
    expect(b.pcIdentifier).toBe(a.pcIdentifier);
  });

  it('survives a corrupt file', () => {
    const f = tmpFile();
    fs.writeFileSync(f, '{not json');
    expect(config.load(f).mode).toBeNull();
  });
});
