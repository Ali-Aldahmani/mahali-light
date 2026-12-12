-- Backup scheduler catch-up (F-BAK-06). On a desktop server PC that is
-- switched off overnight, node-cron simply never fires the 02:00 nightly
-- backup. The scheduler now checks at start-up which schedule windows were
-- missed, which needs to know when each schedule last succeeded.
ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS schedule_key VARCHAR(30);

CREATE INDEX IF NOT EXISTS idx_backup_jobs_schedule_success
  ON backup_jobs (schedule_key, completed_at DESC)
  WHERE status IN ('completed', 'partial');
