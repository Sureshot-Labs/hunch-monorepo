import type { Pool } from "@hunch/infra";
import { normalizeLimitlessScopedTokenId } from "../../lib/limitless-token.js";
import {
  fetchEvmTransactionByHash,
  fetchEvmTransactionReceipt,
} from "../../services/polygon-rpc.js";
import { canonicalJsonHash } from "../persistence/canonical.js";
import { fundingSidecarRuntimeConfig } from "../runtime/sidecar-runtime-config.js";

export function fundedAmmFingerprint(input: {
  amountUsdRaw: string;
  marketAddress: string;
  marketId: string;
  signer: string;
  tokenId: string;
  transactionData: string;
}) {
  return canonicalJsonHash({
    amountUsdRaw: input.amountUsdRaw,
    executionPath: "limitless_amm",
    marketAddress: input.marketAddress.toLowerCase(),
    marketId: input.marketId,
    signer: input.signer.toLowerCase(),
    tokenId: normalizeLimitlessScopedTokenId(input.tokenId),
    transactionData: input.transactionData.toLowerCase(),
  });
}

type StalledBuy = {
  txHash: string | null;
  fingerprint: string;
  marketId: string;
  tokenId: string;
  amountUsdRaw: string;
};

// An expired consumer lease is not proof of failure. Keep the reservation
// fenced. Report exact Base evidence to support; neither sign nor replay.
export async function inspectStalledAmmBuy(
  db: Pick<Pool, "query">,
  operationId: string,
  now: Date,
  rpc = {
    transaction: fetchEvmTransactionByHash,
    receipt: fetchEvmTransactionReceipt,
  },
) {
  const { rows } = await db.query<StalledBuy>(
    `select ta.external_reference as "txHash", ta.canonical_fingerprint as fingerprint,
            ta.market_id as "marketId",ta.consumer_intent->>'marketContextId' as "tokenId",
            ta.consumer_intent#>>'{spend,raw}' as "amountUsdRaw"
       from balance_reservations br
       join funding_trade_attempts ta on ta.reservation_id=br.id
        and ta.operation_id=br.operation_id and ta.user_id=br.user_id
      where br.operation_id=$1 and br.mode='settled_for_consumer'
        and br.state='active' and br.expires_at <= $2
        and ta.execution_path='limitless_amm' and ta.venue_id='limitless'
        and ta.state in ('submission_started','ambiguous')
        and ta.broadcast_may_have_occurred and ta.claim_lease_until <= $2
      limit 1`,
    [operationId, now],
  );
  const buy = rows[0];
  if (!buy) return null;
  if (!buy.txHash) return "limitless_amm_missing_hash";
  if (!/^0x[0-9a-f]{64}$/i.test(buy.txHash))
    return "limitless_amm_unverified_reference";
  const request = {
    transactionHash: buy.txHash,
    rpcUrl: fundingSidecarRuntimeConfig.baseRpcUrl,
    timeoutMs: fundingSidecarRuntimeConfig.baseRpcTimeoutMs,
    maxAttempts: 1,
  };
  try {
    const [transaction, receipt] = await Promise.all([
      rpc.transaction(request),
      rpc.receipt(request),
    ]);
    if (!transaction || !receipt) return "limitless_amm_receipt_pending";
    // The reported hash is client-supplied. A successful batch/AA receipt
    // cannot by itself establish the inner call or its beneficiary.
    if (
      transaction.chainId !== 8453n ||
      !transaction.to ||
      transaction.value !== 0n ||
      fundedAmmFingerprint({
        ...buy,
        signer: transaction.from,
        marketAddress: transaction.to,
        transactionData: transaction.data,
      }) !== buy.fingerprint
    )
      return "limitless_amm_unverified_reference";
    return receipt.succeeded
      ? "limitless_amm_receipt_found"
      : "limitless_amm_receipt_reverted";
  } catch {
    return "limitless_amm_receipt_unavailable";
  }
}
