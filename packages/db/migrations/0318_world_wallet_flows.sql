-- Expand only the shared customer ledgers. Existing entries already satisfy the subsets.
alter table positions drop constraint positions_venue_check,
 add constraint positions_venue_check check (venue in ('polymarket','limitless','kalshi','hyperliquid','world')) not valid;
alter table orders drop constraint orders_venue_check,
 add constraint orders_venue_check check (venue in ('polymarket','limitless','kalshi','world')) not valid;
alter table executions drop constraint executions_venue_check,
 add constraint executions_venue_check check (venue in ('polymarket','limitless','kalshi','world')) not valid;
create unique index orders_world_signature_idx on orders(user_id,wallet_address,venue_order_id) where venue='world';
create table world_wallet_events (
  user_id uuid not null references users(id) on delete cascade,
  wallet_address text not null,
  event_key text not null,
  activity_kind text not null check(activity_kind in ('redeem','burn')),
  outcome_id text not null,
  quantity_raw numeric(20,0) not null,
  credited_raw numeric(20,0),
  receiver_address text,
  observed_at timestamptz not null,
  primary key(user_id,wallet_address,event_key)
);
create index world_wallet_events_latest on world_wallet_events(user_id,wallet_address,observed_at desc);
