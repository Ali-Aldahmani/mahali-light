'use strict';

// Bytecra POS desktop — Electron main process.
//
// One installer, two modes (docs/ELECTRON_MIGRATION_PLAN.md §2):
//   server — runs bundled PostgreSQL, the Express API and the Next pages
//            (supervised), and opens the POS at https://127.0.0.1;
//   client — a till: loads the POS from the server PC over HTTPS, with the
//            server's local CA pinned.
// Business logic never moves in here; this file only starts, supervises and
// shows things.

const { app, BrowserWindow, ipcMain, Menu, Tray, dialog, shell, session, powerSaveBlocker, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');

const { dataPaths, ensureDirs } = require('./lib/paths');
const config = require('./lib/config');
const { isTrustedUrl: gateTrusted, posOrigin: gatePosOrigin, originOf } = require('./lib/originGate');
const { verifyDecision } = require('./lib/certPin');
const { registerNativeIpc } = require('./native');
const server = require('./server');
const client = require('./client');
const log = require('./lib/log');
const { machineCodec } = require('./lib/dpapi');
const updater = require('./updater');

const SMOKE = process.argv.includes('--smoke'); // CI / self-test: start, load, report, quit
// Development only: load a running `next dev` instead of starting anything.
const DEV_URL = (!app.isPackaged && process.env.BYTECRA_DEV_URL) || null;
const isTrustedUrl = (url, c, o) => gateTrusted(url, c, o) || Boolean(DEV_URL && originOf(url) === originOf(DEV_URL));
const posOrigin = (c) => (DEV_URL ? originOf(DEV_URL) : gatePosOrigin(c));
const P = ensureDirs(dataPaths());
log.init(P.logs);
// A custom data folder (tests, a second instance) gets its own Chromium
// profile, so its single-instance lock and storage are separate too.
if (process.env.BYTECRA_DATA_DIR) app.setPath('userData', path.join(P.root, 'profile'));

let mainWindow = null;
let tray = null;
let quitting = false;
let updates = null;

// Stop the server cleanly, then run `then` (e.g. the update installer).
async function quitThen(then) {
  quitting = true;
  await server.stop().catch((err) => log.error('stop before update', err));
  then();
}

function updateTrayItems(info) {
  return info ? [{ label: `Install update ${info.version} (restarts)…`, click: () => updates?.installNow() }] : [];
}

const cfg = () => config.load(P.config);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showMain());
}

function showMain() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function localPage(name, query = {}) {
  const u = new URL(`file://${path.join(__dirname, 'pages', name).replace(/\\/g, '/')}`);
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, String(v));
  return u.toString();
}

function createWindow() {
  const c = cfg();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    show: false,
    backgroundColor: '#F5F6FA',
    autoHideMenuBar: true,
    kiosk: Boolean(c.kiosk),
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  Menu.setApplicationMenu(null);
  const wc = mainWindow.webContents;

  // Only the POS origin and our local pages may load in the window; any
  // other link opens in the default browser (originGate.js).
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (!isTrustedUrl(url, cfg())) {
      e.preventDefault();
      if (/^https?:/.test(url)) shell.openExternal(url);
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (!SMOKE) {
      mainWindow.maximize();
      mainWindow.show();
    }
  });
  mainWindow.on('close', (e) => {
    // Server PC: closing the window must not take the tills down (D3).
    if (!quitting && cfg().mode === 'server') {
      e.preventDefault();
      mainWindow.hide();
      tray?.displayBalloon?.({ title: 'Bytecra POS is still running', content: 'The server keeps serving the tills. Use the tray icon to open or quit.' });
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  return mainWindow;
}

// Accept our own pinned CA for the POS host; Chromium decides the rest.
function installCertificatePinning() {
  session.defaultSession.setCertificateVerifyProc((req, cb) => {
    const c = cfg();
    const pin = c.mode === 'server'
      ? { serverHost: '127.0.0.1', pinnedCaFingerprint: server.caFingerprint(P) }
      : { serverHost: c.serverHost, pinnedCaFingerprint: c.pinnedCaFingerprint };
    cb(verifyDecision(req, pin));
  });
}

function buildTray(extraItems = []) {
  if (tray) tray.destroy();
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png')).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('Bytecra POS');
  const menu = Menu.buildFromTemplate([
    { label: 'Open POS', click: showMain },
    ...extraItems,
    { type: 'separator' },
    { label: 'Open logs folder', click: () => shell.openPath(P.logs) },
    { label: 'Quit Bytecra POS', click: () => requestQuit() },
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', showMain);
}

async function requestQuit() {
  if (cfg().mode === 'server' && !SMOKE) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['Keep running', 'Quit'],
      defaultId: 0,
      cancelId: 0,
      title: 'Quit Bytecra POS?',
      message: 'Quitting stops the server. Tills connected to this PC will stop working until it is started again.',
    });
    if (response !== 1) return;
  }
  quitting = true;
  app.quit();
}

// ---------------------------------------------------------------- IPC

function senderTrusted(event) {
  const url = event.senderFrame?.url || event.sender?.getURL?.() || '';
  return isTrustedUrl(url, cfg());
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!senderTrusted(event)) throw new Error('Not allowed from this page');
    return fn(event, ...args);
  });
}

