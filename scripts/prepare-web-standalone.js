#!/usr/bin/env node
'use strict';

// Next's standalone output leaves out .next/static and public (they are
// meant for a CDN). The desktop app serves them from the standalone server,
// so copy them in after `next build` (the Docker image does the same).

const fs = require('fs');
const path = require('path');

const web = path.resolve(__dirname, '..', 'web');
const out = path.join(web, '.next', 'standalone', 'web');
if (!fs.existsSync(path.join(out, 'server.js'))) {
  console.error('[prepare-web] web/.next/standalone not found — run `npm --prefix web run build` first');
  process.exit(1);
}
fs.cpSync(path.join(web, '.next', 'static'), path.join(out, '.next', 'static'), { recursive: true });
if (fs.existsSync(path.join(web, 'public'))) fs.cpSync(path.join(web, 'public'), path.join(out, 'public'), { recursive: true });
console.log('[prepare-web] static assets copied into the standalone build');
