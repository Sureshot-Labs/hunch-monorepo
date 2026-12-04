import type { Pool } from "@hunch/infra";
import { parsePolymarketAssetContext } from "@hunch/shared";
import { isRecord } from "../lib/type-guards.js";
import type {
  ClaimedPurchase,
  PurchaseObservation,
  VerifiedPurchaseEvidence,
} from "./verified-buy.js";
import {
  EvidenceBudgetExhausted,
  observationFailureReason,
} from "./verified-buy.js";
import {
  combinePurchaseEvidence,
  parseEvmClobBuyEvidence,
  parseEvmAmmBuyEvidence,
} from "./verified-buy-evidence.js";
import {
  verifiedBuyFactsSchema,
  type VerifiedBuyFacts,
} from "../schemas/social-trade.js";
import {
  parseLimitlessOrderResult,
  isLimitlessTerminalRejectedStatus,
} from "./limitless-order-result.js";
import {
  resolveLimitlessClobEvidenceIdentity,
  limitlessClobFrozenContext,
  limitlessClobSubmittedPayloads,
  readLimitlessHistoryTxHashes,
} from "./limitless-clob-evidence-identity.js";
import { fetchLimitlessHistoryReceiptCandidates } from "../repos/limitless-history-receipt-locators.js";
import { resolveLimitlessReceiptFallback } from "./verified-buy-limitless-receipt.js";
import { readLimitlessAmmMarketAddress } from "./limitless-amm-address.js";
import type { AnchoredBuyReceiptObservation } from "./verified-buy-evm-receipt.js";
import {
  LIMITLESS_RECEIPT_SEARCH_KEY,
  readLimitlessReceiptSearch,
  type LimitlessReceiptSearchInput,
  type LimitlessReceiptSearch,
} from "./verified-buy-limitless-discovery.js";
type Db = Pick<Pool, "query">;
export type PolymarketFillCandidate = {
  provider_tx_hash: string | null;
  provider_status: string | null;
  venue_trade_id?: string | null;
  venue_fill_id?: string | null;
  id?: string;
};
export type PolymarketFillObservation =
  | { state: "fills"; fills: PolymarketFillCandidate[] }
  | { state: "terminal_zero_fill" }
  | { state: "unavailable" | "not_found" | "malformed" | "identity_conflict" };
export type VerifiedBuyObserverDependencies = {
  readLimitlessHistoryPage?: (
    scope: Parameters<
      typeof import("../funding/reconciliation/limitless-trade-attempt-reconciler.js").parseLimitlessDirectHistoryPage
    >[1],
  ) => Promise<
    ReturnType<
      typeof import("../funding/reconciliation/limitless-trade-attempt-reconciler.js").parseLimitlessDirectHistoryPage
    >
  >;
  maxEvidenceItems: number;
  assertEvidenceBudget?: (minimumReads: number) => void;
  limitlessPositionContract: string;
  limitlessExchangeAddress: string;
  /** Execution status only. Never feed an unfinalized receipt into accounting. */
  readRecentCopyReceipt?: (
    hash: string,
  ) => ReturnType<
    typeof import("./verified-buy-evm-receipt.js").readCopyExecutionReceipt
  >;
  readLimitlessReceipt?: (
    hash: string,
    anchor: { blockNumber: number; blockHash: string } | undefined,
    anchorOnly?: boolean,
  ) => Promise<AnchoredBuyReceiptObservation>;
  discoverLimitlessTransactions?: (
    input: LimitlessReceiptSearchInput,
  ) => Promise<{
    checkpoint: LimitlessReceiptSearch;
    reads: number;
    failure?: unknown;
  }>;
  solanaCollateralMint: string;
  /** Configured-chain reader: return null unless the receipt's block is canonical and finalized. */
  readEvmReceipt: (
    chainId: number,
    hash: string,
  ) => Promise<{
    receipt: unknown;
    timestamp: string;
    canonicalBlock?: { number: number; hash: string };
  } | null>;
  readFinalizedSolanaTransaction: (signature: string) => Promise<unknown>;
  readLimitlessOrder: (input: {
    providerOrderId: string | null;
    clientOrderId: string | null;
  }) => Promise<unknown>;
  readDflowOrder: (signature: string) => Promise<unknown>;
  readPolymarketFills: (input: {
    userId: string;
    owner: string;
    signer: string;
    orderHash: string;
    tokenId: string;
  }) => Promise<PolymarketFillObservation>;
};

type ObservedEvmReceipt = Awaited<
  ReturnType<VerifiedBuyObserverDependencies["readEvmReceipt"]>
>;
// Used only for oversized COLLATERAL FOK locator sets. Finalized reads can
// cover several worker passes; a missing read is still unknown after a pass.
const collateralLocatorProgress = new Map<
  string,
  { observed: ObservedEvmReceipt; checkedAt: number }
>();
const MAX_LOCATOR_PROGRESS = 256;
function saveCollateralLocatorProgress(
  hash: string,
  observed: ObservedEvmReceipt,
) {
  collateralLocatorProgress.delete(hash);
  if (collateralLocatorProgress.size >= MAX_LOCATOR_PROGRESS) {
    const oldest = collateralLocatorProgress.keys().next();
    if (!oldest.done) collateralLocatorProgress.delete(oldest.value);
  }
  collateralLocatorProgress.set(hash, { observed, checkedAt: Date.now() });
}

