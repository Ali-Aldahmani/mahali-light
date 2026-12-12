import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const safety = require('../../server/backup/archiveSafety');
const { ZipArchive } = require('archiver');
const zlib = require('node:zlib');

// Minimal stored (uncompressed) ZIP with names written exactly as given —
// archiver cleans '../' out of names, so it can't build a zip-slip file.
function rawZip(file, entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const n = Buffer.from(name);
    const data = Buffer.from(text);
    const crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data);
    centrals.push(ch, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...locals, cd, end]));
}

function makeZip(file, entries) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file);
    const z = new ZipArchive({ zlib: { level: 1 } });
    out.on('close', resolve);
    z.on('error', reject);
    z.pipe(out);
    for (const [name, data] of entries) z.append(data, { name });
    z.finalize();
  });
}

describe('archive safety (restore from an uploaded file)', () => {
  it('knows which entry names stay inside the restore folder', () => {
    for (const ok of ['a.txt', 'products/1/x.webp', 'a..b.txt']) expect(safety.isSafeRelative(ok)).toBe(true);
    for (const bad of ['../x', 'a/../../x', '..\\x', 'C:\\Windows\\x', 'C:x', '/etc/passwd', '\\\\server\\share', 'a\0b', '']) {
      expect(safety.isSafeRelative(bad)).toBe(false);
    }
  });

  it('refuses tar entries that are links, nested, unexpected or too many', () => {
    const f = (name, type = 'File', size = 1) => ({ name, type, size });
    expect(() => safety.checkTarEntries([f('x-db.dump')])).not.toThrow();
    expect(() => safety.checkTarEntries([f('x-db.dump', 'SymbolicLink')])).toThrow(/plain files/);
    expect(() => safety.checkTarEntries([f('sub/x-db.dump')])).toThrow(/Unsafe path/);
    expect(() => safety.checkTarEntries([f('evil.exe')])).toThrow(/Unexpected file/);
    expect(() => safety.checkTarEntries(Array.from({ length: 9 }, (_, i) => f(`${i}-db.dump`)))).toThrow(/unexpected files/);
    expect(() => safety.checkTarEntries([f('x-db.dump', 'File', safety.LIMITS.tarBytes + 1)])).toThrow(/larger/);
  });

  it('extracts a normal uploads zip and replaces the live folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-'));
    const zip = path.join(dir, 'u.zip');
    await makeZip(zip, [['products/1/a.webp', 'img'], ['b.txt', 'b']]);
    const live = path.join(dir, 'uploads');
    fs.mkdirSync(live);
    fs.writeFileSync(path.join(live, 'stale.txt'), 'x');
    await safety.replaceDirFromZip(zip, live);
    expect(fs.readFileSync(path.join(live, 'products/1/a.webp'), 'utf8')).toBe('img');
    expect(fs.existsSync(path.join(live, 'stale.txt'))).toBe(false);
    expect(fs.readdirSync(dir).sort()).toEqual(['u.zip', 'uploads']);
  });

  it('refuses a zip-slip uploads archive and leaves the live folder alone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-'));
    const zip = path.join(dir, 'evil.zip');
    rawZip(zip, [['ok.txt', 'fine'], ['../../escaped.txt', 'pwned']]);
    const live = path.join(dir, 'uploads');
    fs.mkdirSync(live);
    fs.writeFileSync(path.join(live, 'current.txt'), 'keep me');
    await expect(safety.replaceDirFromZip(zip, live)).rejects.toThrow(/Unsafe path/);
    expect(fs.readFileSync(path.join(live, 'current.txt'), 'utf8')).toBe('keep me');
    expect(fs.existsSync(path.join(dir, '..', 'escaped.txt'))).toBe(false);
    expect(fs.readdirSync(dir).sort()).toEqual(['evil.zip', 'uploads']);
  });
});
