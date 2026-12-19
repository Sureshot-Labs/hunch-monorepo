-- One in-flight Relay network payment per wallet, across tabs and devices.
-- No signatures to submit are retained; recovery can only observe receipts.
create table world_network_payments (
  payment_key text primary key,
  user_id uuid not null references users(id) on delete restrict,
  wallet_address text not null,
  source_location_id text not null,
  native_location_id text not null,
  fee_lamports bigint not null check(fee_lamports>=0),
  refund_raw numeric(20,0),
  refund_mint text,
  source_mint text not null,
  source_raw numeric(20,0) not null check (source_raw>0),
  minimum_lamports bigint not null check (minimum_lamports>0),
  request_ciphertext text not null,
  source_signature text unique,
  destination_signature text unique,
  payment_state text not null default 'pending'
    check(payment_state in ('pending','confirmed','refunded','partial_refund','failed')),
  dispatch_deadline timestamptz not null,
  dispatch_started_at timestamptz,
  created_at timestamptz not null default now(),
  next_observation_at timestamptz not null default now(),
  manual_review_evidence jsonb,
  resolved_at timestamptz
);
create unique index world_one_pending_payment_idx on world_network_payments(wallet_address)
  where payment_state='pending';
create index world_due_payment_idx on world_network_payments(next_observation_at,payment_key)
  where payment_state='pending';
create index world_user_payment_idx on world_network_payments(user_id,created_at desc);
