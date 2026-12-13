'use strict';

// Which Chromium-family browser Puppeteer drives for PDFs.
//   1. PUPPETEER_EXECUTABLE_PATH (Docker: /usr/bin/chromium; any override)
//   2. Windows: Microsoft Edge (on every Windows 10/11), else Chrome — so
//      the desktop build ships no Chromium of its own.
//   3. null → Puppeteer's own downloaded browser (development).

const fs = require('fs');
const path = require('path');

function windowsCandidates(env = process.env) {
  const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean);
  const rel = [
    ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
    ['Google', 'Chrome', 'Application', 'chrome.exe'],
  ];
  const out = [];
  // Windows paths on every OS (tests run on Linux CI too).
  for (const r of rel) for (const root of roots) out.push(path.win32.join(root, ...r));
  return out;
}

function findBrowser({ env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  if (env.PUPPETEER_EXECUTABLE_PATH) return env.PUPPETEER_EXECUTABLE_PATH;
  if (platform !== 'win32') return null;
  // Development keeps Puppeteer's bundled browser unless asked otherwise.
  if (env.MAHALI_DESKTOP !== '1' && env.MAHALI_USE_SYSTEM_BROWSER !== '1') return null;
  return windowsCandidates(env).find((p) => exists(p)) || null;
}

module.exports = { findBrowser, windowsCandidates };
