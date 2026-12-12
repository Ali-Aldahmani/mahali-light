#!/usr/bin/env node
'use strict';

// Build the Windows desktop installer (plan Phase 6).
//
//   node scripts/build-desktop.js [--dir] [--pg-dir "C:\Program Files\PostgreSQL\16"]
//                                 [--allow-unlicensed] [--no-protect] [--skip-web]
//
// 1. Checks: licensing public key present, PostgreSQL binaries in
//    vendor/postgres (or copied from --pg-dir), web build.
// 2. Stages a clean app tree in build-desktop/app (no tests, tools, docs or
//    web sources) and installs production dependencies there.
// 3. Protects the shipped code (design §8.5, see protect()): obfuscation +
//    Electron fuses. YOUR REPO STAYS PLAIN SOURCE; only the staged copy is
//    changed.
// 4. electron-builder → dist-desktop/ (NSIS installer, or --dir for an
//    unpacked app to smoke-test).
//
// Signing: set CSC_LINK + CSC_KEY_PASSWORD (code-signing certificate) or the
// installer is unsigned and SmartScreen will warn shop PCs.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const STAGE = path.join(ROOT, 'build-desktop', 'app');
const VENDOR_PG = path.join(ROOT, 'vendor', 'postgres');
const args = new Set(process.argv.slice(2));
const argVal = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const isWin = process.platform === 'win32';
const npm = isWin ? 'npm.cmd' : 'npm';

