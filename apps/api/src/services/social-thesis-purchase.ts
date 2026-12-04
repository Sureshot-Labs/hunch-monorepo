import {
  buildPolymarketAssetContext,
  parsePolymarketAssetContext,
  parsePolymarketMarketAssets,
} from "@hunch/shared";
import type { DbQuery } from "../db.js";
import {
  filledOrderThesisSnapshotSchema,
  type FilledOrderThesisSnapshot,
} from "../schemas/social-trade.js";
import { buildSocialInstrument } from "./social-instrument.js";
import { isRecord } from "../lib/type-guards.js";
import {
  compareSocialDecimal,
  multiplySocialDecimal,
} from "./social-primitives.js";

const decimal = /^\d+(?:\.\d+)?$/;
function parseReportedFill(size: string | null, price: string | null) {
  if (
    !size ||
    !price ||
    !decimal.test(size) ||
    !decimal.test(price) ||
    compareSocialDecimal(size, "0") <= 0 ||
    compareSocialDecimal(price, "0") <= 0 ||
    compareSocialDecimal(price, "1") > 0
  )
    return null;
  return { size, price, notional: multiplySocialDecimal(size, price) };
}

/** Use the saved outcome for social publication and Copy source identity.
 * Neither initiating a new trade nor settling the original uses this snapshot. */
export async function readFilledOrderThesisSnapshot(
  db: DbQuery,
  input: {
    userId: string;
    orderId: string;
    limitlessPositionContract?: string;
    lock?: boolean;
  },
): Promise<{
  snapshot: FilledOrderThesisSnapshot;
  notionalHint: string | null;
  eventId: string | null;
} | null> {
  const { rows } = await db.query<{
    venue: string;
    token_id: string;
    market_id: string;
    event_id: string | null;
    outcome: "YES" | "NO";
    expiration_time: Date | null;
    metadata: unknown;
    asset_context: unknown;
    purchased_at: Date | null;
    filled_size: string | null;
    average_fill_price: string | null;
    size: string | null;
    price: string | null;
    provider_order_id: string | null;
    order_hash: string | null;
    settlement_mode: string | null;
  }>(
    `select purchase_row.venue,token_row.token_id,token_row.market_id,
       token_row.side as outcome,market_row.event_id,market_row.expiration_time,market_row.metadata,
       purchase_row.order_payload->'assetContext' as asset_context,
       purchase_row.filled_size::text,purchase_row.average_fill_price::text,
       purchase_row.size::text,purchase_row.price::text,
       purchase_row.venue_order_id as provider_order_id,purchase_row.order_hash,
       purchase_row.order_payload->>'settlementMode' as settlement_mode,
       coalesce(purchase_row.filled_at,purchase_row.posted_at) as purchased_at
     from orders purchase_row
     join unified_tokens token_row on token_row.token_id=purchase_row.token_id and token_row.venue=purchase_row.venue
     join unified_markets market_row on market_row.id=token_row.market_id and market_row.venue=purchase_row.venue
     where purchase_row.id=$1 and purchase_row.user_id=$2 and purchase_row.side='BUY'
       and purchase_row.venue in ('limitless','polymarket')
       and lower(btrim(purchase_row.status)) in ('filled','matched')
     ${input.lock ? "for update of purchase_row" : ""}`,
    [input.orderId, input.userId],
  );
  const row = rows[0];
  if (!row?.purchased_at) return null;
  const instrument = buildSocialInstrument({
    marketId: row.market_id,
    venue: row.venue,
    outcome: row.outcome,
    tokenId: row.token_id,
    expiry: row.expiration_time?.toISOString() ?? null,
    metadata: row.metadata,
    limitlessPositionContract: input.limitlessPositionContract,
  });
  if (!instrument) return null;
  let canonicalPurchaseKey: string;
  if (row.venue === "polymarket") {
    const frozen = parsePolymarketAssetContext(row.asset_context);
    const indexed = parsePolymarketMarketAssets(
      isRecord(row.metadata) ? row.metadata.polymarketProtocol : null,
    );
    const hash = [row.order_hash, row.provider_order_id].find(
      (candidate) => candidate && /^0x[0-9a-f]{64}$/i.test(candidate),
    );
    if (
      !hash ||
      !indexed ||
      (row.asset_context != null &&
        (!frozen ||
          frozen.marketId !== instrument.marketId ||
          frozen.assetId !== instrument.tokenId ||
          (frozen.outcomeIndex === 0 ? "YES" : "NO") !== instrument.outcome ||
          `${frozen.chainId}:${frozen.positionContract.toLowerCase()}:${frozen.protocolVersion}` !==
            instrument.generation ||
          frozen.exchangeAddress.toLowerCase() !==
            indexed.exchangeAddress.toLowerCase()))
    )
      return null;
    const binding =
      frozen ??
      buildPolymarketAssetContext(
        instrument.marketId,
        indexed,
        instrument.tokenId,
      );
    canonicalPurchaseKey = `polymarket:${binding.chainId}:${binding.exchangeAddress.toLowerCase()}:${hash.toLowerCase()}`;
  } else {
    const providerId = row.provider_order_id?.trim();
    // A wallet-history projection can coexist with the direct order for this
    // purchase. The alias alone is not a second order publication identity.
    if (!providerId || providerId.startsWith("history:")) return null;
    if (providerId.startsWith("amm:")) {
      // The legacy wallet recorder marks client reports `filled` without
      // observing execution. Only the server-confirmed recorder qualifies.
      if (row.settlement_mode !== "confirmed") return null;
      canonicalPurchaseKey = `limitless:amm-order:8453:${providerId.slice(4)}`;
    } else canonicalPurchaseKey = `limitless:clob:8453:${providerId}`;
  }
  const fill = parseReportedFill(row.filled_size, row.average_fill_price);
  // Released iOS also uses this field to find a writeable BUY from Positions.
  // The estimate is a private display hint, never a published execution amount.
  const notionalHint =
    fill?.notional ?? parseReportedFill(row.size, row.price)?.notional ?? null;
  return {
    snapshot: filledOrderThesisSnapshotSchema.parse({
      version: 1,
      basis: "filled_order",
      canonicalPurchaseKey,
      instrument,
      purchasedAt: row.purchased_at.toISOString(),
      hasReportedFill: fill !== null,
      // Keep old feed readers compatible during a deployment rollback; zero here
      // means the optional settled amounts were not reported, not a zero-fill exit.
      grossNotionalUsd: fill?.notional ?? "0",
      grossShares: fill?.size ?? "0",
      netShares: fill?.size ?? "0",
      entryPrice: fill?.price ?? "0",
      feesUsd: null,
    }),
    notionalHint,
    eventId: row.event_id,
  };
}
