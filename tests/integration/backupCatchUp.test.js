/**
 * F-BAK-06 against real PostgreSQL: the scheduler's catch-up reads each
 * schedule's last success (backup_jobs.schedule_key, migration 072) and
 * runs one backup for a missed window — and none when nothing was missed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
const enabled = Boolean(process.env.INVOICE_TEST_PG_PORT);

describe.skipIf(!enabled)('backup catch-up on real PostgreSQL', () => {
  let db, admin, scheduler, backupService;
  const database = `backup_catchup_${randomUUID().replaceAll('-', '')}`;
  let created = false;

  beforeAll(async () => {
    Object.assign(process.env, {
      PGHOST: '127.0.0.1', PGPORT: process.env.INVOICE_TEST_PG_PORT,
      PGUSER: process.env.INVOICE_TEST_PG_USER || 'postgres',
      PGPASSWORD: process.env.INVOICE_TEST_PG_PASSWORD || '', PGDATABASE: database,
    });
    const { Pool } = require('pg');
    admin = new Pool({ database: 'postgres' });
    await admin.query(`CREATE DATABASE ${database}`);
    created = true;
    db = require('../../server/db/postgres');
    await require('../../server/db/migrate').runMigrations();
    scheduler = require('../../server/backup/scheduler');
    backupService = require('../../server/backup/backupService');
    await db.query(`INSERT INTO backup_settings DEFAULT VALUES`).catch(() => {});
    await db.query(`UPDATE backup_settings SET schedule_6h_enabled = true, schedule_nightly_enabled = true,
                     schedule_weekly_enabled = false, schedule_monthly_enabled = false`);
    // Pretend the install is old enough for every window to count.
    await db.query(`UPDATE _migrations SET ran_at = NOW() - INTERVAL '60 days'`);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (db) await db.getPool().end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    if (admin) await admin.end();
  });

  it('runs the nightly backup it missed while the PC was off', async () => {
    const run = vi.spyOn(backupService, 'runBackup').mockResolvedValue({ status: 'completed' });
    const plan = await scheduler.runCatchUp();
    expect(plan.key).toBe('nightly');
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ type: 'full', scheduleKey: 'nightly', triggeredBy: 'scheduled' }));
  });

  it('does nothing once both schedules have a recent success', async () => {
    const run = vi.spyOn(backupService, 'runBackup').mockResolvedValue({ status: 'completed' });
    run.mockClear();
    for (const key of ['nightly', '6h']) {
      await db.query(
        `INSERT INTO backup_jobs (job_number, type, status, triggered_by, schedule_key, completed_at)
         VALUES ($1, 'full', 'completed', 'scheduled', $2, NOW())`,
        [`T-${key}-${Date.now()}`, key],
      );
    }
    expect(await scheduler.runCatchUp()).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
});
