-- Unsigned v0 messages only. The first signature is a public Solana locator;
-- never retain the wallet-signed wire payload or use this table as an outbox.
create sequence world_trade_debit_revision;
create table world_trade_attempts (
  user_id uuid not null references users(id) on delete cascade,
  request_id uuid not null,
  wallet_address text not null,
  market_id text not null references unified_markets(id) on delete restrict,
  outcome_mint text not null,
  attempt_data jsonb not null,
  trade_state text not null default 'prepared' check (trade_state in
    ('prepared','submitted','filled','failed','expired','review','reviewed')),
  review_released_at timestamptz,
  debit_revision bigint,
  tx_signature text unique,
  actual_output numeric(20,0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key(user_id, request_id),
  check ((trade_state in ('prepared','expired')) = (tx_signature is null)),
  check ((trade_state = 'filled') = (actual_output is not null)),
  check (actual_output > 0)
);
alter sequence world_trade_debit_revision owned by world_trade_attempts.debit_revision;
create index world_trade_revision_idx on world_trade_attempts(wallet_address,debit_revision desc)
  where debit_revision is not null;
create index world_trade_market_idx on world_trade_attempts(market_id);
create index world_trade_wallet_idx on world_trade_attempts(user_id,wallet_address,updated_at desc,request_id);
create unique index world_trade_pending_idx on world_trade_attempts(wallet_address,outcome_mint)
  where trade_state in ('submitted','review');
create index world_trade_release_idx on world_trade_attempts(wallet_address,outcome_mint,review_released_at)
  where review_released_at is not null;
create index world_trade_due_idx on world_trade_attempts(updated_at,request_id)
  where trade_state in ('submitted','review');
create index world_trade_reviewed_idx on world_trade_attempts(review_released_at,updated_at)
  where trade_state='reviewed';
