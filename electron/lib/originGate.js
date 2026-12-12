'use strict';

// The preload bridge (window.electron) and navigation are allowed only for
// the app's own origins: the configured POS origin and the bundled local
// pages (file://). Everything else — an injected link, a redirect — gets no
// bridge and is opened in the default browser instead.

function originOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'file:') return 'file://';
    return u.origin;
  } catch (_e) {
    return null;
  }
}

function posOrigin(cfg) {
  if (!cfg) return null;
  if (cfg.mode === 'server') {
    const port = cfg.httpsPort && cfg.httpsPort !== 443 ? `:${cfg.httpsPort}` : '';
    return `https://127.0.0.1${port}`;
  }
  if (cfg.mode === 'client' && cfg.serverHost) {
    const port = cfg.serverPort && cfg.serverPort !== 443 ? `:${cfg.serverPort}` : '';
    return `https://${cfg.serverHost}${port}`;
  }
  return null;
}

function isTrustedUrl(url, cfg, { allowFile = true } = {}) {
  const o = originOf(url);
  if (!o) return false;
  if (o === 'file://') return allowFile;
  const pos = posOrigin(cfg);
  return Boolean(pos) && o === pos;
}

module.exports = { originOf, posOrigin, isTrustedUrl };