const pending = (
  reason: string,
  invalidatedEvidenceIds: string[] = [],
): PurchaseObservation => ({
  state: "pending",
  reason,
  ...(invalidatedEvidenceIds.length ? { invalidatedEvidenceIds } : {}),
});
function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
function root(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}
function failedReceipt(receipt: unknown, txHash: string): boolean {
  const record = root(receipt);
  return (
    String(record.hash ?? record.transactionHash).toLowerCase() ===
      txHash.toLowerCase() &&
    (record.status === 0 || record.status === "0x0")
  );
}
export function terminalZeroFill(input: {
  status: string | null;
  filledQuantity: string | null;
  evidenceCount: number;
}): boolean {
  return (
    ["CANCELLED", "CANCELED", "EXPIRED", "UNMATCHED", "NO_FILL"].includes(
      input.status?.toUpperCase() ?? "",
    ) &&
    /^0+(?:\.0+)?$/.test(input.filledQuantity ?? "") &&
    input.evidenceCount === 0
  );
}

export type VerifiedBuySourceRow = {
  id: string;
  user_id: string;
  venue: string;
  wallet_address: string | null;
  order_hash: string | null;
  venue_order_id: string | null;
  token_id: string | null;
  side: string | null;
  order_payload: unknown;
  client_order_id: string | null;
  tx_signature: string | null;
  market_id: string | null;
  outcome: string | null;
  expiration_time: Date | null;
  market_metadata: unknown;
  input_mint: string | null;
  output_mint: string | null;
  signer_address?: string | null;
  verified_buy_facts?: unknown;
  posted_at?: Date | null;
  order_type?: string | null;
};

/** Only read paths are injected. This module has no API env/auth/executor imports. */
export function createVerifiedBuyObserver(
  db: Db,
  deps: VerifiedBuyObserverDependencies,
) {
  return async (claim: ClaimedPurchase): Promise<PurchaseObservation> => {
    const source =
      claim.purchaseRef.kind === "order"
        ? await db.query<VerifiedBuySourceRow>(
            `select purchase_row.id, purchase_row.user_id, purchase_row.venue,
          purchase_row.wallet_address, purchase_row.signer_address,purchase_row.order_hash, purchase_row.venue_order_id,
          purchase_row.token_id, purchase_row.side, purchase_row.order_payload, purchase_row.verified_buy_facts,
          purchase_row.posted_at, purchase_row.order_type,
          coalesce(purchase_row.order_payload->>'clientOrderId',purchase_row.order_payload->'submitted'->>'clientOrderId',
            purchase_row.order_payload->'_hunchSubmitted'->>'clientOrderId') as client_order_id,
          null::text as tx_signature, token_row.market_id, token_row.side as outcome,
          market_row.expiration_time, market_row.metadata as market_metadata,
          null::text as input_mint, null::text as output_mint
        from orders purchase_row left join unified_tokens token_row on token_row.token_id = purchase_row.token_id
        left join unified_markets market_row on market_row.id = token_row.market_id
        where purchase_row.id = $1 and purchase_row.user_id = $2`,
            [claim.purchaseRef.id, claim.userId],
          )
        : await db.query<VerifiedBuySourceRow>(
            `select purchase_row.id, purchase_row.user_id, purchase_row.venue,
          purchase_row.wallet_address, null::text as order_hash, purchase_row.venue_order_id,
          token_row.token_id, purchase_row.side, null::jsonb as order_payload, null::text as client_order_id, purchase_row.verified_buy_facts,
          purchase_row.tx_signature, purchase_row.unified_market_id as market_id, token_row.side as outcome,
          market_row.expiration_time, market_row.metadata as market_metadata,
          purchase_row.input_mint, purchase_row.output_mint
        from executions purchase_row
        left join unified_tokens token_row on token_row.token_id = 'sol:' || purchase_row.output_mint
          and token_row.market_id = purchase_row.unified_market_id
        left join unified_markets market_row on market_row.id = purchase_row.unified_market_id
        where purchase_row.id = $1 and purchase_row.user_id = $2`,
            [claim.purchaseRef.id, claim.userId],
          );
    return observeVerifiedBuySource(db, deps, source.rows[0]);
  };
}

