'use strict';

// Updates (plan Phase 6, F-UPD-01..04). electron-updater checks the release
// feed (GitHub Releases for the MVP; partner.edaratech.com later), verifies
// the download (sha512 in latest.yml + the installer's code signature) and
// installs it. On the server PC an update:
//   1. is downloaded only if the license's update period covers the release,
//   2. installs only when the operator says so (tray / notification), after
//      a warning if a cash drawer is still open,
//   3. puts the API in maintenance mode, takes a full backup, then quits
//      (children and PostgreSQL stop cleanly) and runs the installer.
// Migrations run at the next start, behind the newer-schema boot guard.
// Each installer is kept in ProgramData\BytecraPOS\updates for a rollback.

const { app, dialog, Notification } = require('electron');
const fs = require('fs');
const path = require('path');
const log = require('./lib/log');

let updater = null;
let ready = null; // { version, releaseDate, file }

function keepInstaller(P, file, version) {
  try {
    if (!file || !fs.existsSync(file)) return;
    const dest = path.join(P.updates, `BytecraPOS-Setup-${version}.exe`);
    fs.copyFileSync(file, dest);
    const kept = fs.readdirSync(P.updates).filter((f) => f.endsWith('.exe'))
      .map((f) => ({ f, t: fs.statSync(path.join(P.updates, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const old of kept.slice(3)) fs.rmSync(path.join(P.updates, old.f), { force: true });
  } catch (err) {
    log.warn('could not keep installer copy', err.message);
  }
}

function notify(title, body) {
  if (Notification.isSupported()) new Notification({ title, body }).show();
}

async function installNow({ cfg, server, quit }) {
  if (!ready || !updater) return;
  const isServer = cfg().mode === 'server';
  if (isServer && server.isRunning()) {
    const pre = await server.ask('update-preflight', { releaseDate: ready.releaseDate }).catch((e) => ({ error: e.message }));
    if (pre.openDrawers > 0) {
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        buttons: ['Later', 'Install anyway'],
        defaultId: 0,
        cancelId: 0,
        title: 'Cash drawers are open',
        message: `${pre.openDrawers} cash drawer session(s) are still open.`,
        detail: 'Installing restarts the server and the tills stop for about a minute. It is safer after the drawers are closed.',
      });
      if (response !== 1) return;
    }
    await server.ask('maintenance', { on: true, message: `Updating Bytecra POS to ${ready.version}. The POS will be back in a minute.` }).catch(() => {});
    try {
      const b = await server.ask('pre-update-backup');
      log.info(`pre-update backup ${b.jobNumber}: ${b.status}`);
      if (b.status === 'failed') throw new Error('backup failed');
    } catch (err) {
      await server.ask('maintenance', { on: false }).catch(() => {});
      dialog.showErrorBox('Update postponed', `The backup before the update did not complete (${err.message}). Nothing was changed. Check Settings → Backup, then try again.`);
      return;
    }
  }
  log.info(`installing update ${ready.version}`);
  quit(() => updater.quitAndInstall(true, true));
}

function init({ cfg, P, server, onReady, quit }) {
  if (!app.isPackaged || process.env.BYTECRA_DISABLE_UPDATES === '1') return null;
  ({ autoUpdater: updater } = require('electron-updater'));
  updater.logger = { info: (m) => log.info(`[updater] ${m}`), warn: (m) => log.warn(`[updater] ${m}`), error: (m) => log.error(`[updater] ${m}`), debug: () => {} };
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = cfg().mode !== 'server'; // tills: on next quit

  updater.on('update-available', async (info) => {
    if (cfg().mode === 'server' && server.isRunning()) {
      const pre = await server.ask('update-preflight', { releaseDate: info.releaseDate }).catch(() => null);
      if (pre && !pre.updatesAllowed) {
        log.info(`update ${info.version} not downloaded: license updates until ${pre.updatesUntil}`);
        notify('Update available', `Version ${info.version} is out, but this license's update period has ended. Contact your supplier to renew.`);
        return;
      }
    }
    updater.downloadUpdate().catch((err) => log.error('download failed', err));
  });
  updater.on('update-downloaded', (info) => {
    ready = { version: info.version, releaseDate: info.releaseDate, file: info.downloadedFile };
    keepInstaller(P, info.downloadedFile, info.version);
    onReady?.(ready);
    notify('Update ready', cfg().mode === 'server'
      ? `Version ${info.version} is ready. Install it from the tray icon when the shop is quiet.`
      : `Version ${info.version} will install the next time this till restarts.`);
  });
  updater.on('error', (err) => log.warn('[updater] error', err?.message || err));

  const check = () => updater.checkForUpdates().catch((err) => log.warn('update check failed', err.message));
  setTimeout(check, 60 * 1000);
  setInterval(check, 6 * 3600 * 1000);
  return { installNow: () => installNow({ cfg, server, quit }), ready: () => ready };
}

module.exports = { init, keepInstaller };
