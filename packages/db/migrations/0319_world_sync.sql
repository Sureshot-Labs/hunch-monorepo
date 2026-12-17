create table world_wallet_sync (
  wallet_address text primary key,
  sync_revision bigint not null default nextval('world_trade_debit_revision'),
  updated_at timestamptz not null default now()
);
