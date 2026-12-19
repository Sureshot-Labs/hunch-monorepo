-- Nullable metadata: a historic unknown payout is eligible for a read-only receipt check.
alter table world_wallet_events
  add column receipt_retry_at timestamptz,
  add column pending_pnl_raw numeric;
create index world_unconfirmed_receipts_idx on world_wallet_events
  (receipt_retry_at nulls first, user_id, wallet_address, event_key)
  where activity_kind='redeem' and credited_raw is null and receiver_address=wallet_address;
create index world_receipt_signature_idx on world_wallet_events
  (user_id,wallet_address,split_part(event_key,':',2))
  where activity_kind='redeem';
