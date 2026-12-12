'use strict';

// Keeps the server-mode children (API, Next) alive.
//   • restarts a child that exits, with exponential back-off,
//   • gives up after `maxFailures` crashes in a row that never reached
//     `stableAfterMs` of uptime (a crash loop — e.g. a migration failing on
//     bad data) and reports it instead of re-running the boot forever,
//   • stops children gracefully: a {type:'shutdown'} message, then kill
//     after a deadline.
//
// `spawn(name)` is injected and returns a child-like object:
//   on('exit', code => …), kill(), postMessage(msg) (optional), pid.
// Electron passes utilityProcess.fork; tests pass fakes.

const { EventEmitter } = require('events');

class Supervisor extends EventEmitter {
  constructor({
    spawn,
    maxFailures = 5,
    stableAfterMs = 60000,
    baseDelayMs = 1000,
    maxDelayMs = 30000,
    shutdownDeadlineMs = 15000,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    now = Date.now,
  }) {
    super();
    this.spawnFn = spawn;
    this.opts = { maxFailures, stableAfterMs, baseDelayMs, maxDelayMs, shutdownDeadlineMs };
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.now = now;
    this.children = new Map();
    this.stopping = false;
  }

  status() {
    const out = {};
    for (const [name, c] of this.children) {
      out[name] = { state: c.state, restarts: c.restarts, failures: c.failures, lastExitCode: c.lastExitCode };
    }
    return out;
  }

  start(name) {
    const entry = this.children.get(name) || { name, restarts: 0, failures: 0, lastExitCode: null };
    this.children.set(name, entry);
    entry.state = 'starting';
    entry.startedAt = this.now();
    entry.timer = null;
    const child = this.spawnFn(name);
    entry.child = child;
    entry.state = 'running';
    this.emit('start', name, child);
    child.on('exit', (code) => this.onExit(entry, child, code));
    return child;
  }

  onExit(entry, child, code) {
    if (entry.child !== child) return; // stale child
    entry.child = null;
    entry.lastExitCode = code;
    if (this.stopping || entry.state === 'stopping') {
      entry.state = 'stopped';
      this.emit('stopped', entry.name, code);
      return;
    }
    const uptime = this.now() - entry.startedAt;
    entry.failures = uptime >= this.opts.stableAfterMs ? 1 : entry.failures + 1;
    this.emit('exit', entry.name, code, entry.failures);
    if (entry.failures >= this.opts.maxFailures) {
      entry.state = 'failed';
      this.emit('gave-up', entry.name, code);
      return;
    }
    const delay = Math.min(this.opts.baseDelayMs * 2 ** (entry.failures - 1), this.opts.maxDelayMs);
    entry.state = 'backoff';
    entry.timer = this.setTimer(() => {
      entry.restarts += 1;
      this.start(entry.name);
    }, delay);
  }

  // Manual retry after a give-up (tray "Try again").
  retry(name) {
    const entry = this.children.get(name);
    if (!entry || entry.state !== 'failed') return false;
    entry.failures = 0;
    this.start(name);
    return true;
  }

  stopOne(name) {
    const entry = this.children.get(name);
    if (!entry) return Promise.resolve();
    if (entry.timer) { this.clearTimer(entry.timer); entry.timer = null; }
    const child = entry.child;
    if (!child) { entry.state = 'stopped'; return Promise.resolve(); }
    entry.state = 'stopping';
    return new Promise((resolve) => {
      const done = () => { this.clearTimer(killTimer); resolve(); };
      child.on('exit', done);
      const killTimer = this.setTimer(() => {
        try { child.kill(); } catch (_e) { /* already gone */ }
      }, this.opts.shutdownDeadlineMs);
      try {
        if (typeof child.postMessage === 'function') child.postMessage({ type: 'shutdown' });
        else child.kill();
      } catch (_e) {
        try { child.kill(); } catch (_e2) { /* gone */ }
      }
    });
  }

  // Stop in the given order (web first, then the API).
  async stopAll(order = [...this.children.keys()]) {
    this.stopping = true;
    for (const name of order) {
      // eslint-disable-next-line no-await-in-loop
      await this.stopOne(name);
    }
  }
}

module.exports = { Supervisor };
