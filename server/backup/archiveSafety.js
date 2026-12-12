'use strict';

// Untrusted-archive handling for restore from an uploaded file (plan §9.4).
// A backup archive is a tar.gz of at most a handful of known files; anything
// else is refused BEFORE a byte is written: path escapes (tar/zip-slip),
// links/devices, unexpected names, too many entries, too much data.

const fs = require('fs');
const path = require('path');
const tar = require('tar');

const LIMITS = {
  tarEntries: 8,
  tarBytes: Number(process.env.MAHALI_RESTORE_MAX_BYTES || 20 * 1024 ** 3), // 20 GB
  zipEntries: 500000,
  zipBytes: Number(process.env.MAHALI_RESTORE_MAX_UPLOADS_BYTES || 50 * 1024 ** 3),
};
const TAR_NAMES = [/^manifest\.json$/, /^[\w.-]+-db\.dump$/, /^[\w.-]+-uploads\.zip$/, /^[\w.-]+-config\.zip$/];

function unsafe(message) {
  const err = new Error(message);
  err.code = 'BIZ_BACKUP_FILE_INVALID';
  return err;
}

// Inside `root` without climbing out: no absolute paths, drive letters,
// '..' segments or NULs, on either separator.
function isSafeRelative(name) {
  if (!name || name.includes('\0')) return false;
  if (path.isAbsolute(name) || path.win32.isAbsolute(name) || /^[a-zA-Z]:/.test(name)) return false;
  return !name.split(/[\\/]+/).some((seg) => seg === '..');
}

async function listTar(file) {
  const entries = [];
  await tar.t({
    file,
    onReadEntry: (e) => entries.push({ name: e.path, type: e.type, size: e.size || 0 }),
  }).catch(() => { throw unsafe("This isn't a Bytecra POS backup file."); });
  return entries;
}

function checkTarEntries(entries) {
  if (!entries.length) throw unsafe("This isn't a Bytecra POS backup file.");
  if (entries.length > LIMITS.tarEntries) throw unsafe('The archive holds unexpected files.');
  let total = 0;
  for (const e of entries) {
    const name = e.name.replace(/^\.\//, '');
    if (!isSafeRelative(name) || name.includes('/') || name.includes('\\')) throw unsafe(`Unsafe path in the archive: ${e.name}`);
    if (e.type !== 'File' && e.type !== 'OldFile') throw unsafe(`The archive holds a ${e.type} entry (${e.name}); only plain files are allowed.`);
    if (!TAR_NAMES.some((re) => re.test(name))) throw unsafe(`Unexpected file in the archive: ${name}`);
    total += e.size;
  }
  if (total > LIMITS.tarBytes) throw unsafe('The archive is larger than allowed for a restore.');
  return entries;
}

// List + check first, then extract only the checked plain files.
async function extractTarSafely(file, destDir) {
  const entries = checkTarEntries(await listTar(file));
  await fs.promises.mkdir(destDir, { recursive: true });
  const allowed = new Set(entries.map((e) => e.name));
  await tar.x({
    file,
    cwd: destDir,
    strict: true,
    preservePaths: false,
    filter: (p, e) => allowed.has(p) && (e.type === 'File' || e.type === 'OldFile'),
  });
  return entries.map((e) => e.name.replace(/^\.\//, ''));
}

// Uploads zip: every entry must stay inside destDir; size/count capped
// (decompression bomb). Directories are created, symlinks are refused.
async function extractZipSafely(zipPath, destDir) {
  const unzipper = require('unzipper');
  const dir = await unzipper.Open.file(zipPath);
  if (dir.files.length > LIMITS.zipEntries) throw unsafe('The uploads archive holds too many files.');
  let total = 0;
  for (const f of dir.files) {
    if (!isSafeRelative(f.path)) throw unsafe(`Unsafe path in the uploads archive: ${f.path}`);
    const mode = (f.externalFileAttributes >>> 16) & 0o170000;
    if (mode === 0o120000) throw unsafe(`The uploads archive holds a link: ${f.path}`);
    total += f.uncompressedSize || 0;
  }
  if (total > LIMITS.zipBytes) throw unsafe('The uploads archive is larger than allowed.');
  const root = path.resolve(destDir);
  await fs.promises.mkdir(root, { recursive: true });
  for (const f of dir.files) {
    const target = path.resolve(root, f.path);
    if (target !== root && !target.startsWith(root + path.sep)) throw unsafe(`Unsafe path in the uploads archive: ${f.path}`);
    if (f.type === 'Directory') { await fs.promises.mkdir(target, { recursive: true }); continue; }
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    let written = 0;
    await new Promise((resolve, reject) => {
      f.stream()
        .on('data', (c) => {
          written += c.length;
          if (written > (f.uncompressedSize || 0) + 1024) reject(unsafe(`${f.path} is larger than the archive says.`));
        })
        .on('error', reject)
        .pipe(fs.createWriteStream(target))
        .on('error', reject)
        .on('finish', resolve);
    });
  }
}

// Replace the uploads folder with the restored one instead of merging into
// it (stale files used to linger). Extract next to it, then swap.
async function replaceDirFromZip(zipPath, liveDir) {
  const parent = path.dirname(path.resolve(liveDir));
  const stamp = Date.now();
  const fresh = path.join(parent, `.${path.basename(liveDir)}.restore-${stamp}`);
  const old = path.join(parent, `.${path.basename(liveDir)}.old-${stamp}`);
  try {
    await extractZipSafely(zipPath, fresh);
  } catch (err) {
    await fs.promises.rm(fresh, { recursive: true, force: true });
    throw err;
  }
  const hadLive = fs.existsSync(liveDir);
  if (hadLive) await fs.promises.rename(liveDir, old);
  try {
    await fs.promises.rename(fresh, liveDir);
  } catch (err) {
    if (hadLive) await fs.promises.rename(old, liveDir).catch(() => {});
    await fs.promises.rm(fresh, { recursive: true, force: true });
    throw err;
  }
  if (hadLive) await fs.promises.rm(old, { recursive: true, force: true }).catch(() => {});
}

module.exports = { LIMITS, isSafeRelative, listTar, checkTarEntries, extractTarSafely, extractZipSafely, replaceDirFromZip };
