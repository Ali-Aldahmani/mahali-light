'use strict';

// Where a desktop install keeps everything that must survive an update:
// C:\ProgramData\BytecraPOS on Windows. Never inside the install folder,
// which the installer replaces on every update. BYTECRA_DATA_DIR overrides
// it (tests, portable runs).

const path = require('path');
const fs = require('fs');

function dataRoot(env = process.env) {
  if (env.BYTECRA_DATA_DIR) return path.resolve(env.BYTECRA_DATA_DIR);
  if (process.platform === 'win32') {
    return path.join(env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData', 'BytecraPOS');
  }
  return path.join(require('os').homedir(), '.bytecrapos');
}

function dataPaths(root = dataRoot()) {
  return {
    root,
    config: path.join(root, 'config.json'),
    secrets: path.join(root, 'secrets.bin'),
    license: path.join(root, 'license.json'),
    pgdata: path.join(root, 'pgdata'),
    logs: path.join(root, 'logs'),
    uploads: path.join(root, 'uploads'),
    tls: path.join(root, 'tls'),
    backups: path.join(root, 'backups'),
    updates: path.join(root, 'updates'),
  };
}

function ensureDirs(p) {
  for (const key of ['root', 'logs', 'uploads', 'tls', 'backups', 'updates']) {
    fs.mkdirSync(p[key], { recursive: true });
  }
  return p;
}

module.exports = { dataRoot, dataPaths, ensureDirs };
