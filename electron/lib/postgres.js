'use strict';

// Bundled PostgreSQL manager (server mode). Owns initdb, start/stop and the
// app database on a private cluster:
//   • loopback only, non-default port (never 5432 — may collide with another
//     PostgreSQL on the PC, and the test bootstrap probes it),
//   • random superuser password (scram-sha-256 for every connection),
//   • server-side timeouts so a stuck session can't hold locks forever.
// No 'electron' import — testable with any PostgreSQL bin directory.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DEFAULT_PORT = 54329;
const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);

function run(bin, args, { timeoutMs = 120000, env } = {}) {
  return new Promise((resolve, reject) => {
    // stdio 'ignore' on stdin and a log file for the server itself: on
    // Windows, a postmaster that inherits our pipes keeps them open forever.
    const child = spawn(bin, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${path.basename(bin)} timed out: ${out.trim()}`));
    }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else {
        const err = new Error(`${path.basename(bin)} exited ${code}: ${out.trim()}`);
        err.exitCode = code;
        err.output = out;
        reject(err);
      }
    });
  });
}

class PostgresManager {
  constructor({ binDir, dataDir, logFile, port = DEFAULT_PORT, password, user = 'postgres', database = 'mahali_light' }) {
    if (!binDir || !dataDir || !password) throw new Error('binDir, dataDir and password are required');
    this.binDir = binDir;
    this.dataDir = dataDir;
    this.logFile = logFile || path.join(dataDir, '..', 'logs', 'postgres.log');
    this.port = port;
    this.password = password;
    this.user = user;
    this.database = database;
  }

  bin(name) { return path.join(this.binDir, exe(name)); }

  isInitialized() {
    return fs.existsSync(path.join(this.dataDir, 'PG_VERSION'));
  }

  async init() {
    if (this.isInitialized()) return false;
    // initdb must create the data folder itself. Started by an administrator
    // (UAC off, or an elevated launch) PostgreSQL drops its admin rights; a
    // folder we made beforehand is then owned by Administrators and initdb
    // fails with "could not change permissions ... Permission denied".
    fs.mkdirSync(path.dirname(this.dataDir), { recursive: true });
    if (fs.existsSync(this.dataDir)) {
      if (fs.readdirSync(this.dataDir).length === 0) {
        fs.rmdirSync(this.dataDir);
      } else {
        // Left by an earlier attempt that failed part-way: keep it aside.
        fs.renameSync(this.dataDir, `${this.dataDir}.failed-${Date.now()}`);
      }
    }
    const pwFile = path.join(os.tmpdir(), `bytecra-pw-${process.pid}-${Date.now()}`);
    fs.writeFileSync(pwFile, this.password, { mode: 0o600 });
    try {
      await run(this.bin('initdb'), [
        '-D', this.dataDir,
        '-U', this.user,
        `--pwfile=${pwFile}`,
        '-A', 'scram-sha-256',
        '-E', 'UTF8',
        '--locale=C',
      ]);
    } finally {
      fs.rmSync(pwFile, { force: true });
    }
    fs.appendFileSync(
      path.join(this.dataDir, 'postgresql.conf'),
      [
        '',
        '# --- Bytecra POS (managed by the desktop app) ---',
        "listen_addresses = '127.0.0.1'",
        `port = ${this.port}`,
        'max_connections = 50',
        "idle_in_transaction_session_timeout = '5min'",
        "password_encryption = 'scram-sha-256'",
        "timezone = 'Asia/Dubai'",
        'logging_collector = off',
        '',
      ].join('\n'),
    );
    return true;
  }

  async isRunning() {
    try {
      await run(this.bin('pg_ctl'), ['status', '-D', this.dataDir], { timeoutMs: 15000 });
      return true;
    } catch (err) {
      if (err.exitCode === 3 || err.exitCode === 4) return false;
      throw err;
    }
  }

  async start() {
    if (await this.isRunning()) return false;
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    await run(this.bin('pg_ctl'), [
      'start', '-w', '-t', '60',
      '-D', this.dataDir,
      '-l', this.logFile,
      '-o', `-p ${this.port}`,
    ], { timeoutMs: 90000 });
    return true;
  }

  async stop() {
    if (!(await this.isRunning())) return false;
    await run(this.bin('pg_ctl'), ['stop', '-w', '-m', 'fast', '-t', '60', '-D', this.dataDir], { timeoutMs: 90000 });
    return true;
  }

  connection() {
    return {
      host: '127.0.0.1',
      port: this.port,
      user: this.user,
      password: this.password,
      database: this.database,
    };
  }

  // Environment the API child needs to reach this database and run backups.
  env() {
    return {
      PGHOST: '127.0.0.1',
      PGPORT: String(this.port),
      PGUSER: this.user,
      PGPASSWORD: this.password,
      PGDATABASE: this.database,
      MAHALI_PG_BIN_DIR: this.binDir,
    };
  }

  async ensureDatabase() {
    const { Client } = require('pg');
    const client = new Client({ ...this.connection(), database: 'postgres' });
    await client.connect();
    try {
      const { rows } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [this.database]);
      if (rows.length) return false;
      // Identifier is our own constant, not user input; still quote it.
      await client.query(`CREATE DATABASE "${this.database.replace(/"/g, '""')}" ENCODING 'UTF8' TEMPLATE template0`);
      return true;
    } finally {
      await client.end();
    }
  }

  // Init (first run) → start → create the app database.
  async up() {
    const created = await this.init();
    await this.start();
    await this.ensureDatabase();
    return { created };
  }
}

module.exports = { PostgresManager, DEFAULT_PORT, run };
