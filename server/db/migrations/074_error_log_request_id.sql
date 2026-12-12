-- Plan §10.2: the API returns a requestId with every error; store it on the
-- row so "it failed at 2:05, request id abc" maps to exactly one entry.
ALTER TABLE error_logs ADD COLUMN IF NOT EXISTS request_id VARCHAR(64);
CREATE INDEX IF NOT EXISTS idx_error_logs_request_id ON error_logs (request_id) WHERE request_id IS NOT NULL;
