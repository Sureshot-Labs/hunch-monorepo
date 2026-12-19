-- Privileged incident repair only. See docs/funding/world-network-recovery.md.
-- No wallet signing, no order retry. A timeout is NOT evidence of non-dispatch.
-- Bind every parameter using psql -v; an absent input fails before any write.
update world_network_payments as network_payment
set payment_state = 'failed',
    resolved_at = clock_timestamp(),
    manual_review_evidence = jsonb_build_object(
      'decision', 'privy_confirmed_no_broadcast',
      'providerCase', :'provider_case'::text,
      'evidenceSha256', :'evidence_sha256'::text,
      'reviewer', :'reviewer_id'::text,
      'operator', current_user,
      'reviewedAt', clock_timestamp()
    )
where network_payment.payment_key = :'payment_key'
  and network_payment.user_id = :'account_id'::uuid
  and network_payment.wallet_address = :'wallet_address'
  and network_payment.source_mint = :'source_mint'
  and network_payment.source_raw = :'source_raw'::numeric
  and network_payment.dispatch_started_at = :'dispatch_started_at'::timestamptz
  and network_payment.dispatch_deadline < clock_timestamp()
  and network_payment.payment_state = 'pending'
  and network_payment.manual_review_evidence is null
  and network_payment.source_signature is null
  and network_payment.destination_signature is null
  and network_payment.refund_raw is null
  and :'evidence_sha256' ~ '^[0-9a-f]{64}$'
  and :'provider_case' ~ '^[A-Za-z0-9_-]{4,96}$'
  and :'reviewer_id' ~ '^[A-Za-z0-9_.@-]{3,96}$'
  and :'reviewer_id' <> current_user
  and :'confirm_privy_no_broadcast' = network_payment.payment_key
returning payment_key, payment_state, resolved_at;
