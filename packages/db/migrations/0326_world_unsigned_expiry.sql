-- The expiry worker reads only unsigned preparations, not the fill history.
create index world_unsigned_expiry_idx on world_trade_attempts
  ((attempt_data->'lastValidBlockHeight'), user_id, request_id)
  where trade_state='prepared' and tx_signature is null
    and jsonb_typeof(attempt_data->'lastValidBlockHeight')='number';
