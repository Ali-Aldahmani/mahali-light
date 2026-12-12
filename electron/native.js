'use strict';

// Native abilities for the POS pages (window.electron, see preload.js).
// Every handler is registered through main.js handle(), which refuses calls
// from any page that is not the POS origin or a local page.

const { BrowserWindow, Notification, dialog, net, app } = require('electron');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');

const config = require('./lib/config');
const log = require('./lib/log');

const { ID_RE, SAFE_NAME, apiUrl, authHeaders, printSettings, toConfigPatch } = require('./lib/nativeHelpers');

// net.fetch uses the app session, so the pinned-CA verify proc applies.
async function fetchOk(url, token) {
  const res = await net.fetch(url, { headers: authHeaders(token) });
  if (!res.ok) {
    let msg = `Server answered ${res.status}`;
    try { msg = (await res.json())?.error?.message || msg; } catch (_e) { /* not json */ }
    throw new Error(msg);
  }
  return res;
}

// ------------------------------------------------------------- printing

/**
 * Print the server-rendered HTML of an invoice / receipt in a hidden window.
 * The page arrives with a strict CSP (no scripts), so it is inert.
 */
async function printDocument({ cfg, kind, invoiceId, token, printer, silent, copies }) {
  if (!ID_RE.test(String(invoiceId))) throw new Error('Bad invoice id');
  const c = cfg();
  const url = apiUrl(c, `/api/print/${kind}/${invoiceId}/html`);
  const isReceipt = kind === 'receipt';
  const deviceName = printer || (isReceipt ? c.printers.thermal : c.printers.a4) || undefined;
  const win = new BrowserWindow({
    show: false,
    webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  try {
    await win.loadURL(url, { extraHeaders: Object.entries(authHeaders(token)).map(([k, v]) => `${k}: ${v}\n`).join('') });
    const widthMm = c.printers.thermalWidth || 80;
    const options = {
      silent: silent ?? c.printers.silentPrint,
      deviceName,
      copies: Math.min(5, Math.max(1, Number(copies || c.printers.copies || 1))),
      printBackground: true,
      margins: { marginType: isReceipt ? 'none' : 'default' },
      ...(isReceipt ? { pageSize: { width: widthMm * 1000, height: 297000 } } : { pageSize: 'A4' }),
    };
    const result = await new Promise((resolve) => {
      win.webContents.print(options, (success, failureReason) => resolve({ success, failureReason }));
    });
    if (!result.success && result.failureReason !== 'cancelled') {
      log.warn(`print ${kind} failed: ${result.failureReason}`);
      return { success: false, error: result.failureReason || 'Printing failed' };
    }
    return { success: result.success, printer: deviceName || null };
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

// ------------------------------------------------------------- downloads

async function saveFromServer({ cfg, getWindow, url, token, filename, filters }) {
  const target = apiUrl(cfg(), url);
  const { canceled, filePath } = await dialog.showSaveDialog(getWindow() || undefined, {
    defaultPath: path.join(app.getPath('downloads'), filename),
    filters,
  });
  if (canceled || !filePath) return { success: false, canceled: true };
  const res = await fetchOk(target, token);
  const tmp = `${filePath}.part`;
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
  fs.renameSync(tmp, filePath);
  return { success: true, path: filePath };
}

// Removable drives, without a native module (drivelist hung native
// rebuilds before — audit F-DEP-01).
function listUsbDrives() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const ps = 'Get-Volume | Where-Object { $_.DriveType -eq "Removable" -and $_.DriveLetter } | '
    + 'Select-Object DriveLetter, FileSystemLabel, SizeRemaining, Size | ConvertTo-Json -Compress';
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 15000 }, (err, out) => {
      if (err || !String(out).trim()) { resolve([]); return; }
      try {
        const list = [].concat(JSON.parse(out));
        resolve(list.map((v) => ({
          path: `${v.DriveLetter}:\\`,
          label: v.FileSystemLabel || `USB (${v.DriveLetter}:)`,
          freeBytes: v.SizeRemaining,
          sizeBytes: v.Size,
        })));
      } catch (_e) { resolve([]); }
    });
  });
}

function registerNativeIpc({ handle, getWindow, cfg, P }) {
  handle('print:get-printers', async () => {
    const win = getWindow();
    if (!win) return [];
    const list = await win.webContents.getPrintersAsync();
    return list.map((p) => ({ name: p.name, displayName: p.displayName || p.name, isDefault: Boolean(p.isDefault) }));
  });
  handle('print:settings:get', () => printSettings(cfg));
  handle('print:settings:set', (_e, patch) => {
    config.save(P.config, toConfigPatch(patch));
    return printSettings(cfg);
  });
  handle('print:invoice', (_e, o = {}) => printDocument({ cfg, kind: 'invoice', ...o }));
  handle('print:receipt', (_e, o = {}) => printDocument({ cfg, kind: 'receipt', ...o }));
  handle('print:download', (_e, o = {}) => saveFromServer({
    cfg, getWindow, url: o.url, token: o.token,
    filename: SAFE_NAME(o.filename, 'document.pdf'),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  }));
  handle('backup:download', (_e, o = {}) => saveFromServer({
    cfg, getWindow, url: o.url, token: o.token,
    filename: SAFE_NAME(o.filename, 'backup.tar.gz'),
    filters: [{ name: 'Backup archive', extensions: ['gz', 'enc', 'tar'] }],
  }));
  handle('backup:usb-list', () => listUsbDrives());
  handle('notify:desktop', (_e, o = {}) => {
    if (!Notification.isSupported()) return { shown: false };
    const n = new Notification({
      title: String(o.title || 'Bytecra POS').slice(0, 120),
      body: String(o.body || '').slice(0, 300),
      urgency: o.severity === 'critical' ? 'critical' : 'normal',
    });
    n.on('click', () => { const w = getWindow(); if (w) { w.show(); w.focus(); } });
    n.show();
    return { shown: true };
  });
  handle('window:focused', () => Boolean(getWindow()?.isFocused()));
  handle('screenshot:capture', async () => {
    const win = getWindow();
    if (!win) return null;
    const img = await win.webContents.capturePage();
    return img.toPNG().toString('base64');
  });
}

module.exports = { registerNativeIpc, listUsbDrives };
