import type { Pool } from "@hunch/infra";
import { readIntelPages } from "../lib/pg-bounded-pages.js";
import type { WalletTokenBalance } from "../repos/positions-repo.js";
import { positionAssetKey } from "../lib/position-asset-context.js";
import type { PolymarketHoldingMarkRow } from "./polymarket-holding-marks.js";

// Gamma V1 can infer resolved_outcome from a near-terminal book. Only its
// explicit current oracle status counts, not a proposal history or a quote.
// Read the vendor record for closed holdings only, outside the live queue.
export const WALLET_INTEL_V1_PAYOUT_SQL = `
select market_row.id as market_id, market_row.condition_id, market_row.resolved_outcome,
       verified_source.payload->'clobTokenIds' as token_ids,
       verified_source.payload->>'outcomePrices' as raw_prices, source_row.outcome_prices
from unnest($1::text[]) as wanted_row(market_id)
join unified_markets market_row on market_row.id = wanted_row.market_id
join polymarket_markets source_row on source_row.id = market_row.venue_market_id
-- Detoast once, not once per extraction and containment test. Keep all proof
-- checks in this statement: reusing an earlier resolution is not safe.
cross join lateral (select source_row.raw || '{}'::jsonb as payload offset 0) verified_source
where market_row.venue = 'polymarket' and market_row.status = 'CLOSED'
  and market_row.metadata->>'version' = 'v1'
  and market_row.resolved_outcome in ('YES','NO') and market_row.resolved_outcome_pct is null
  and source_row.closed and not source_row.accepting_orders and not source_row.archived
  and source_row.condition_id = market_row.condition_id
  and verified_source.payload @> jsonb_build_object(
    'version','v1','id',source_row.id,'conditionId',market_row.condition_id,
    'closed',true,'acceptingOrders',false,'umaResolutionStatus','resolved')`;

type Evidence = {
  market_id: string;
  condition_id: string;
  resolved_outcome: "YES" | "NO";
  token_ids: unknown;
  raw_prices: string | null;
  outcome_prices: string | null;
};

function parsePair(value: unknown): unknown[] | null {
  try {
    const pair: unknown = typeof value === "string" ? JSON.parse(value) : value;
    return Array.isArray(pair) && pair.length === 2 ? pair : null;
  } catch {
    return null;
  }
}

// Metrics-only upserts can leave older quotes in raw. Never use a stale
// exact payout against a newer non-terminal price (or the reverse).
function matchesPayout(row: Evidence) {
  const winner = row.resolved_outcome === "YES" ? 0 : 1;
  return [row.outcome_prices, row.raw_prices].every((value) => {
    const prices = parsePair(value);
    return (
      prices != null &&
      (prices[winner] === "1" || prices[winner] === 1) &&
      (prices[1 - winner] === "0" || prices[1 - winner] === 0)
    );
  });
}

// Missing confirmation means unknown, never a zero, a sale or a redemption.
// Keys are frozen CTF ledger assets, not just market IDs or numeric token IDs.
export async function loadWalletIntelV1Payouts(
  db: Pick<Pool, "query">,
  balances: readonly WalletTokenBalance[],
  marks: ReadonlyMap<string, PolymarketHoldingMarkRow>,
  scheduledReader?: Pool,
) {
  const payouts = new Map<string, number | null>();
  const pending = new Map<string, Map<string, string>>();
  for (const { tokenId, assetContext: context } of balances) {
    if (
      context &&
      (context.protocolVersion !== "v1" || context.assetKind !== "ctf")
    )
      continue;
    const key = positionAssetKey(tokenId);
    const mark = marks.get(key);
    if (mark?.status !== "CLOSED") continue;
    payouts.set(key, null);
    if (
      !context ||
      context.assetId !== tokenId ||
      mark.market_id !== context.marketId ||
      mark.current_token_id !== tokenId ||
      mark.outcome_side !== (context.outcomeIndex === 0 ? "YES" : "NO") ||
      !mark.resolved_outcome ||
      mark.resolved_outcome_pct != null
    )
      continue;
    const group = pending.get(mark.market_id) ?? new Map<string, string>();
    group.set(key, context.conditionId);
    pending.set(mark.market_id, group);
  }
  const ids = [...pending.keys()];
  const batchSize = 400;
  let queriedMarkets = 0;
  try {
    await readIntelPages(
      Math.ceil(ids.length / batchSize),
      db,
      scheduledReader,
      async (reader, index) => {
        const i = index * batchSize;
        const page = ids.slice(i, i + batchSize);
        const evidence = (
          await reader.query<Evidence>(WALLET_INTEL_V1_PAYOUT_SQL, [page])
        ).rows;
        for (const row of evidence) {
          const tokens = parsePair(row.token_ids);
          if (
            !matchesPayout(row) ||
            !tokens ||
            !tokens.every((id) => typeof id === "string" && /^\d+$/.test(id)) ||
            tokens[0] === tokens[1]
          )
            continue;
          for (const [key, conditionId] of pending.get(row.market_id) ?? []) {
            const mark = marks.get(key);
            if (
              !mark ||
              mark.resolved_outcome !== row.resolved_outcome ||
              conditionId.toLowerCase() !== row.condition_id.toLowerCase() ||
              tokens[mark.outcome_side === "YES" ? 0 : 1] !== mark.token_id
            )
              continue;
            payouts.set(
              key,
              mark.outcome_side === row.resolved_outcome ? 1 : 0,
            );
          }
        }
        queriedMarkets += page.length;
      },
    );
  } catch {
    // boundedPages drains in-flight readers and stops scheduling on failure.
    console.warn("[wallets:intel:refresh] V1 payout lookup unavailable", {
      unverifiedMarkets: ids.length - queriedMarkets,
    });
  }
  return payouts;
}
