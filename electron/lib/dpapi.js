'use strict';

// Encryption for the server-mode secrets file (C:\ProgramData\BytecraPOS).
//
// Windows DPAPI in LocalMachine scope: bound to this PC, not to a Windows
// user. Electron's safeStorage was the first choice, but its key lives in the
// signed-in user's Chromium profile — a different Windows user, or a reset
// profile, could no longer decrypt the secrets and the shop's server would
// not start. Machine scope keeps working for any user on the PC; the file's
// folder permissions keep other PCs and non-admin processes out, and a copy
// of the file is useless on another PC.
//
// Other platforms (development only): base64 in a 0600 file.

const { execFileSync } = require('child_process');

const MAGIC = Buffer.from('BPS1');

function ps(script, input) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input,
    windowsHide: true,
    timeout: 30000,
    maxBuffer: 1024 * 1024,
  }).toString().trim();
}

const PROTECT = 'Add-Type -AssemblyName System.Security; $in=[Console]::In.ReadToEnd().Trim(); '
  + '$b=[Convert]::FromBase64String($in); '
  + '$o=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::LocalMachine); '
  + '[Convert]::ToBase64String($o)';
const UNPROTECT = PROTECT.replace('::Protect(', '::Unprotect(');

function machineCodec({ platform = process.platform } = {}) {
  if (platform !== 'win32') {
    return {
      encrypt: (s) => Buffer.concat([MAGIC, Buffer.from(Buffer.from(s, 'utf8').toString('base64'))]),
      decrypt: (b) => Buffer.from(b.subarray(MAGIC.length).toString(), 'base64').toString('utf8'),
    };
  }
  return {
    encrypt: (s) => Buffer.concat([MAGIC, Buffer.from(ps(PROTECT, Buffer.from(s, 'utf8').toString('base64')), 'base64')]),
    decrypt: (b) => {
      if (!b.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Secrets file has an unknown format');
      return Buffer.from(ps(UNPROTECT, b.subarray(MAGIC.length).toString('base64')), 'base64').toString('utf8');
    },
  };
}

module.exports = { machineCodec };
