-- Single housekeeping cursor, not a reference to a market. The opaque
-- within-block sort key can outlive a removed row; never use it for deletion.
CREATE TABLE IF NOT EXISTS public.market_retention_progress (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  heap_block bigint NOT NULL DEFAULT 0,
  after_key text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_wrap_at timestamptz,
  scanned_blocks bigint NOT NULL DEFAULT 0,
  candidates bigint NOT NULL DEFAULT 0,
  candidates_today integer NOT NULL DEFAULT 0,
  removed bigint NOT NULL DEFAULT 0
);
