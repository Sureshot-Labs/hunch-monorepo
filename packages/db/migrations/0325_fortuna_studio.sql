-- Automation starts disabled. Never reinterpret historical inbox rows as new.
alter table fortuna_sources add column automation jsonb,
 add column configured_at timestamptz, add column configured_by uuid;
alter table fortuna_inbox add column automated_at timestamptz;
alter table curated_feed_posts add column source_avatar_url text;
create table fortuna_history (
 run_id uuid primary key, started_at timestamptz not null, finished_at timestamptz,
 scheduled boolean not null, summary jsonb not null default '{}'
);
