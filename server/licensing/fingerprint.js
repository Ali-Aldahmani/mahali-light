'use strict';

// Machine fingerprint (design §8.3): three hashed parts — Windows
// MachineGuid, motherboard UUID, system disk serial. A license stays valid
// while 2 of the 3 still match, so one hardware change doesn't lock a shop
// out. Only hashes leave the PC (in the request code), never raw serials.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');

const SALT = 'bytecra-pos-fp-v1';
const h = (v) => (v ? crypto.createHash('sha256').update(`${SALT}:${String(v).trim().toUpperCase()}`).digest('hex').slice(0, 32) : null);

// Values some vendors put in place of a real serial / UUID.
const JUNK = /^(|0+|F+|None|To be filled by O\.E\.M\.|Default string|System Serial Number|03000200-0400-0500-0006-000700080009|00000000-0000-0000-0000-000000000000|FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF)$/i;
const real = (v) => (v && !JUNK.test(String(v).trim()) ? String(v).trim() : null);

function run(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 20000 }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });
}

async function windowsParts() {
  const ps = [
    '$ErrorActionPreference="SilentlyContinue"',
    '$g=(Get-ItemProperty "HKLM:\\SOFTWARE\\Microsoft\\Cryptography").MachineGuid',
    '$u=(Get-CimInstance Win32_ComputerSystemProduct).UUID',
    '$d=$null; try { $d=(Get-Partition -DriveLetter ($env:SystemDrive.Substring(0,1)) | Get-Disk).SerialNumber } catch {}',
    'if (-not $d) { $d=(Get-CimInstance Win32_DiskDrive | Sort-Object Index | Select-Object -First 1).SerialNumber }',
    '[pscustomobject]@{g=$g;u=$u;d=$d} | ConvertTo-Json -Compress',
  ].join('; ');
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
  try {
    const j = JSON.parse(out.trim());
    return [real(j.g), real(j.u), real(j.d)];
  } catch (_e) {
    return [null, null, null];
  }
}

function linuxParts() {
  const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch (_e) { return null; } };
  return [read('/etc/machine-id'), read('/sys/class/dmi/id/product_uuid'), read('/sys/class/dmi/id/board_serial')];
}

let cached = null;

/** @returns {Promise<string[]>} three hashed parts (null where unavailable) */
async function getFingerprint() {
  if (cached) return cached;
  const raw = process.platform === 'win32' ? await windowsParts() : linuxParts();
  // Never return all-null: fall back to the hostname for the first part so
  // a PC that hides everything still gets a stable (if weaker) identity.
  if (!raw.some(Boolean)) raw[0] = `host:${os.hostname()}`;
  cached = raw.map(h);
  return cached;
}

module.exports = { getFingerprint, hashPart: h, _reset: () => { cached = null; } };
