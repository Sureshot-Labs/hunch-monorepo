-- One atomic high-water mark for a complete events + markets walk. Repair
-- cursor is a lexical boundary, not a held market or financial reference.
create table venue_catalog_progress (
  venue text primary key,
  first_scan timestamptz not null,
  pending_walk jsonb,
  synced_through timestamptz,
  last_snapshot timestamptz,
  repair_after text not null default '',
  last_success timestamptz,
  last_mode text,
  stats jsonb
);
