-- External source evidence, never catalog or publication references.
alter table fortuna_inbox
 add column fortuna_notes jsonb not null default '[]'::jsonb,
 add column match_report jsonb;
alter table fortuna_sources add column avatar_url text;
