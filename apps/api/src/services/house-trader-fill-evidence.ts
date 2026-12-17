import type { Pool } from "@hunch/infra";
import {
  parsePolymarketAssetContext,
  type PolymarketAssetContext,
} from "@hunch/shared";
import type {
  PolymarketFillCandidate,
  PolymarketFillObservation,
} from "./verified-buy-observer.js";
import {
  matchesPolymarketTaker,
  type PolymarketTakerIdentity,
  type fetchPolymarketTrades,
} from "./polymarket-clob-l2.js";

export const HOUSE_MAX_FILL_EVIDENCE = 32;

/** Recheck the latest settlement first. A partial CLOB page can omit an
 * earlier group; consult old hints only for the missing signed amount. */
export async function verifyHouseFokReceipts(
  current: readonly string[],
  previous: readonly string[],
  signedMaker: bigint,
  read: (
    hash: string,
  ) => Promise<
    { cash: bigint; shares: bigint; maker: bigint } | { pending: string }
  >,
) {
  const hashes: string[] = [];
  let cash = 0n,
    shares = 0n,
    maker = 0n;
  for (const hash of new Set([...current, ...previous])) {
    const required = current.includes(hash);
    if (!required && maker >= signedMaker) break;
    const observed = await read(hash);
    if ("pending" in observed) {
      if (required) return observed;
      continue;
    }
    hashes.push(hash);
    cash += observed.cash;
    shares += observed.shares;
    maker += observed.maker;
  }
  if (maker !== signedMaker || maker <= 0n || shares <= 0n)
    return { pending: "polygon_fill_amount_mismatch" };
  return { hashes, cash, shares };
}

// Use the original action, not the last retry or another order's fill cursor.
// As in the user order sync, allow 30s for clock skew before submission.
export function houseTradeHistoryQuery(conditionId: string, createdAt: Date) {
  return {
    market: conditionId,
    after: Math.max(0, Math.floor(createdAt.getTime() / 1000) - 30),
  };
}

// Only an exact, confirmed revision of the same trade supersedes an older
// locator. Conflicts within the fresh response are still rejected.
function withoutReplacedTrades(
  prior: readonly PolymarketFillCandidate[],
  fresh: readonly PolymarketFillCandidate[],
) {
  const updated = new Set(
    fresh.flatMap((fill) =>
      fill.venue_trade_id &&
      fill.provider_status?.toUpperCase() === "CONFIRMED" &&
      transactionHash(fill.provider_tx_hash)
        ? [fill.venue_trade_id]
        : [],
    ),
  );
  return prior.filter(
    (fill) => !fill.venue_trade_id || !updated.has(fill.venue_trade_id),
  );
}

/** FOKs take liquidity. History provides only locators for the same signed
 * taker order; settlement still requires finalized receipts and full maker sum. */
