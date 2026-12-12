-- A stable identity for this shop's database (plan §9.2). Every backup
-- manifest records it, and a restore from a file compares it with the
-- running database: a backup of a different shop needs an explicit
-- confirmation. It travels with the data: restoring this shop's backup on a
-- new PC keeps the same identity.
CREATE TABLE IF NOT EXISTS shop_identity (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  shop_id UUID NOT NULL DEFAULT gen_random_uuid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO shop_identity (singleton) VALUES (TRUE) ON CONFLICT DO NOTHING;