export async function observeVerifiedBuySource(
  db: Db,
  deps: VerifiedBuyObserverDependencies,
  row: VerifiedBuySourceRow | undefined,
  options?: { verifyOnlyKnownLimitlessLocator?: boolean },
): Promise<PurchaseObservation> {
  if (!row || row.side?.toUpperCase() !== "BUY" || !row.wallet_address)
    return pending("purchase_identity_missing");
  const payload = root(row.order_payload);
  let context = parsePolymarketAssetContext(payload.assetContext);
  if (!context && row.venue === "polymarket" && row.token_id) {
    // Append-only historical binding, not today's replaceable token mapping.
    // Ambiguous ledger identities remain pending rather than guessing a generation.
    const bindings = await db.query<{ context: unknown }>(
      `select jsonb_build_object(
        'contextVersion',1,'chainId',chain_id,'positionContract',position_contract,'assetId',asset_id,'marketId',market_id,
        'protocolVersion',protocol_version,'assetKind',asset_kind,'conditionId',condition_id,
        'outcomeIndex',outcome_index,'negRisk',neg_risk,'exchangeAddress',exchange_address,
        'orderDomainVersion',order_domain_version,'conditionalAssetType',conditional_asset_type) as context
        from polymarket_asset_bindings where asset_id=$1 order by chain_id,position_contract limit 2`,
      [row.token_id],
    );
    if (bindings.rows.length === 1)
      context = parsePolymarketAssetContext(bindings.rows[0]?.context);
  }
  const marketId = context?.marketId ?? row.market_id;
  const tokenId = context?.assetId ?? row.token_id;
  const outcome = context
    ? context.outcomeIndex === 0
      ? "YES"
      : "NO"
    : row.outcome;
  if (
    !marketId ||
    !tokenId ||
    (outcome !== "YES" && outcome !== "NO") ||
    !["polymarket", "limitless", "kalshi"].includes(row.venue)
  )
    return pending("instrument_binding_missing");
  let instrument: VerifiedBuyFacts["instrument"] = {
    venue: row.venue as VerifiedBuyFacts["instrument"]["venue"],
    marketId,
    tokenId,
    outcome,
    generation: context
      ? `${context.chainId}:${context.positionContract.toLowerCase()}:${context.protocolVersion}`
      : row.venue === "kalshi"
        ? `solana:mainnet:${tokenId}`
        : `8453:${deps.limitlessPositionContract.toLowerCase()}:${tokenId}`,
    expiry: row.expiration_time?.toISOString() ?? null,
  };
  if (row.venue === "polymarket") {
    if (
      !context ||
      context.assetId !== row.token_id ||
      !row.order_hash ||
      !/^0x[0-9a-f]{64}$/i.test(row.order_hash)
    )
      return pending("frozen_order_binding_missing");
    const validHash = (value: string | null): value is string =>
      value !== null && /^0x[0-9a-f]{64}$/i.test(value);
    const previousHashes = new Set<string>();
    const previousEvidenceByHash = new Map<string, string[]>();
    if (row.verified_buy_facts != null) {
      const parsed = verifiedBuyFactsSchema.safeParse(row.verified_buy_facts);
      const expectedKey = `polymarket:${context.chainId}:${context.exchangeAddress.toLowerCase()}:${row.order_hash.toLowerCase()}`;
      if (
        !parsed.success ||
        parsed.data.canonicalPurchaseKey !== expectedKey ||
        parsed.data.owner.toLowerCase() !== row.wallet_address.toLowerCase() ||
        (
          ["venue", "marketId", "tokenId", "outcome", "generation"] as const
        ).some((field) => parsed.data.instrument[field] !== instrument[field])
      )
        return pending("previous_proof_identity_conflict");
      for (const id of parsed.data.evidenceIds) {
        const match = /^(\d+):(0x[0-9a-f]{64}):(0|[1-9]\d*)$/i.exec(id);
        const evidenceHash = match?.[2];
        if (
          !match ||
          !evidenceHash ||
          match[1] !== String(context.chainId) ||
          !Number.isSafeInteger(Number(match[3]))
        )
          return pending("previous_proof_identity_conflict");
        previousHashes.add(evidenceHash.toLowerCase());
        previousEvidenceByHash.set(evidenceHash.toLowerCase(), [
          ...(previousEvidenceByHash.get(evidenceHash.toLowerCase()) ?? []),
          id,
        ]);
      }
      // Expiry is part of the frozen snapshot, not today's mutable market data.
      instrument = parsed.data.instrument;
    }
    // Acquire this exact purchase's known source ONCE. A raw fill-count LIMIT
    // would silently lose concrete candidates; repeated materialized pages cost
    // O(N²/pageSize). Memory is O(this order's fill rows), never the global queue.
    const source = await db.query<PolymarketFillCandidate>(
      `select id, venue_fill_id, venue_trade_id, provider_tx_hash, provider_status
       from order_fills where order_id=$1`,
      [row.id],
    );
    const fills = source.rows.map((fill) => ({ ...fill }));
    const knownHashes = new Set(previousHashes);
    for (const fill of fills) {
      if (
        validHash(fill.provider_tx_hash) &&
        fill.provider_status?.toUpperCase() !== "FAILED"
      )
        knownHashes.add(fill.provider_tx_hash.toLowerCase());
      if (knownHashes.size > deps.maxEvidenceItems)
        throw new EvidenceBudgetExhausted(
          knownHashes.size,
          deps.maxEvidenceItems,
        );
    }
    let discovery: PolymarketFillObservation | null = null;
    const unresolved = (fill: PolymarketFillCandidate) =>
      fill.provider_status?.toUpperCase() !== "FAILED" &&
      !validHash(fill.provider_tx_hash);
    if ((!fills.length && !previousHashes.size) || fills.some(unresolved)) {
      discovery = await deps.readPolymarketFills({
        userId: row.user_id,
        owner: row.wallet_address,
        signer: row.signer_address ?? row.wallet_address,
        orderHash: row.order_hash,
        tokenId,
      });
      if (discovery.state === "fills") {
        for (const remote of discovery.fills) {
          // Only the same provider trade may fill a missing local identity.
          const matching = remote.venue_trade_id
            ? fills.filter(
                (fill) => fill.venue_trade_id === remote.venue_trade_id,
              )
            : [];
          for (const local of matching) {
            if (
              validHash(local.provider_tx_hash) &&
              validHash(remote.provider_tx_hash) &&
              local.provider_tx_hash.toLowerCase() !==
                remote.provider_tx_hash.toLowerCase()
            )
              return pending("provider_order_identity_conflict");
            if (
              unresolved(local) &&
              (validHash(remote.provider_tx_hash) ||
                remote.provider_status?.toUpperCase() === "FAILED")
            ) {
              local.provider_tx_hash = remote.provider_tx_hash;
              local.provider_status = remote.provider_status;
            }
          }
          if (!matching.length) fills.push(remote);
        }
      }
    }
    // A failed settlement attempt is not evidence against another actual fill
    // of the same order. Only surviving candidates contribute purchase proof.
    const candidates = fills.filter(
      (fill) => fill.provider_status?.toUpperCase() !== "FAILED",
    );
    const hasUnresolvedFill = candidates.some(unresolved);
    const parts: VerifiedPurchaseEvidence[] = [];
    const hashes = new Set([
      ...previousHashes,
      ...candidates.flatMap((fill) =>
        validHash(fill.provider_tx_hash)
          ? [fill.provider_tx_hash.toLowerCase()]
          : [],
      ),
    ]);
    if (!hashes.size) {
      if (hasUnresolvedFill)
        return pending("fill_transaction_identity_missing");
      if (fills.length && !candidates.length)
        return { state: "revoked", reason: "provider_fill_failed" };
      if (discovery?.state === "terminal_zero_fill")
        return { state: "revoked", reason: "provider_terminal_zero_fill" };
      if (discovery && discovery.state !== "fills")
        return pending(`provider_evidence_${discovery.state}`);
      return pending("fill_transaction_identity_missing");
    }
    if (hashes.size > deps.maxEvidenceItems)
      throw new EvidenceBudgetExhausted(hashes.size, deps.maxEvidenceItems);
    deps.assertEvidenceBudget?.(hashes.size * 3);
    const invalidatedEvidenceIds: string[] = [];
    let incompleteReason: string | null = null;
    for (const hash of hashes) {
      let observed: Awaited<
        ReturnType<VerifiedBuyObserverDependencies["readEvmReceipt"]>
      >;
      try {
        observed = await deps.readEvmReceipt(context.chainId, hash);
      } catch (error) {
        incompleteReason = observationFailureReason(error);
        if (error instanceof EvidenceBudgetExhausted) break;
        continue;
      }
      if (!observed) {
        incompleteReason ??= hasUnresolvedFill
          ? "fill_transaction_identity_missing"
          : !previousHashes.size &&
              candidates.some(
                (fill) => fill.provider_status?.toUpperCase() !== "CONFIRMED",
              )
            ? "provider_settlement_pending"
            : "receipt_pending";
        continue;
      }
      if (failedReceipt(observed.receipt, hash)) {
        invalidatedEvidenceIds.push(
          ...(previousEvidenceByHash.get(hash) ?? []),
        );
        continue;
      }
      const evidence = parseEvmClobBuyEvidence({
        receipt: observed.receipt,
        txHash: hash,
        owner: row.wallet_address,
        orderHash: row.order_hash,
        exchangeAddress: context.exchangeAddress,
        positionContract: context.positionContract,
        tokenId,
        chainId: context.chainId,
        instrument,
        purchasedAt: observed.timestamp,
      });
      if (!evidence) {
        incompleteReason ??= hasUnresolvedFill
          ? "fill_transaction_identity_missing"
          : "receipt_exact_fill_unavailable";
        continue;
      }
      parts.push(evidence);
    }
    // Known incomplete identity prevents publishing totals, but must not prevent
    // canonicality reads of already-known proof locators above.
    if (incompleteReason)
      return pending(incompleteReason, invalidatedEvidenceIds);
    if (hasUnresolvedFill)
      return pending(
        "fill_transaction_identity_missing",
        invalidatedEvidenceIds,
      );
    if (!parts.length)
      return { state: "revoked", reason: "finalized_receipt_failed" };
    const facts = combinePurchaseEvidence(parts);
    return facts
      ? { state: "verified", facts }
      : pending("evidence_identity_conflict");
  }
  if (row.venue === "limitless") {
    const ammMatch = row.venue_order_id?.match(/^amm:(0x[0-9a-f]{64}):/i);
    if (ammMatch?.[1]) {
      const marketAddress = readLimitlessAmmMarketAddress(
        row.market_metadata,
        payload.marketAddress,
      );
      if (!marketAddress) return pending("amm_contract_missing");
      const observed = await deps.readEvmReceipt(8453, ammMatch[1]);
      if (!observed) return pending("receipt_pending");
      if (failedReceipt(observed.receipt, ammMatch[1]))
        return { state: "revoked", reason: "finalized_receipt_failed" };
      const evidence = parseEvmAmmBuyEvidence({
        receipt: observed.receipt,
        txHash: ammMatch[1],
        owner: row.wallet_address,
        marketAddress,
        positionContract: deps.limitlessPositionContract,
        tokenId: tokenId.replace(/^limitless:/, ""),
        outcomeIndex: outcome === "YES" ? 0 : 1,
        chainId: 8453,
        instrument,
        purchasedAt: observed.timestamp,
      });
      const facts = evidence && combinePurchaseEvidence([evidence]);
      return facts
        ? { state: "verified", facts }
        : pending("amm_exact_fill_unavailable");
    }
    const frozen = limitlessClobFrozenContext(payload);
    const frozenCollateralFok =
      row.order_type === "FOK" &&
      isRecord(frozen) &&
      Object.hasOwn(frozen, "collateralFeeModule");
    let status: Record<string, unknown> = {};
    try {
      status = root(
        await deps.readLimitlessOrder({
          providerOrderId: row.venue_order_id,
          clientOrderId: row.client_order_id,
        }),
      );
    } catch (error) {
      if (!frozenCollateralFok || error instanceof EvidenceBudgetExhausted)
        throw error;
    }
    if (frozenCollateralFok && (row.venue_order_id || row.client_order_id)) {
      const exactLocatorOnly =
        options?.verifyOnlyKnownLimitlessLocator === true &&
        Boolean(
          row.venue_order_id &&
          row.order_hash &&
          /^0x[0-9a-f]{64}$/i.test(row.order_hash),
        );
      // Lost-response Copy: a provider status/tx hash is merely one
      // locator. Never revoke from a hash that does not prove this order.
      const exactFound =
        status.status === "found" &&
        (!row.client_order_id ||
          status.clientOrderId === row.client_order_id) &&
        (!row.venue_order_id || status.orderId === row.venue_order_id);
      const providerOrderId =
        row.venue_order_id ?? (exactFound ? text(status.orderId) : null);
      const identity = resolveLimitlessClobEvidenceIdentity({
        orderPayload: payload,
        marketMetadata: row.market_metadata,
        legacyExchangeAddress: deps.limitlessExchangeAddress,
        providerOrder: {},
      });
      if (!identity) return pending("signed_order_identity_missing");
      const candidates = exactLocatorOnly
        ? []
        : await fetchLimitlessHistoryReceiptCandidates(db, {
            userId: row.user_id,
            walletAddress: row.wallet_address,
            tokenId,
            side: "BUY",
            clientOrderId: row.client_order_id,
            providerOrderId,
          });
      const hashes = new Map<string, string>();
      const prior = verifiedBuyFactsSchema.safeParse(row.verified_buy_facts);
      const priorIds = new Map<string, string[]>();
      if (
        !exactLocatorOnly &&
        providerOrderId &&
        prior.success &&
        prior.data.owner.toLowerCase() === row.wallet_address.toLowerCase() &&
        prior.data.canonicalPurchaseKey ===
          `limitless:clob:8453:${providerOrderId}` &&
        (
          ["venue", "marketId", "tokenId", "outcome", "generation"] as const
        ).every((field) => prior.data.instrument[field] === instrument[field])
      )
        for (const id of prior.data.evidenceIds) {
          const hash = /^8453:(0x[0-9a-f]{64}):(0|[1-9]\d*)$/i
            .exec(id)?.[1]
            ?.toLowerCase();
          if (!hash) return pending("previous_proof_identity_conflict");
          priorIds.set(hash, [...(priorIds.get(hash) ?? []), id]);
          hashes.set(hash, providerOrderId);
        }
      if (
        row.venue_order_id &&
        row.order_hash &&
        /^0x[0-9a-f]{64}$/i.test(row.order_hash)
      )
        hashes.set(row.order_hash.toLowerCase(), row.venue_order_id);
      if (row.venue_order_id && !exactLocatorOnly)
        for (const hash of readLimitlessHistoryTxHashes(payload))
          hashes.set(hash, row.venue_order_id);
      const providerHash = exactFound
        ? parseLimitlessOrderResult(status).txHash
        : null;
      if (!exactLocatorOnly && providerOrderId && providerHash)
        hashes.set(providerHash.toLowerCase(), providerOrderId);
      for (const candidate of candidates) {
        if (
          providerOrderId &&
          candidate.provider_order_id &&
          candidate.provider_order_id !== providerOrderId
        )
          continue;
        const orderId = providerOrderId ?? candidate.provider_order_id;
        if (!orderId) continue;
        const prior = hashes.get(candidate.tx_hash);
        if (prior && prior !== orderId)
          return pending("provider_order_identity_conflict");
        hashes.set(candidate.tx_hash, orderId);
      }
      if (hashes.size) {
        const receiptCap = Math.min(4, deps.maxEvidenceItems);
        const progressive = hashes.size > receiptCap;
        if (!progressive) deps.assertEvidenceBudget?.(hashes.size * 3);
        let receiptReads = 0;
        let coverageIncomplete = false;
        let priorProofUnavailable = false;
        const parts: VerifiedPurchaseEvidence[] = [];
        const invalidated: string[] = [];
        let receiptPending = false;
        let receiptReadFailure: string | null = null;
        for (const [hash, orderId] of hashes) {
          const cached = progressive
            ? collateralLocatorProgress.get(hash)
            : undefined;
          const reuse =
            cached &&
            Date.now() - cached.checkedAt <
              (cached.observed ? 15 * 60_000 : 60_000);
          if (progressive && !reuse && receiptReads >= receiptCap) {
            coverageIncomplete = true;
            priorProofUnavailable ||= priorIds.has(hash);
            continue;
          }
          if (progressive && !reuse) {
            try {
              deps.assertEvidenceBudget?.(3);
            } catch (error) {
              if (!(error instanceof EvidenceBudgetExhausted) || !parts.length)
                throw error;
              coverageIncomplete = true;
              priorProofUnavailable ||= priorIds.has(hash);
              continue;
            }
            receiptReads++;
          }
          const observed = reuse
            ? cached.observed
            : await deps.readEvmReceipt(8453, hash).catch((error: unknown) => {
                if (error instanceof EvidenceBudgetExhausted) throw error;
                receiptReadFailure = observationFailureReason(error);
                return null;
              });
          if (progressive && !reuse)
            saveCollateralLocatorProgress(hash, observed);
          if (!observed) {
            // The finalized reader returns null for a missing or not-yet-
            // finalized receipt. No exact fill has been checked in that case.
            receiptPending = true;
            if (progressive) coverageIncomplete = true;
            priorProofUnavailable ||= priorIds.has(hash);
            continue;
          }
          if (failedReceipt(observed.receipt, hash)) {
            invalidated.push(...(priorIds.get(hash) ?? []));
            continue;
          }
          const proof = parseEvmClobBuyEvidence({
            receipt: observed.receipt,
            txHash: hash,
            owner: row.wallet_address,
            orderHash: identity.orderHash,
            providerOrderId: orderId,
            exchangeAddress: identity.exchangeAddress,
            positionContract: deps.limitlessPositionContract,
            tokenId: tokenId.replace(/^limitless:/, ""),
            chainId: 8453,
            instrument,
            purchasedAt: observed.timestamp,
          });
          if (proof) parts.push(proof);
          else invalidated.push(...(priorIds.get(hash) ?? []));
        }
        const facts =
          parts.length === 1 ? combinePurchaseEvidence(parts) : null;
        if (parts.length > 1)
          return pending("receipt_locator_conflict", invalidated);
        // One exact finalized single-settlement FOK is positive proof despite
        // unrelated/unavailable hashes. Do not ignore a prior verified receipt
        // that is itself now unavailable or infer a negative from a partial read.
        if (coverageIncomplete && (!facts || priorProofUnavailable))
          return pending("receipt_locator_coverage_pending", invalidated);
        return facts
          ? { state: "verified", facts }
          : invalidated.length > 0
            ? {
                state: "revoked",
                reason: "receipt_exact_fill_unavailable",
                invalidatedEvidenceIds: invalidated,
              }
            : pending(
                receiptReadFailure ??
                  (receiptPending
                    ? "receipt_pending"
                    : "receipt_exact_fill_unavailable"),
              );
      }
    }
    if (
      status.status === "not_found" &&
      status.orderId === row.venue_order_id &&
      (!row.client_order_id || status.clientOrderId === row.client_order_id)
    ) {
      const fallback = resolveLimitlessReceiptFallback({
        payload,
        providerOrderId: row.venue_order_id,
        clientOrderId: row.client_order_id,
        owner: row.wallet_address,
        tokenId: tokenId.replace(/^limitless:/, ""),
        marketMetadata: row.market_metadata,
        legacyExchangeAddress: deps.limitlessExchangeAddress,
      });
      let search: LimitlessReceiptSearch | undefined;
      let transactionHashes: string[];
      const identity = fallback.ready ? fallback : fallback.discoveryIdentity;
      if (!fallback.ready) {
        if (
          !identity ||
          row.order_type !== "FOK" ||
          !row.posted_at ||
          !Number.isFinite(row.posted_at.getTime())
        )
          return pending(fallback.reason);
        const searchInput: LimitlessReceiptSearchInput = {
          ...identity,
          owner: row.wallet_address,
          tokenId,
          generation: instrument.generation,
          postedAt: row.posted_at.toISOString(),
          checkpoint: limitlessClobSubmittedPayloads(payload).find((part) =>
            Object.hasOwn(part, LIMITLESS_RECEIPT_SEARCH_KEY),
          )?.[LIMITLESS_RECEIPT_SEARCH_KEY],
        };
        search = readLimitlessReceiptSearch(searchInput) ?? undefined;
        if (!search?.transactions.length) {
          if (!deps.discoverLimitlessTransactions)
            return pending(fallback.reason);
          try {
            const discovered =
              await deps.discoverLimitlessTransactions(searchInput);
            search = discovered.checkpoint;
            if (discovered.failure)
              return {
                ...pending(observationFailureReason(discovered.failure)),
                limitlessReceiptSearch: search,
              };
          } catch (error) {
            return {
              ...pending(observationFailureReason(error)),
              ...(search ? { limitlessReceiptSearch: search } : {}),
            };
          }
        }
        transactionHashes = search.transactions;
        if (!transactionHashes.length)
          return {
            ...pending("receipt_locator_search_pending"),
            limitlessReceiptSearch: search,
          };
      } else transactionHashes = [fallback.txHash];
      if (!identity) return pending("signed_order_identity_missing");
      const withSearch = (
        observation: PurchaseObservation,
      ): PurchaseObservation => ({
        ...observation,
        ...(search ? { limitlessReceiptSearch: search } : {}),
      });
      try {
        deps.assertEvidenceBudget?.(
          transactionHashes.reduce(
            (sum, hash) => sum + (search?.anchorChecks.includes(hash) ? 1 : 3),
            0,
          ),
        );
      } catch (error) {
        if (!search) throw error;
        return withSearch(pending(observationFailureReason(error)));
      }
      const parts: VerifiedPurchaseEvidence[] = [];
      let incompleteReason: string | null = null;
      const invalidatedIds: string[] = [];
      const rejectedLocators = new Set<string>();
      const orphanedBlocks: number[] = [];
      const previousProof = verifiedBuyFactsSchema.safeParse(
        row.verified_buy_facts,
      );
      const previousIds = (txHash: string) =>
        previousProof.success &&
        previousProof.data.owner.toLowerCase() ===
          row.wallet_address?.toLowerCase() &&
        previousProof.data.canonicalPurchaseKey ===
          `limitless:clob:8453:${identity.providerOrderId}` &&
        previousProof.data.instrument.generation === instrument.generation &&
        previousProof.data.instrument.marketId === instrument.marketId &&
        previousProof.data.instrument.tokenId === instrument.tokenId &&
        previousProof.data.instrument.outcome === instrument.outcome
          ? previousProof.data.evidenceIds.filter((value) =>
              value.startsWith(`8453:${txHash.toLowerCase()}:`),
            )
          : [];
      try {
        for (const txHash of transactionHashes) {
          let observed;
          try {
            if (deps.readLimitlessReceipt) {
              const anchored = await deps.readLimitlessReceipt(
                txHash,
                search?.anchors[txHash],
                search?.anchorChecks.includes(txHash),
              );
              if (anchored.state === "anchor_pending" && search) {
                search = {
                  ...search,
                  anchorChecks: [...new Set([...search.anchorChecks, txHash])],
                };
                incompleteReason ??= "receipt_anchor_check_pending";
                continue;
              }
              if (search)
                search = {
                  ...search,
                  anchorChecks: search.anchorChecks.filter(
                    (hash) => hash !== txHash,
                  ),
                };
              if (anchored.state === "orphaned") {
                rejectedLocators.add(txHash);
                invalidatedIds.push(...previousIds(txHash));
                const anchor = search?.anchors[txHash];
                if (anchor) orphanedBlocks.push(anchor.blockNumber);
                continue;
              }
              observed = anchored.state === "finalized" ? anchored : null;
            } else observed = await deps.readEvmReceipt(8453, txHash);
          } catch (error) {
            incompleteReason ??= observationFailureReason(error);
            continue;
          }
          if (!observed) {
            incompleteReason ??= "receipt_pending";
            continue;
          }
          const prior = verifiedBuyFactsSchema.safeParse(
            row.verified_buy_facts,
          );
          const priorIds =
            prior.success &&
            prior.data.owner.toLowerCase() ===
              row.wallet_address.toLowerCase() &&
            prior.data.canonicalPurchaseKey ===
              `limitless:clob:8453:${identity.providerOrderId}` &&
            prior.data.instrument.generation === instrument.generation &&
            prior.data.instrument.marketId === instrument.marketId &&
            prior.data.instrument.tokenId === instrument.tokenId &&
            prior.data.instrument.outcome === instrument.outcome
              ? prior.data.evidenceIds.filter((value) =>
                  value.startsWith(`8453:${txHash.toLowerCase()}:`),
                )
              : [];
          if (failedReceipt(observed.receipt, txHash)) {
            invalidatedIds.push(...priorIds);
            rejectedLocators.add(txHash);
            const anchor = search?.anchors[txHash];
            if (
              anchor &&
              observed.canonicalBlock &&
              (anchor.blockNumber !== observed.canonicalBlock.number ||
                anchor.blockHash !== observed.canonicalBlock.hash.toLowerCase())
            )
              orphanedBlocks.push(anchor.blockNumber);
            continue;
          }
          // A stale locator to a failed attempt is not a definitive rejection of
          // this purchase while the provider itself reports absence. Retry safely.
          const evidence = parseEvmClobBuyEvidence({
            receipt: observed.receipt,
            txHash,
            owner: row.wallet_address,
            orderHash: identity.orderHash,
            providerOrderId: identity.providerOrderId,
            exchangeAddress: identity.exchangeAddress,
            positionContract: deps.limitlessPositionContract,
            tokenId: tokenId.replace(/^limitless:/, ""),
            chainId: 8453,
            instrument,
            purchasedAt: observed.timestamp,
          });
          if (!evidence) {
            incompleteReason ??= "receipt_exact_fill_unavailable";
            invalidatedIds.push(...priorIds);
            rejectedLocators.add(txHash);
            const anchor = search?.anchors[txHash];
            if (
              anchor &&
              observed.canonicalBlock &&
              (anchor.blockNumber !== observed.canonicalBlock.number ||
                anchor.blockHash !== observed.canonicalBlock.hash.toLowerCase())
            )
              orphanedBlocks.push(anchor.blockNumber);
            continue;
          }
          if (
            search &&
            observed.canonicalBlock &&
            Number.isSafeInteger(observed.canonicalBlock.number) &&
            observed.canonicalBlock.number >= 0 &&
            /^0x[0-9a-f]{64}$/i.test(observed.canonicalBlock.hash)
          ) {
            search = {
              ...search,
              anchors: {
                ...search.anchors,
                [txHash]: {
                  blockNumber: observed.canonicalBlock.number,
                  blockHash: observed.canonicalBlock.hash.toLowerCase(),
                },
              },
            };
          }
          parts.push(evidence);
        }
        if (search && rejectedLocators.size) {
          search = {
            ...search,
            transactions: search.transactions.filter(
              (hash) => !rejectedLocators.has(hash),
            ),
            anchorChecks: search.anchorChecks.filter(
              (hash) => !rejectedLocators.has(hash),
            ),
            anchors: Object.fromEntries(
              Object.entries(search.anchors).filter(
                ([hash]) => !rejectedLocators.has(hash),
              ),
            ),
          };
          if (!search.transactions.length && orphanedBlocks.length)
            search = {
              ...search,
              phase: "restart",
              nextBlock: Math.max(
                search.lowerBlock,
                Math.min(...orphanedBlocks),
              ),
            };
          if (
            !search.transactions.length &&
            incompleteReason === "receipt_exact_fill_unavailable"
          )
            incompleteReason = "receipt_locator_search_pending";
        }
        if (incompleteReason)
          return withSearch(pending(incompleteReason, invalidatedIds));
        if (!parts.length)
          return withSearch(
            invalidatedIds.length
              ? {
                  state: "revoked",
                  reason:
                    search && !search.transactions.length
                      ? "receipt_locator_search_pending"
                      : "finalized_receipt_failed",
                  invalidatedEvidenceIds: invalidatedIds,
                }
              : pending(
                  search && !search.transactions.length
                    ? "receipt_locator_search_pending"
                    : "receipt_exact_fill_unavailable",
                ),
          );
        const facts = combinePurchaseEvidence(parts);
        return withSearch(
          facts
            ? { state: "verified", facts }
            : pending("evidence_identity_conflict"),
        );
      } catch (error) {
        return withSearch(
          pending(observationFailureReason(error), invalidatedIds),
        );
      }
    }
    if (
      frozenCollateralFok ||
      status.status !== "found" ||
      (row.client_order_id && status.clientOrderId !== row.client_order_id)
    )
      return pending("provider_order_pending");
    const providerOrderId = text(status.orderId);
    if (
      !providerOrderId ||
      (row.venue_order_id &&
        !row.venue_order_id.startsWith("client:") &&
        providerOrderId !== row.venue_order_id)
    )
      return pending("provider_order_identity_conflict");
    const data = root(status.data),
      wrapper = root(data.order),
      order = root(wrapper.order ?? data.order);
    const execution = root(wrapper.execution ?? data.execution);
    const parsedOrder = parseLimitlessOrderResult(status);
    const totals = root(execution.totalsRaw);
    const matches =
      wrapper.makerMatches ?? data.makerMatches ?? order.makerMatches;
    if (
      parsedOrder.explicitNoFill ||
      (isLimitlessTerminalRejectedStatus(parsedOrder.status) &&
        parsedOrder.matched === false &&
        terminalZeroFill({
          status: parsedOrder.status,
          filledQuantity: text(totals.contractsGross),
          evidenceCount: Array.isArray(matches) ? matches.length : -1,
        }) &&
        /^0+$/.test(text(totals.usdGross) ?? "") &&
        !text(execution.txHash))
    )
      return { state: "revoked", reason: "provider_terminal_zero_fill" };
    if (
      ["FAILED", "REVERTED"].includes(
        String(execution.settlementStatus).toUpperCase(),
      )
    )
      return { state: "revoked", reason: "provider_settlement_failed" };
    const hash = parsedOrder.txHash;
    const identity = resolveLimitlessClobEvidenceIdentity({
      orderPayload: payload,
      marketMetadata: row.market_metadata,
      legacyExchangeAddress: deps.limitlessExchangeAddress,
      providerOrder: order,
    });
    if (!identity) return pending("signed_order_identity_missing");
    if (
      !hash ||
      !["MINED", "CONFIRMED"].includes(
        String(execution.settlementStatus).toUpperCase(),
      )
    )
      return pending("provider_settlement_pending");
    const observed = await deps.readEvmReceipt(8453, hash);
    if (!observed) return pending("receipt_pending");
    if (failedReceipt(observed.receipt, hash))
      return { state: "revoked", reason: "finalized_receipt_failed" };
    const evidence = parseEvmClobBuyEvidence({
      receipt: observed.receipt,
      txHash: hash,
      owner: row.wallet_address,
      orderHash: identity.orderHash,
      providerOrderId,
      exchangeAddress: identity.exchangeAddress,
      positionContract: deps.limitlessPositionContract,
      tokenId: tokenId.replace(/^limitless:/, ""),
      chainId: 8453,
      instrument,
      purchasedAt: observed.timestamp,
    });
    const facts = evidence && combinePurchaseEvidence([evidence]);
    return facts
      ? { state: "verified", facts }
      : pending("receipt_exact_fill_unavailable");
  }
  // Deprecated venue: no speculative provider field names become verified money.
  return pending("dflow_evidence_unsupported");
}