function registerIpc() {
  ipcMain.on('config:get-sync', (event) => {
    if (!senderTrusted(event)) { event.returnValue = {}; return; }
    const c = cfg();
    event.returnValue = {
      mode: c.mode,
      pcIdentifier: c.pcIdentifier,
      installId: c.installId,
      posOrigin: posOrigin(c),
      appVersion: app.getVersion(),
    };
  });
  handle('config:get', () => {
    const c = cfg();
    return { mode: c.mode, serverHost: c.serverHost, serverPort: c.serverPort, pcIdentifier: c.pcIdentifier, printers: c.printers, kiosk: c.kiosk };
  });
  handle('config:set', (_e, patch) => {
    // Mode and server pairing are changed only through their own flows.
    const allowed = { ...patch };
    delete allowed.mode; delete allowed.serverHost; delete allowed.pinnedCaFingerprint; delete allowed.serverPort;
    const next = config.save(P.config, allowed);
    return { printers: next.printers, kiosk: next.kiosk };
  });
  handle('network:local-ips', () => config.localIps());
  handle('window:toggle-fullscreen', () => {
    if (mainWindow) mainWindow.setFullScreen(!mainWindow.isFullScreen());
  });
  handle('system:info', () => ({
    appVersion: app.getVersion(),
    electron: process.versions.electron,
    platform: process.platform,
    mode: cfg().mode,
    pcIdentifier: cfg().pcIdentifier,
    dataDir: P.root,
  }));

  // Server PC only: the first-run setup code lives in a file on this PC.
  handle('setup:get-code', () => {
    if (cfg().mode !== 'server') return null;
    try { return fs.readFileSync(path.join(P.root, 'setup-code.txt'), 'utf8').match(/[A-Z0-9]{4}(-[A-Z0-9]{4}){3}/)?.[0] || null; } catch (_e) { return null; }
  });

  // First-run mode chooser (local page only).
  handle('setup:choose-mode', async (_e, mode) => {
    if (cfg().mode) throw new Error('Mode already chosen');
    config.save(P.config, { mode });
    app.relaunch();
    quitting = true;
    app.exit(0);
  });

  client.registerIpc({ handle, P, cfg, onPaired: () => { app.relaunch(); quitting = true; app.exit(0); } });
  registerNativeIpc({ handle, getWindow: () => mainWindow, cfg, P });
}

// ---------------------------------------------------------------- start

async function smokeReport(result) {
  const file = process.env.BYTECRA_SMOKE_REPORT || path.join(P.logs, 'smoke.json');
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  // Keep serving for a while (e.g. so a till smoke run can connect).
  const hold = Number(process.env.BYTECRA_SMOKE_HOLD_MS || 0);
  if (hold > 0) await new Promise((r) => setTimeout(r, hold));
  quitting = true;
  app.quit();
}

async function start() {
  config.ensureIdentity(P.config);
  registerIpc();
  installCertificatePinning();
  const win = createWindow();
  const c = cfg();

  if (DEV_URL) {
    await win.loadURL(DEV_URL);
    win.webContents.openDevTools({ mode: 'detach' });
    return undefined;
  }

  if (!c.mode) {
    if (SMOKE && process.env.BYTECRA_SMOKE_MODE) {
      config.save(P.config, { mode: process.env.BYTECRA_SMOKE_MODE });
      return start2(win);
    }
    await win.loadURL(localPage('setup.html'));
    if (SMOKE) return smokeReport({ ok: true, stage: 'mode-chooser' });
    return undefined;
  }
  return start2(win);
}

