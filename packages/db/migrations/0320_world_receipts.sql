alter table world_wallet_events add column accounted_pnl_raw numeric;
create index world_event_token_idx on world_wallet_events(outcome_id);
