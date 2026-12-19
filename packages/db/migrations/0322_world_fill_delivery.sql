-- Only new, receipt-confirmed venue fills are enqueued by publishFill.
-- Do not replay old trades, conversions or notifications during rollout.
alter table world_trade_attempts add column fill_delivery_due_at timestamptz;
create index world_fill_delivery_due_idx on world_trade_attempts (fill_delivery_due_at,user_id,request_id)
  where fill_delivery_due_at is not null;
