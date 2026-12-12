/**
 * F-BAK-06: a server PC switched off at 02:00 used to skip the nightly
 * backup silently. planCatchUp decides which missed window to run once.
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { lastFire, planCatchUp } = require('../../server/backup/catchUp');

const OFF = 240 * 60 * 1000; // Asia/Dubai
// Dubai wall-clock → Date
const dxb = (s) => new Date(new Date(`${s}Z`).getTime() - OFF);
const all = { '6h': true, nightly: true, weekly: true, monthly: true };

describe('backup catch-up', () => {
  it('finds the last scheduled fire time on the store clock', () => {
    const now = dxb('2026-12-09T09:30:00'); // Wednesday
    expect(lastFire('6h', now, OFF)).toEqual(dxb('2026-12-09T06:00:00'));
    expect(lastFire('nightly', now, OFF)).toEqual(dxb('2026-12-09T02:00:00'));
    expect(lastFire('nightly', dxb('2026-12-09T01:00:00'), OFF)).toEqual(dxb('2026-12-08T02:00:00'));
    expect(lastFire('weekly', now, OFF)).toEqual(dxb('2026-12-06T03:00:00')); // Sunday
    expect(lastFire('monthly', now, OFF)).toEqual(dxb('2026-12-01T04:00:00'));
    expect(lastFire('monthly', dxb('2026-01-01T03:00:00'), OFF)).toEqual(dxb('2025-12-01T04:00:00'));
  });

  it('PC off overnight: runs one full backup that also covers the 6h one', () => {
    const now = dxb('2026-12-09T08:05:00');
    const plan = planCatchUp({
      now, enabled: all, off: OFF,
      lastSuccess: {
        '6h': dxb('2026-12-08T18:00:00'),
        nightly: dxb('2026-12-08T02:00:00'),
        weekly: dxb('2026-12-06T03:00:00'),
        monthly: dxb('2026-12-01T04:00:00'),
      },
    });
    expect(plan).toEqual({ key: 'nightly', type: 'full', covers: ['nightly', '6h'] });
  });

  it('nothing missed → no catch-up', () => {
    const now = dxb('2026-12-09T09:30:00');
    expect(planCatchUp({
      now, enabled: all, off: OFF,
      lastSuccess: {
        '6h': dxb('2026-12-09T06:00:00'), nightly: dxb('2026-12-09T02:00:00'),
        weekly: dxb('2026-12-06T03:00:00'), monthly: dxb('2026-12-01T04:00:00'),
      },
    })).toBeNull();
  });

  it('prefers the biggest missed window and skips disabled schedules', () => {
    const now = dxb('2026-12-09T09:30:00');
    expect(planCatchUp({ now, enabled: all, off: OFF, lastSuccess: {} }).key).toBe('monthly');
    expect(planCatchUp({ now, enabled: { '6h': true }, off: OFF, lastSuccess: {} })).toEqual({ key: '6h', type: 'db_only', covers: ['6h'] });
  });

  it('does not race the real cron run right after a window opens', () => {
    const now = dxb('2026-12-09T02:05:00');
    const plan = planCatchUp({ now, enabled: { nightly: true }, off: OFF, lastSuccess: { nightly: dxb('2026-12-08T02:00:00') } });
    expect(plan).toBeNull();
  });

  it('ignores windows from before the install existed', () => {
    const now = dxb('2026-12-09T09:30:00');
    const plan = planCatchUp({ now, enabled: all, off: OFF, lastSuccess: {}, installedAt: dxb('2026-12-09T07:00:00') });
    expect(plan).toBeNull();
  });
});
