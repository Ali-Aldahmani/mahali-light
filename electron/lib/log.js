'use strict';

// Desktop log files (C:\ProgramData\BytecraPOS\logs). Each file rotates at
// 5 MB, keeping 5 old copies, so a long-running server PC never fills its disk.

const fs = require('fs');
const path = require('path');

const MAX_BYTES = 5 * 1024 * 1024;
const KEEP = 5;
let dir = null;

function init(logDir) {
  dir = logDir;
  fs.mkdirSync(dir, { recursive: true });
}

function rotate(file) {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size < MAX_BYTES) return;
    for (let i = KEEP - 1; i >= 1; i -= 1) {
      const from = `${file}.${i}`;
      if (fs.existsSync(from)) fs.renameSync(from, `${file}.${i + 1}`);
    }
    fs.renameSync(file, `${file}.1`);
  } catch (_e) { /* logging must never throw */ }
}

function writer(name) {
  const file = path.join(dir || '.', `${name}.log`);
  let n = 0;
  return (chunk) => {
    try {
      if (n++ % 200 === 0) rotate(file);
      fs.appendFileSync(file, chunk);
    } catch (_e) { /* ignore */ }
  };
}

let mainWrite = null;
function line(level, args) {
  if (!mainWrite) mainWrite = writer('desktop');
  const text = args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  mainWrite(`${new Date().toISOString()} ${level} ${text}\n`);
  (level === 'ERROR' ? console.error : console.log)(`[desktop] ${text}`);
}

module.exports = {
  init,
  writer,
  rotate,
  info: (...a) => line('INFO', a),
  warn: (...a) => line('WARN', a),
  error: (...a) => line('ERROR', a),
};
