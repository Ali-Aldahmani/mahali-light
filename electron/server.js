'use strict';

// Server mode runtime: bundled PostgreSQL + the Express API + the Next.js
// pages, supervised. Express is the front door (HTTPS, LAN) and passes page
// requests to Next on loopback (server/utils/webProxy.js), replacing Caddy.

const { app, utilityProcess, shell, clipboard } = require('electron');
const fs = require('fs');
const net = require('net');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const { PostgresManager } = require('./lib/postgres');
const { Supervisor } = require('./lib/supervisor');
const secrets = require('./lib/secrets');
const config = require('./lib/config');
const log = require('./lib/log');
const discovery = require('./lib/discovery');

// Development only: BYTECRA_WEB_PORT for a second server instance on one PC (tests).
const WEB_PORT = (!app.isPackaged && Number(process.env.BYTECRA_WEB_PORT)) || 3001;
let supervisor = null;
let pg = null;
let running = false;
let lastStatus = 'stopped';
let responder = null;
let apiChild = null;
const pending = new Map();
let nextId = 1;

// Ask the API over the utilityProcess channel (server/utils/desktopChannel.js).
function ask(action, payload = {}, timeoutMs = 30 * 60 * 1000) {
  if (!apiChild) return Promise.reject(new Error('The server is not running'));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error(`${action} timed out`)); }, timeoutMs);
    pending.set(id, { resolve, reject, t });
    apiChild.postMessage({ type: 'request', id, action, payload });
  });
}

function onApiMessage(msg) {
  if (msg?.type !== 'reply' || !pending.has(msg.id)) return;
  const p = pending.get(msg.id);
  pending.delete(msg.id);
  clearTimeout(p.t);
  if (msg.ok) p.resolve(msg.result); else p.reject(new Error(msg.error || 'failed'));
}

function appRoot() {
  // Dev: the repo. Packaged: resources/app(.asar).
  return app.getAppPath();
}

function resource(...p) {
  return app.isPackaged ? path.join(process.resourcesPath, ...p) : null;
}

function pgBinDir() {
  return resource('postgres', 'bin')
    || process.env.BYTECRA_PG_BIN
    || path.join(appRoot(), 'vendor', 'postgres', 'bin');
}

function apiEntry() {
  // The protected build ships server/index.jsc behind a small loader with
  // the same name (scripts/build-desktop.js); the path is the same.
  return path.join(appRoot(), 'server', 'index.js');
}

function webEntry() {
  return resource('web', 'web', 'server.js')
    || path.join(appRoot(), 'web', '.next', 'standalone', 'web', 'server.js');
}