function step(msg) { console.log(`\n[build-desktop] ${msg}`); }
function fail(msg) { console.error(`\n[build-desktop] ERROR: ${msg}`); process.exit(1); }
function run(cmd, cmdArgs, opts = {}) {
  execFileSync(cmd, cmdArgs, { stdio: 'inherit', shell: isWin && cmd.endsWith('.cmd'), ...opts });
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

// PostgreSQL: only what the app runs (server, initdb, pg_ctl, backups) + DLLs + share.
const PG_EXES = ['postgres', 'pg_ctl', 'initdb', 'pg_dump', 'pg_restore', 'pg_isready', 'psql'];
function vendorPostgres(src) {
  step(`copying PostgreSQL binaries from ${src}`);
  fs.rmSync(VENDOR_PG, { recursive: true, force: true });
  fs.mkdirSync(path.join(VENDOR_PG, 'bin'), { recursive: true });
  for (const f of fs.readdirSync(path.join(src, 'bin'))) {
    const keep = f.endsWith('.dll') || PG_EXES.some((x) => f === `${x}.exe` || f === x);
    if (keep) fs.copyFileSync(path.join(src, 'bin', f), path.join(VENDOR_PG, 'bin', f));
  }
  fs.mkdirSync(path.join(VENDOR_PG, 'lib'), { recursive: true });
  for (const f of fs.readdirSync(path.join(src, 'lib'))) {
    if (f.endsWith('.dll')) fs.copyFileSync(path.join(src, 'lib', f), path.join(VENDOR_PG, 'lib', f));
  }
  fs.cpSync(path.join(src, 'share'), path.join(VENDOR_PG, 'share'), {
    recursive: true,
    filter: (p) => !/[\\/](doc|man|locale)([\\/]|$)/i.test(p.slice(src.length)),
  });
}

function stage() {
  step('staging the app tree');
  fs.rmSync(path.join(ROOT, 'build-desktop'), { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });
  for (const d of ['electron', 'server', 'shared', 'assets']) {
    fs.cpSync(path.join(ROOT, d), path.join(STAGE, d), {
      recursive: true,
      filter: (p) => !/[\\/](node_modules|__tests__)([\\/]|$)/.test(p.slice(ROOT.length)),
    });
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const slim = {
    name: 'bytecra-pos',
    productName: 'Bytecra POS',
    version: pkg.version,
    description: 'Bytecra POS',
    author: pkg.author,
    homepage: pkg.homepage,
    license: pkg.license,
    private: true,
    main: 'electron/main.js',
    dependencies: pkg.dependencies,
  };
  fs.writeFileSync(path.join(STAGE, 'package.json'), JSON.stringify(slim, null, 2));
  fs.copyFileSync(path.join(ROOT, 'package-lock.json'), path.join(STAGE, 'package-lock.json'));
  step('installing production dependencies in the staged tree');
  run(npm, ['ci', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: STAGE,
    env: { ...process.env, PUPPETEER_SKIP_DOWNLOAD: '1', PUPPETEER_SKIP_CHROMIUM_DOWNLOAD: '1' },
  });
}

// Code protection (design §8.5). V8 bytecode (bytenode) is NOT used:
// Electron 45's V8 validates a hash of the original source before accepting
// cached bytecode, so a .jsc can no longer run without its source. Instead:
//   - all shipped main-process / API code is minified and obfuscated
//     (light settings: identifiers renamed, strings moved to an encoded
//     table — no control-flow flattening, so the POS stays fast);
//   - server/licensing gets the strong settings;
//   - Electron fuses (electron-builder.config.js) stop the shipped app being
//     run as plain Node, inspected, or loaded from a patched app.asar.
const OBF_LIGHT = {
  target: 'node',
  compact: true,
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: false,
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.5,
  splitStrings: false,
  controlFlowFlattening: false,
  deadCodeInjection: false,
  selfDefending: false,
  sourceMap: false,
};
const OBF_STRONG = {
  ...OBF_LIGHT,
  stringArrayThreshold: 1,
  stringArrayEncoding: ['rc4'],
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.75,
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.3,
  splitStrings: true,
  splitStringsChunkLength: 8,
};

function protect() {
  step('obfuscating server/, shared/ and electron/ (main process)');
  const Obf = require('javascript-obfuscator');
  const licDir = path.join(STAGE, 'server', 'licensing') + path.sep;
  const files = [
    ...walk(path.join(STAGE, 'server')),
    ...walk(path.join(STAGE, 'shared')),
    ...walk(path.join(STAGE, 'electron')),
  ].filter((f) => f.endsWith('.js'));
  let n = 0;
  for (const p of files) {
    const opts = p.startsWith(licDir) ? OBF_STRONG : OBF_LIGHT;
    const src = fs.readFileSync(p, 'utf8').replace(/^#!.*\n/, '');
    fs.writeFileSync(p, Obf.obfuscate(src, opts).getObfuscatedCode());
    n += 1;
  }
  console.log(`[build-desktop] obfuscated ${n} files`);
}

function packageApp() {
  step('packaging with electron-builder');
  const electronVersion = require(path.join(ROOT, 'node_modules', 'electron', 'package.json')).version;
  const config = require('./desktop/electron-builder.config.js')({ ROOT, STAGE, electronVersion });
  const cfgFile = path.join(ROOT, 'build-desktop', 'electron-builder.json');
  fs.writeFileSync(cfgFile, JSON.stringify(config, null, 2));
  const target = args.has('--dir') ? ['--dir'] : ['--win', 'nsis'];
  // NSIS runs a freshly built, unsigned helper exe from TEMP; Windows
  // security policies often refuse that in the user's %TEMP% (spawn EPERM).
  const tmp = path.join(ROOT, 'build-desktop', 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  run(isWin ? 'npx.cmd' : 'npx', ['electron-builder', '--config', cfgFile, ...target, '--publish', 'never'], {
    cwd: ROOT,
    env: { ...process.env, TEMP: tmp, TMP: tmp },
  });
}

(function main() {
  const pubKey = path.join(ROOT, 'server', 'licensing', 'public-key.pem');
  if (!fs.existsSync(pubKey) && !args.has('--allow-unlicensed')) {
    fail('server/licensing/public-key.pem is missing — run `node tools/licensing/keygen.js` first (docs/LICENSING.md). '
      + 'A build without it cannot accept any license. (--allow-unlicensed for a throwaway test build.)');
  }
  const pgDir = argVal('--pg-dir');
  if (pgDir) vendorPostgres(pgDir);
  if (!fs.existsSync(path.join(VENDOR_PG, 'bin', isWin ? 'pg_ctl.exe' : 'pg_ctl'))) {
    fail('vendor/postgres has no PostgreSQL binaries. Download the Windows x64 binaries zip (PostgreSQL 16) '
      + 'and pass --pg-dir <unzipped pgsql folder>.');
  }
  if (!args.has('--skip-web')) {
    step('building the web app');
    run(npm, ['--prefix', 'web', 'run', 'build'], { cwd: ROOT });
  }
  run(process.execPath, [path.join(__dirname, 'prepare-web-standalone.js')], { cwd: ROOT });
  stage();
  if (!args.has('--no-protect')) protect();
  packageApp();
  step(`done → ${path.join(ROOT, 'dist-desktop')}`);
}());
