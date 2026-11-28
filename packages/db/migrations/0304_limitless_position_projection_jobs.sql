-- Derived work only: the durable order remains the sole execution record.
create table limitless_position_projection_jobs (
  order_id uuid primary key references orders(id) on delete cascade,
  -- An observed block keeps this exact wallet/token on the balance-based
  -- path, even for trade effects that arrive after recovery.
  due_at timestamptz default now(),
  observed_block bigint,
  wake_generation bigint not null default 0,
  attempts integer not null default 0,
  lease_token uuid,
  last_error_code text
);

create index limitless_position_projection_jobs_due_idx
  on limitless_position_projection_jobs (due_at, order_id)
  where due_at is not null;
