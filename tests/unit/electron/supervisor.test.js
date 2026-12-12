import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const { Supervisor } = require('../../../electron/lib/supervisor');

function harness(opts = {}) {
  let t = 0;
  const timers = [];
  const spawned = [];
  const sup = new Supervisor({
    spawn: (name) => {
      const c = new EventEmitter();
      c.name = name;
      c.killed = false;
      c.messages = [];
      c.kill = () => { c.killed = true; setImmediate(() => c.emit('exit', 1)); };
      c.postMessage = (m) => { c.messages.push(m); if (opts.obeyShutdown !== false) setImmediate(() => c.emit('exit', 0)); };
      spawned.push(c);
      return c;
    },
    now: () => t,
    setTimer: (fn, ms) => { const h = { fn, at: t + ms, ms }; timers.push(h); return h; },
    clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
    maxFailures: 3,
    stableAfterMs: 60000,
    ...opts,
  });
  const advance = (ms) => {
    t += ms;
    for (const h of [...timers].sort((a, b) => a.at - b.at)) {
      if (h.at <= t) { timers.splice(timers.indexOf(h), 1); h.fn(); }
    }
  };
  return { sup, spawned, timers, advance };
}

describe('supervisor', () => {
  it('restarts a crashed child with growing back-off', () => {
    const { sup, spawned, timers, advance } = harness();
    sup.start('api');
    spawned[0].emit('exit', 1);
    expect(sup.status().api.state).toBe('backoff');
    expect(timers[0].ms).toBe(1000);
    advance(1000);
    expect(spawned).toHaveLength(2);
    spawned[1].emit('exit', 1);
    expect(timers[0].ms).toBe(2000);
  });

  it('gives up after maxFailures crashes that never got stable', () => {
    const { sup, spawned, advance } = harness();
    const gaveUp = [];
    sup.on('gave-up', (n) => gaveUp.push(n));
    sup.start('api');
    for (let i = 0; i < 3; i += 1) {
      spawned[spawned.length - 1].emit('exit', 1);
      advance(60000 - 1); // never reaches stableAfterMs of uptime
    }
    expect(gaveUp).toEqual(['api']);
    expect(sup.status().api.state).toBe('failed');
    expect(spawned).toHaveLength(3);
    expect(sup.retry('api')).toBe(true);
    expect(spawned).toHaveLength(4);
  });

  it('resets the failure count after a stable run', () => {
    const { sup, spawned, advance } = harness();
    sup.start('api');
    spawned[0].emit('exit', 1);
    advance(1000);
    advance(120000); // stable
    spawned[1].emit('exit', 1);
    expect(sup.status().api.failures).toBe(1);
  });

  it('stops gracefully with a shutdown message and does not restart', async () => {
    const { sup, spawned } = harness();
    sup.start('web');
    sup.start('api');
    await sup.stopAll(['web', 'api']);
    expect(spawned[0].messages).toEqual([{ type: 'shutdown' }]);
    expect(sup.status()).toMatchObject({ web: { state: 'stopped' }, api: { state: 'stopped' } });
  });

  it('kills a child that ignores the shutdown message after the deadline', async () => {
    const { sup, spawned, advance } = harness({ obeyShutdown: false, shutdownDeadlineMs: 5000 });
    sup.start('api');
    const p = sup.stopAll();
    advance(5000);
    await p;
    expect(spawned[0].killed).toBe(true);
  });
});