function portFree(port, host = '0.0.0.0') {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

// 443 may be taken (IIS, Skype…): fall back and remember the choice.
async function choosePorts(P, cfg) {
  const c = cfg();
  let httpsPort = c.httpsPort || 443;
  if (!(await portFree(httpsPort))) {
    const fallback = [8443, 9443, 10443];
    let found = null;
    for (const p of fallback) {
      // eslint-disable-next-line no-await-in-loop
      if (await portFree(p)) { found = p; break; }
    }
    if (!found) throw new Error(`Port ${httpsPort} and the fall-back ports are all in use by other programs.`);
    log.warn(`port ${httpsPort} busy — using ${found}`);
    httpsPort = found;
    config.saveInternal(P.config, { httpsPort });
  }
  const httpPort = (await portFree(80)) ? 80 : 0; // redirect is optional
  if (!(await portFree(WEB_PORT, '127.0.0.1'))) throw new Error(`Internal port ${WEB_PORT} is in use by another program.`);
  return { httpsPort, httpPort };
}

function caFingerprint(P) {
  const f = path.join(P.tls, 'ca.pem');
  if (!fs.existsSync(f)) return null;
  try { return new crypto.X509Certificate(fs.readFileSync(f)).fingerprint256; } catch (_e) { return null; }
}

function health(cfgObj, P, pathName = '/api/health') {
  const port = cfgObj.httpsPort || 443;
  const caFile = path.join(P.tls, 'ca.pem');
  return new Promise((resolve, reject) => {
    const req = https.get({
      host: '127.0.0.1',
      port,
      path: pathName,
      ca: fs.existsSync(caFile) ? fs.readFileSync(caFile) : undefined,
      timeout: 5000,
    }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (_e) { /* page */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function waitFor(check, { timeoutMs, intervalMs = 1000, what }) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      // eslint-disable-next-line no-await-in-loop
      if (await check()) return;
    } catch (err) { last = err; }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, intervalMs));
    if (supervisor && Object.values(supervisor.status()).some((s) => s.state === 'failed')) {
      throw new Error(`${what}: a server process keeps crashing — see the logs folder.`);
    }
  }
  throw new Error(`${what} did not become ready in time${last ? ` (${last.message})` : ''}`);
}

function childEnv(base) {
  const env = { ...process.env, ...base };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

async function start({ P, cfg, codec, onStatus = () => {} }) {
  const status = (m) => { lastStatus = m; log.info(m); onStatus(m); };

  status('Preparing secrets…');
  const { secrets: sec, created } = secrets.loadOrCreate(P.secrets, codec);
  if (created) log.info('first run: secrets generated');

  status('Starting the database…');
  pg = new PostgresManager({
    binDir: pgBinDir(),
    dataDir: P.pgdata,
    logFile: path.join(P.logs, 'postgres.log'),
    password: sec.PGPASSWORD,
    // Development only: a second server instance on one PC (tests).
    ...(!app.isPackaged && Number(process.env.BYTECRA_PG_PORT) ? { port: Number(process.env.BYTECRA_PG_PORT) } : {}),
  });
  if (!fs.existsSync(pg.bin('pg_ctl'))) {
    throw new Error(`PostgreSQL binaries not found in ${pg.binDir}`);
  }
  await pg.up();

  const { httpsPort, httpPort } = await choosePorts(P, cfg);
  const c = cfg();

  const devWebUrl = !app.isPackaged && process.env.BYTECRA_WEB_DEV_URL;
  const apiEnv = childEnv({
    ...pg.env(),
    NODE_ENV: 'production',
    PORT: String(httpsPort),
    SERVER_USE_HTTPS: 'true',
    TLS_DIR: P.tls,
    UPLOADS_DIR: P.uploads,
    MAHALI_UPLOADS_DIR: P.uploads,
    MAHALI_BACKUP_DIR: P.backups,
    MAHALI_SERVER_MODE: 'server',
    MAHALI_SERVE_WEB: '1',
    WEB_INTERNAL_URL: devWebUrl || `http://127.0.0.1:${WEB_PORT}`,
    MAHALI_HTTP_REDIRECT_PORT: httpPort ? String(httpPort) : '',
    TRUSTED_PROXIES: '',
    MAHALI_DESKTOP: '1',
    // After a restore the API exits; the supervisor starts it on the new data.
    MAHALI_RESTART_AFTER_RESTORE: '1',
    MAHALI_INSTALL_ID: c.installId,
    MAHALI_SERVER_PC_ID: c.pcIdentifier,
    MAHALI_DATA_DIR: P.root,
    // Error fallback file + diagnostics bundle read the app's log folder.
    MAHALI_LOG_DIR: P.logs,
    SETUP_CODE_FILE: path.join(P.root, 'setup-code.txt'),
    MAHALI_APP_VERSION: app.getVersion(),
    MAHALI_LICENSE_REQUIRED: process.env.BYTECRA_LICENSE_OPTIONAL === '1' && !app.isPackaged ? '0' : '1',
    MAHALI_LICENSE_FILE: P.license,
    JWT_SECRET: sec.JWT_SECRET,
    MAHALI_BACKUP_SECRET: sec.MAHALI_BACKUP_SECRET,
  });
  const webEnv = childEnv({
    NODE_ENV: 'production',
    PORT: String(WEB_PORT),
    HOSTNAME: '127.0.0.1',
    EXPRESS_INTERNAL_URL: `https://127.0.0.1:${httpsPort}`,
    NEXT_TELEMETRY_DISABLED: '1',
  });

  const writers = {};
  supervisor = new Supervisor({
    spawn: (name) => {
      const entry = name === 'api' ? apiEntry() : webEntry();
      const child = utilityProcess.fork(entry, [], {
        env: name === 'api' ? apiEnv : webEnv,
        // Never a folder inside app.asar (not a real directory).
        cwd: name === 'api' ? P.root : path.dirname(entry),
        stdio: 'pipe',
        serviceName: `Bytecra POS ${name}`,
      });
      writers[name] = writers[name] || log.writer(name);
      child.stdout?.on('data', writers[name]);
      child.stderr?.on('data', writers[name]);
      if (name === 'api') {
        apiChild = child;
        child.on('message', onApiMessage);
        child.on('exit', () => { if (apiChild === child) apiChild = null; });
      }
      return child;
    },
  });
  supervisor.on('exit', (name, code, failures) => log.warn(`${name} exited (${code}), failure #${failures}`));
  supervisor.on('gave-up', (name) => { status(`The ${name} process keeps crashing — stopped retrying. See the logs.`); });

  status('Starting the POS server…');
  supervisor.start('api');
  if (!devWebUrl) {
    if (!fs.existsSync(webEntry())) throw new Error(`Web build not found at ${webEntry()}`);
    supervisor.start('web');
  }
  running = true;

  await waitFor(async () => {
    const r = await health(cfg(), P);
    return r.status === 200 && r.json?.data?.database === 'up';
  }, { timeoutMs: 300000, what: 'The API' });
  await waitFor(async () => {
    const r = await health(cfg(), P, '/login');
    return r.status > 0 && r.status !== 502;
  }, { timeoutMs: 120000, what: 'The POS pages' });
  // Tills find this PC on the shop network (and follow it to a new IP).
  // Best-effort: without it, tills can still type the address.
  try {
    responder = discovery.startResponder({
      getInfo: () => ({ port: cfg().httpsPort || 443, fingerprint: caFingerprint(P) }),
      onError: (err) => log.warn('till discovery unavailable', err.message),
    });
  } catch (err) { log.warn('till discovery unavailable', err.message); }
  status('Running');
}

async function stop() {
  if (!running) return;
  running = false;
  if (responder) { await responder.close(); responder = null; }
  try {
    if (supervisor) await supervisor.stopAll(['web', 'api']);
  } catch (err) { log.error('stopping children', err); }
  try {
    if (pg) await pg.stop();
  } catch (err) { log.error('stopping postgres', err); }
  lastStatus = 'stopped';
}

function trayItems({ P, cfg }) {
  const addresses = () => {
    const c = cfg();
    const port = c.httpsPort && c.httpsPort !== 443 ? `:${c.httpsPort}` : '';
    return config.localIps().map((ip) => `https://${ip}${port}`);
  };
  return [
    { label: 'Server status…', click: () => require('electron').dialog.showMessageBox({ title: 'Server status', message: `Status: ${lastStatus}`, detail: JSON.stringify(supervisor ? supervisor.status() : {}, null, 2) }) },
    {
      label: 'Connect a till…',
      click: () => {
        const list = addresses();
        const fp = caFingerprint(P);
        require('electron').dialog.showMessageBox({
          title: 'Connect a till',
          message: `Pairing code: ${discovery.pairingCode(fp) || '(not ready yet)'}`,
          detail: 'On the till, install Bytecra POS and choose "This PC is a Till". '
            + 'It finds this PC by itself. Continue only if the till shows the same pairing code.\n\n'
            + `If the till cannot find this PC, type one of these addresses:\n${list.join('\n') || '(no network address found)'}\n\n`
            + `Full fingerprint:\n${fp || '(not created yet)'}`,
          buttons: ['Copy address', 'Close'],
        }).then(({ response }) => { if (response === 0 && list[0]) clipboard.writeText(list[0]); });
      },
    },
    { label: 'Open backups folder', click: () => shell.openPath(P.backups) },
    { label: 'Retry crashed processes', click: () => { if (supervisor) { supervisor.retry('api'); supervisor.retry('web'); } } },
  ];
}

module.exports = {
  ask,
  start,
  stop,
  health,
  caFingerprint,
  trayItems,
  isRunning: () => running,
  status: () => ({ lastStatus, children: supervisor ? supervisor.status() : {} }),
};
