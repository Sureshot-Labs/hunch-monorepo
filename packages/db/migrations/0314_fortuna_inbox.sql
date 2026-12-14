-- Private editorial staging only. Hints are external slugs, never catalog IDs.
create table fortuna_sources (
  handle text primary key,
  enabled boolean not null default true,
  account_slug text,
  display_name text,
  checked_at timestamptz,
  created_at timestamptz not null default now()
);
create table fortuna_inbox (
  tweet_id text primary key,
  author_handle text not null,
  source_url text not null,
  source_at timestamptz not null,
  original_text text not null,
  content_hash text not null,
  from_feed boolean not null,
  is_quote boolean not null,
  market_slugs text[] not null,
  decision text not null default 'pending',
  model_revision text,
  prompt_version text,
  dismissed boolean not null default false,
  draft_id uuid unique references curated_feed_posts(id),
  created_at timestamptz not null default now()
);
create index fortuna_queue_idx on fortuna_inbox(source_at desc,tweet_id desc)
 where not dismissed and draft_id is null;
create table fortuna_channels (
  channel_id text primary key,
  progress jsonb not null
);
create table fortuna_run (
  singleton boolean primary key default true check(singleton),
  run_id uuid,
  started_at timestamptz,
  finished_at timestamptz,
  scheduled_slot timestamptz,
  next_allowed_at timestamptz,
  run_summary jsonb not null default '{}'
);
insert into fortuna_run(singleton) values(true);
create table fortuna_cost (
  billing_date date primary key,
  spent_micros integer not null
);