export async function locateHouseExecution(
  input: PolymarketTakerIdentity & {
    local: readonly PolymarketFillCandidate[];
    remote: PolymarketFillObservation;
    hasSavedExecution: boolean;
    incompleteReceipt?: boolean;
    previousHashes?: readonly string[];
    rememberExecution?: () => Promise<void>;
    readHistory: () => ReturnType<typeof fetchPolymarketTrades>;
  },
) {
  const { local, remote, hasSavedExecution } = input;
  const previous = input.previousHashes ?? [];
  const fills = remote.state === "fills" ? remote.fills : [];
  const seen = (fill: PolymarketFillCandidate) =>
    fill.provider_status?.toUpperCase() !== "FAILED";
  if (!hasSavedExecution && fills.some(seen)) await input.rememberExecution?.();
  // A later CONFIRMED may replace an earlier transaction. Cached locators
  // bridge gaps only; never require both the superseded and current receipts.
  const resolved = resolveHouseFillLocators(
    fills.some(seen)
      ? withoutReplacedTrades(local, fills)
      : [
          ...local,
          ...previous.map((hash) => ({
            provider_tx_hash: hash,
            provider_status: null,
          })),
        ],
    remote,
    hasSavedExecution || previous.length > 0,
  );
  const direct =
    "hashes" in resolved && !fills.some(seen) && previous.length
      ? {
          hashes: [...new Set([...previous, ...resolved.hashes])],
          hintsOnly: true,
        }
      : resolved;
  // /order may omit associate_trades or reference a trade that /trades?id
  // does not yet return. A scoped history read can supply receipt locators,
  // never finality or proof of a zero fill. Avoid another request when the
  // local receipt candidate is sufficient; retry if its proof was incomplete.
  // Even with a lost ACK, don't release on a stale cancellation when scoped
  // history already contains the signed taker execution.
  const recoverIncomplete =
    (remote.state === "malformed" || remote.state === "terminal_zero_fill") &&
    (!("hashes" in direct) || input.incompleteReceipt);
  if (
    (remote.state !== "not_found" &&
      remote.state !== "fills" &&
      !recoverIncomplete) ||
    ("hashes" in direct && !input.incompleteReceipt && fills.some(seen)) ||
    ("pending" in direct &&
      (direct.pending === "fill_transaction_identity_conflict" ||
        direct.pending === "fill_evidence_limit_review"))
  )
    return direct;

  const history = await input.readHistory();
  if (!history.ok)
    return "hashes" in direct
      ? direct
      : { pending: "clob_history_unavailable" };
  const matches = history.trades.filter(
    (trade) =>
      trade.takerOrderId?.toLowerCase() === input.orderHash.toLowerCase(),
  );
  if (!matches.length) return direct;
  if (matches.length > HOUSE_MAX_FILL_EVIDENCE)
    return { pending: "fill_evidence_limit_review" };
  if (matches.some((trade) => !matchesPolymarketTaker(trade, input)))
    return { pending: "clob_evidence_identity_conflict" };
  if (
    "noFill" in direct &&
    matches.every((trade) => trade.status?.toUpperCase() === "FAILED")
  )
    return direct;
  if (
    !hasSavedExecution &&
    !fills.some(seen) &&
    matches.some((trade) => trade.status?.toUpperCase() !== "FAILED")
  )
    await input.rememberExecution?.();
  const latest = matches.map((trade) => ({
    venue_trade_id: trade.id,
    provider_tx_hash: trade.transactionHash,
    provider_status: trade.status,
  }));
  return resolveHouseFillLocators(
    withoutReplacedTrades(
      [...withoutReplacedTrades(local, fills), ...fills],
      latest,
    ),
    { state: "fills", fills: latest },
    hasSavedExecution,
  );
}
const transactionHash = (value: string | null) =>
  value && /^0x[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : null;

export const houseStoredOrderSql = `select id,venue_order_id,wallet_address,signer_address,token_id,side,
    order_payload->'assetContext' as asset_context,
    (coalesce(filled_size,0)>0 or lower(coalesce(status,'')) in
      ('matched','filled','partially_filled')) as has_execution
   from orders where order_hash=$1 and user_id=$2 and venue='polymarket' limit 2`;
export const houseStoredFillLocatorsSql = `select venue_trade_id,provider_tx_hash,provider_status from order_fills
   where order_id=$1 limit $2`;

type StoredHouseOrder =
  | {
      state: "ok";
      venueOrderId: string | null;
      fills: PolymarketFillCandidate[];
      hasExecution: boolean;
    }
  | { state: "conflict" | "limit" };

export async function readHouseStoredOrder(
  db: Pick<Pool, "query">,
  input: {
    userId: string;
    hash: string;
    owner: string;
    signer: string;
    asset: PolymarketAssetContext;
    side: "BUY" | "SELL";
  },
): Promise<StoredHouseOrder> {
  const { rows } = await db.query<{
    id: string;
    venue_order_id: string;
    wallet_address: string | null;
    signer_address: string | null;
    token_id: string | null;
    side: string | null;
    asset_context: unknown;
    has_execution: boolean;
  }>(houseStoredOrderSql, [input.hash, input.userId]);
  if (!rows.length)
    return { state: "ok", venueOrderId: null, fills: [], hasExecution: false };
  const [stored] = rows;
  const context = parsePolymarketAssetContext(stored.asset_context);
  const expected = parsePolymarketAssetContext(input.asset);
  if (
    rows.length !== 1 ||
    !stored.venue_order_id ||
    stored.wallet_address?.toLowerCase() !== input.owner.toLowerCase() ||
    stored.signer_address?.toLowerCase() !== input.signer.toLowerCase() ||
    stored.token_id !== input.asset.assetId ||
    stored.side?.toUpperCase() !== input.side ||
    !context ||
    !expected ||
    JSON.stringify(context) !== JSON.stringify(expected)
  )
    return { state: "conflict" };
  const { rows: fills } = await db.query<PolymarketFillCandidate>(
    houseStoredFillLocatorsSql,
    [stored.id, HOUSE_MAX_FILL_EVIDENCE + 1],
  );
  return fills.length > HOUSE_MAX_FILL_EVIDENCE
    ? { state: "limit" }
    : {
        state: "ok",
        venueOrderId: stored.venue_order_id,
        fills,
        hasExecution: stored.has_execution,
      };
}

// Acknowledgement hashes are only locations to read. They never authorize
// settlement without the exact finalized exchange and transfer evidence.
export function houseAcknowledgedTransactionHashes(
  payload: unknown,
  orderId: string,
  orderHash: string,
): string[] {
  if (
    orderId.toLowerCase() !== orderHash.toLowerCase() ||
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  )
    return [];
  const hashes = (payload as Record<string, unknown>).transactionsHashes;
  return readHouseTransactionHashes(hashes);
}

export function readHouseTransactionHashes(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > HOUSE_MAX_FILL_EVIDENCE)
    return [];
  const hashes = value.map((hash) =>
    typeof hash === "string" ? transactionHash(hash) : null,
  );
  if (hashes.some((hash) => hash === null)) return [];
  return [...new Set(hashes.filter((hash): hash is string => hash !== null))];
}

