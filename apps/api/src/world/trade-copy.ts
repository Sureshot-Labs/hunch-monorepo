import type { Pool, PoolClient } from "pg";
import { canonicalJsonHash } from "../funding/persistence/canonical.js";
import { copyPurchaseIsTimelySql } from "../services/copy-purchase-timing.js";
import { ensure, type Terms } from "./trade-contract.js";
import type { Scope } from "./trade-store.js";

// The World journal owns recovery. Never send a Solana copy to an EVM repair lane.
const providerRef = (signature: string) => "world:solana:mainnet:" + signature;
export async function retainWorldCopy(
  db: PoolClient,
  s: Scope,
  t: Terms,
  signature: string,
  messageHash: string,
) {
  const sourceRef = t.sourceRef;
  if (!sourceRef) return;
  ensure(t.side === "BUY" && !t.cashConversion, "invalid_copy");
  const { resolveCopySource } = await import("../services/social-copy.js");
  const { instrument, revision } = await resolveCopySource(
    db,
    s.userId,
    sourceRef,
  );
  ensure(
    instrument.venue === "world" &&
      instrument.marketId === t.marketId &&
      instrument.tokenId === t.tokenId &&
      instrument.outcome === t.outcome &&
      instrument.expiry === t.copyExpiry &&
      instrument.generation === "solana:mainnet:" + t.tokenId,
    "copy_instrument_mismatch",
  );
  const snapshot = {
    sourceRef,
    instrument,
    policyRevision: revision,
    submission: { walletAddress: s.wallet, positionOwner: s.wallet },
  };
  await db.query(
    `insert into copy_attributions
    (copier_user_id,source_thesis_id,source_ai_note_id,source_snapshot,instrument,idempotency_key,
    payload_hash,prepared_fingerprint,provider_reference,created_at,submission_started_at,repair_due_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp(),clock_timestamp(),now()+interval '1 day')`,
    [
      s.userId,
      sourceRef.kind === "thesis" ? sourceRef.id : null,
      sourceRef.kind === "hunch" ? sourceRef.id : null,
      snapshot,
      instrument,
      t.requestId,
      canonicalJsonHash(t),
      messageHash,
      providerRef(signature),
    ],
  );
}

export async function finishWorldCopy(
  db: PoolClient,
  s: Scope,
  signature: string,
  blockTime?: number,
) {
  if (blockTime == null) {
    await db.query(
      `update copy_attributions set repair_due_at=now()+interval '1 minute'
      where copier_user_id=$1 and provider_reference=$2 and state='pending' and instrument->>'venue'='world'`,
      [s.userId, providerRef(signature)],
    );
    return;
  }
  const timely = copyPurchaseIsTimelySql("to_timestamp($3)", "ca.created_at");
  await db.query(
    `update copy_attributions ca set
    state=case when ${timely} then 'confirmed' else 'revoked' end,
    order_id=wo.id,canonical_purchase_key=ca.provider_reference,
    confirmed_at=case when ${timely} then now() end,updated_at=now(),repair_due_at='infinity'
    from orders wo where ca.copier_user_id=$1 and ca.provider_reference=$2
      and ca.state='pending' and ca.instrument->>'venue'='world'
      and wo.user_id=$1 and wo.venue='world' and wo.venue_order_id=$4
      and wo.side='BUY' and wo.status='filled' and wo.wallet_address=$5
      and ca.instrument->>'tokenId'=wo.token_id`,
    [s.userId, providerRef(signature), blockTime ?? null, signature, s.wallet],
  );
}
export async function failWorldCopy(
  db: PoolClient,
  s: Scope,
  signature: string,
) {
  await db.query(
    `update copy_attributions set state='failed',updated_at=now(),repair_due_at='infinity'
    where copier_user_id=$1 and provider_reference=$2 and state='pending' and instrument->>'venue'='world'`,
    [s.userId, providerRef(signature)],
  );
}

// Retry only receipt evidence, never the order. The review acknowledgement
// retires attribution after the same one-day horizon as journal recovery.
export async function dueWorldCopies(pool: Pool) {
  const batch = await pool.query<
    Scope & { id: string; signature: string; expired: boolean }
  >(`
    with due_world_copy as (
      select ca.id from copy_attributions ca
      join world_trade_attempts linked on linked.user_id=ca.copier_user_id
        and linked.request_id::text=lower(ca.idempotency_key)
        and ca.provider_reference='world:solana:mainnet:'||linked.tx_signature
      where ca.copier_user_id is not null and ca.state='pending' and ca.instrument->>'venue'='world'
        and ca.order_id is null and ca.execution_id is null and ca.repair_due_at<=now()
      order by ca.repair_due_at,ca.id limit 4 for update of ca skip locked
    )
    update copy_attributions ca set repair_due_at=now()+interval '2 minutes'
    from due_world_copy batch_row,world_trade_attempts wa
    where ca.id=batch_row.id and wa.user_id=ca.copier_user_id
      and wa.request_id::text=lower(ca.idempotency_key) and ca.provider_reference='world:solana:mainnet:'||wa.tx_signature
    returning wa.user_id as "userId",wa.wallet_address as wallet,wa.request_id as id,
      wa.tx_signature as signature,wa.trade_state='reviewed' and wa.review_released_at<=now()-interval '1 day' as expired`);
  return batch.rows;
}
