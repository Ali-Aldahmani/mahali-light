-- Migration 076: per-user preferences (profile menu > Settings).
--
-- One row per user, created on the first save; a user without a row gets
-- the defaults. Each preference is its own checked column, so a bad value
-- can never be stored and each setting affects only the user who chose it.

CREATE TABLE IF NOT EXISTS user_preferences (
  user_id    UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  font_size  VARCHAR(12) NOT NULL DEFAULT 'regular'
             CHECK (font_size IN ('very_small', 'small', 'regular', 'large', 'very_large')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