async function start2(win) {
  const c = cfg();
  if (c.mode === 'server') {
    // DPAPI machine scope, not safeStorage (per-user key) — lib/dpapi.js.
    const codec = machineCodec();
    await win.loadURL(localPage('status.html', { message: 'Starting the server…' }));
    buildTray(server.trayItems({ P, cfg }));
    if (!SMOKE && app.isPackaged) app.setLoginItemSettings({ openAtLogin: true });
    powerSaveBlocker.start('prevent-app-suspension');
    try {
      await server.start({ P, cfg, codec, onStatus: (msg) => win.webContents.send('status:update', msg) });
    } catch (err) {
      log.error('server start failed', err);
      await win.loadURL(localPage('status.html', { message: 'The server could not start.', detail: String(err.message || err), error: 1 }));
      if (SMOKE) return smokeReport({ ok: false, stage: 'server-start', error: String(err.stack || err) });
      return undefined;
    }
    const url = posOrigin(cfg());
    await win.loadURL(`${url}/`);
    updates = updater.init({ cfg, P, server, quit: quitThen, onReady: (info) => buildTray([...server.trayItems({ P, cfg }), ...updateTrayItems(info)]) });
    if (SMOKE) return smokeCheck(win, url);
    return undefined;
  }

  // client (till)
  buildTray();
  updates = updater.init({ cfg, P, server, quit: quitThen, onReady: (info) => buildTray(updateTrayItems(info)) });
  if (!c.serverHost || !c.pinnedCaFingerprint) {
    await win.loadURL(localPage('connect.html'));
    if (SMOKE) return smokeReport({ ok: true, stage: 'connect-page' });
    return undefined;
  }
  let url = posOrigin(c);
  let reachable = await client.probeHealth(c);
  // The router may have given the server PC a new address: find the same
  // server (same pinned certificate) and follow it.
  if (!reachable && await client.relocate(P, c).catch(() => false)) {
    log.info(`server moved to ${cfg().serverHost}:${cfg().serverPort}`);
    url = posOrigin(cfg());
    reachable = true;
  }
  if (!reachable) {
    await win.loadURL(localPage('offline.html', { server: url }));
    if (SMOKE) return smokeReport({ ok: false, stage: 'offline' });
    return undefined;
  }
  await win.loadURL(`${url}/`);
  if (SMOKE) return smokeCheck(win, url);
  watchServerAddress(win);
  return undefined;
}

// Till already open when the server PC gets a new IP address: after two
// failed checks in a row, look for the same server and reload there.
function watchServerAddress(win) {
  let misses = 0;
  let busy = false;
  setInterval(async () => {
    if (busy || win.isDestroyed()) return;
    busy = true;
    try {
      if (await client.probeHealth(cfg())) { misses = 0; return; }
      misses += 1;
      if (misses < 2) return;
      if (await client.relocate(P, cfg()).catch(() => false)) {
        misses = 0;
        log.info(`server moved to ${cfg().serverHost}:${cfg().serverPort}; reloading`);
        await win.loadURL(`${posOrigin(cfg())}/`);
      }
    } finally {
      busy = false;
    }
  }, 30000).unref();
}

// Does Chromium keep files from our server in its disk cache? Its HTTPS
// certificate is our own CA, accepted by the pin check; a certificate error
// would disable caching. Loads one of the page's static files twice: the
// second request may only be answered from the cache.
async function httpCacheWorks(win) {
  return win.webContents.executeJavaScript(`(async () => {
    const src = [...document.querySelectorAll('script[src]')].map((s) => s.src).find((s) => s.includes('/_next/static/'));
    if (!src) return { checked: false, reason: 'no static script on the page' };
    await fetch(src);
    // Succeeds only if the browser can answer from its cache, without the network.
    try {
      const r = await fetch(src, { cache: 'only-if-cached', mode: 'same-origin' });
      return { checked: true, fromCache: r.ok };
    } catch (_e) {
      return { checked: true, fromCache: false };
    }
  })()`).catch((err) => ({ checked: false, reason: String(err.message || err) }));
}

async function smokeCheck(win, url) {
  // Give the client-side app a moment to render, then report what loaded.
  await new Promise((r) => setTimeout(r, 4000));
  const info = await win.webContents.executeJavaScript(
    '(async () => ({ href: location.href, title: document.title, hasBridge: !!window.electron, mode: window.electron && window.electron.mode, sameOrigin: window.electron && window.electron.sameOrigin, printers: window.electron ? (await window.electron.getPrinters()).length : null, text: document.body.innerText.slice(0, 300) }))()',
  );
  info.httpCache = await httpCacheWorks(win);
  if (cfg().mode !== 'server') return smokeReport({ ok: info.href.startsWith(url), stage: 'pos-loaded', info });
  const health = await server.health(cfg(), P).catch((e) => ({ error: e.message }));
  const license = await server.health(cfg(), P, '/api/license/status').catch((e) => ({ error: e.message }));
  return smokeReport({ ok: info.href.startsWith(url), stage: 'pos-loaded', info, health, license });
}

app.on('window-all-closed', () => {
  if (cfg().mode !== 'server' || quitting) app.quit();
});

app.on('before-quit', (e) => {
  quitting = true;
  if (server.isRunning()) {
    e.preventDefault();
    server.stop().finally(() => app.exit(0));
  }
});

app.whenReady().then(start).catch((err) => {
  log.error('fatal start error', err);
  if (SMOKE) smokeReport({ ok: false, stage: 'fatal', error: String(err.stack || err) });
  else dialog.showErrorBox('Bytecra POS could not start', String(err.message || err));
});