export function resolveHouseFillLocators(
  local: readonly PolymarketFillCandidate[],
  remote: PolymarketFillObservation,
  hasSavedExecution = false,
):
  | { hashes: string[]; hintsOnly?: boolean }
  | { pending: string }
  | { noFill: true } {
  if (remote.state === "identity_conflict")
    return { pending: "clob_evidence_identity_conflict" };
  const candidates = [
    ...local,
    ...(remote.state === "fills" ? remote.fills : []),
  ].filter((fill) => fill.provider_status?.toUpperCase() !== "FAILED");
  if (!candidates.length) {
    if (remote.state === "terminal_zero_fill")
      return hasSavedExecution
        ? { pending: "clob_zero_fill_conflicts_with_saved_execution" }
        : { noFill: true };
    return {
      pending:
        remote.state === "fills"
          ? "clob_fill_pending"
          : `clob_evidence_${remote.state}`,
    };
  }
  const byTrade = new Map<string, string>();
  const hashes = new Set<string>();
  for (const fill of candidates) {
    const hash = transactionHash(fill.provider_tx_hash);
    if (!hash) continue;
    hashes.add(hash);
    if (fill.venue_trade_id) {
      const previous = byTrade.get(fill.venue_trade_id);
      if (previous && previous !== hash)
        return { pending: "fill_transaction_identity_conflict" };
      byTrade.set(fill.venue_trade_id, hash);
    }
  }
  if (hashes.size > HOUSE_MAX_FILL_EVIDENCE)
    return { pending: "fill_evidence_limit_review" };
  if (
    candidates.some(
      (fill) =>
        !transactionHash(fill.provider_tx_hash) &&
        (!fill.venue_trade_id || !byTrade.has(fill.venue_trade_id)),
    )
  )
    return { pending: "fill_transaction_reference_pending" };
  return { hashes: [...hashes] };
}
