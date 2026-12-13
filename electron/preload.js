'use strict';

// window.electron for the POS pages (web/types/global.d.ts). Exposed only
// when the page is the configured POS origin or one of our local pages; the
// main process checks the sender again on every call (main.js handle()).

const { contextBridge, ipcRenderer } = require('electron');

let cfg = {};
try {
  cfg = ipcRenderer.sendSync('config:get-sync') || {};
} catch (_e) {
  cfg = {};
}

const here = (() => {
  try {
    const u = new URL(window.location.href);
    return u.protocol === 'file:' ? 'file://' : u.origin;
  } catch (_e) { return null; }
})();

const trusted = here === 'file://' || (cfg.posOrigin && here === cfg.posOrigin);

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

if (trusted) {
  contextBridge.exposeInMainWorld('electron', {
    isDesktop: true,
    // The POS is loaded from the server, so the API is same-origin
    // (web/lib/config.ts uses '' when sameOrigin is true).
    sameOrigin: here !== 'file://',
    mode: cfg.mode,
    pcIdentifier: cfg.pcIdentifier,
    appVersion: cfg.appVersion,

    getConfig: invoke('config:get'),
    setConfig: invoke('config:set'),
    getLocalIps: invoke('network:local-ips'),
    toggleFullscreen: invoke('window:toggle-fullscreen'),
    getSystemInfo: invoke('system:info'),
    getSetupCode: invoke('setup:get-code'),

    // Printing (Phase 5)
    getPrinters: invoke('print:get-printers'),
    getPrintSettings: invoke('print:settings:get'),
    setPrintSettings: invoke('print:settings:set'),
    printInvoice: invoke('print:invoice'),
    printReceipt: invoke('print:receipt'),
    downloadPdf: invoke('print:download'),

    notifyDesktop: invoke('notify:desktop'),
    isWindowFocused: invoke('window:focused'),
    backupDownload: invoke('backup:download'),
    backupListUsb: invoke('backup:usb-list'),
    captureScreenshot: invoke('screenshot:capture'),

    // Local first-run / pairing pages
    setup: {
      chooseMode: invoke('setup:choose-mode'),
      discover: invoke('client:discover'),
      probe: invoke('client:probe'),
      pair: invoke('client:pair'),
      retry: invoke('client:retry'),
      resetPairing: invoke('client:reset-pairing'),
      onStatus: (fn) => ipcRenderer.on('status:update', (_e, m) => fn(String(m))),
    },
  });
}
