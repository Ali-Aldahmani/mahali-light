'use strict';

// Backup scheduler catch-up (F-BAK-06). node-cron fires only while the
// process is alive. A desktop server PC switched off at 02:00 silently
// skipped the nightly backup — a shop could go days without one. At start-up
// (and hourly) the scheduler asks this module which windows were missed
// since each schedule last succeeded, and runs ONE catch-up backup.
//
// Times are the store's wall clock. Asia/Dubai has no daylight saving, so a
// fixed offset is exact; STORE_UTC_OFFSET_MINUTES overrides it for tests.

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

function offsetMs(env = process.env) {
  const v = Number(env.STORE_UTC_OFFSET_MINUTES);
  return (Number.isFinite(v) ? v : 240) * 60 * 1000;
}

// Most recent scheduled fire time at or before `now` (Date), per schedule.
function lastFire(key, now, off = offsetMs()) {
  const local = new Date(now.getTime() + off); // read with getUTC* = store wall clock
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate();
  const at = (yy, mm, dd, hh) => new Date(Date.UTC(yy, mm, dd, hh) - off);
  let t;
  switch (key) {
    case '6h': {
      const h = Math.floor(local.getUTCHours() / 6) * 6;
      t = at(y, m, d, h);
      break;
    }
    case 'nightly':
      t = at(y, m, d, 2);
      if (t > now) t = new Date(t.getTime() - DAY);
      break;
    case 'weekly': {
      t = at(y, m, d - local.getUTCDay(), 3); // Sunday 03:00
      if (t > now) t = new Date(t.getTime() - 7 * DAY);
      break;
    }
    case 'monthly':
      t = at(y, m, 1, 4);
      if (t > now) t = at(y, m - 1, 1, 4);
      break;
    default:
      throw new Error(`unknown schedule ${key}`);
  }
  return t;
}

// Biggest first: a full backup also covers the database-only schedule.
const ORDER = ['monthly', 'weekly', 'nightly', '6h'];
const TYPE = { monthly: 'full', weekly: 'full', nightly: 'full', '6h': 'db_only' };

/**
 * @param {object} p
 * @param {Date} p.now
 * @param {Record<string, Date|null>} p.lastSuccess  last completed run per key
 * @param {Record<string, boolean>} p.enabled
 * @param {Date|null} p.installedAt  never "catch up" windows before the
 *        install existed (first boot of a fresh install)
 * @param {number} [p.graceMs]  a window is only missed once it is this old,
 *        so a catch-up never races the real cron run at start-up
 * @returns {{ key: string, type: string, covers: string[] } | null}
 */
function planCatchUp({ now, lastSuccess, enabled, installedAt = null, graceMs = 15 * 60 * 1000, off = offsetMs() }) {
  const missed = [];
  for (const key of ORDER) {
    if (!enabled[key]) continue;
    const fire = lastFire(key, now, off);
    if (now - fire < graceMs) continue; // cron is about to / just did run it
    if (installedAt && fire < installedAt) continue;
    const last = lastSuccess[key];
    if (!last || last < fire) missed.push(key);
  }
  if (missed.length === 0) return null;
  const key = missed[0];
  // A full catch-up also satisfies every smaller schedule that was missed.
  return { key, type: TYPE[key], covers: missed };
}

module.exports = { lastFire, planCatchUp, offsetMs };
