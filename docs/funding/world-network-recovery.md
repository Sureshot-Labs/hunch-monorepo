# World network payment: uncertain dispatch

The API may have crashed after claiming a payment but before receiving a
signature. Never replay the operation. Expiry, an empty provider search, a
failed HTTP request, or an unchanged balance do not prove non-broadcast.

1. Inspect exactly one pending payment by payment_key under BEGIN READ ONLY.
   Record payment_key, user_id (account_id), wallet_address, source_mint,
   source_raw, dispatch_started_at (keep microseconds and timezone), and
   dispatch_deadline. Never copy request_ciphertext, authorization or signatures
   into an incident report. If dispatch never started, the worker retires the
   unclaimed row after the deadline; this procedure does not apply.
2. Verify the API process cannot still send this request. Check Privy by the
   exact payment_key reference, wallet and network. Check the original Relay
   request and finalized Solana wallet activity across the dispatch interval.
   If any source transfer or candidate signature exists, leave it to receipt
   reconciliation. Never use this procedure for a missing delivery or refund.
3. Require explicit provider confirmation of **no signing or broadcast and no
   possible later dispatch** for that exact reference. Keep evidence in the
   approved incident system and obtain independent operator review and explicit
   production authorization. If any evidence is uncertain, keep the hold.
4. An authorized operator with an individual database identity may bind the six
   identifying fields in step 1 (excluding the deadline), provider_case,
   evidence_sha256 (digest of the retained evidence), reviewer_id and
   confirm_privy_no_broadcast (full payment_key) as psql variables. Inspect the
   predicates in ops/world-network-no-broadcast.sql against the one row first.
   Run that file inside a transaction with ON_ERROR_STOP. Require exactly one
   returned row and inspect it before commit; roll back on any discrepancy.
   The command cannot send funds, resume an order or modify another payment.
5. Recheck status and spendable balance. A new review and user signature are
   required for any further transfer or trade.
