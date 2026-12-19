import type { Pool } from "@hunch/infra";
import {
  boundedPages,
  readIntelPages,
  type ScheduledIntelPages,
} from "../lib/pg-bounded-pages.js";
import { normalizePolymarketAssetId } from "@hunch/shared";
import {
  positionAssetKey,
  positionStorageContract,
} from "../lib/position-asset-context.js";
import type { PolymarketAssetBinding } from "@hunch/db";
import {
  loadPolymarketHoldingLedgers,
  completePolymarketHoldingLedgers,
  loadPolymarketHoldingProvenance,
  type HoldingProvenance,
} from "./polymarket-asset-context.js";
import {
  loadPolymarketHoldingMarkRows,
  type PolymarketHoldingMarkRow,
} from "./polymarket-holding-marks.js";

export const WALLET_INTEL_ENRICHMENT_BATCH = 1000;
type Db = Pick<Pool, "query">;
type Holding = Parameters<typeof loadPolymarketHoldingMarkRows>[1][number];
// Object identity, never a token ID or a flag from persisted JSON. The RPC
// balance reader carries this exact frozen context from the catalog lookup.
const verifiedContexts = new WeakSet<NonNullable<Holding["assetContext"]>>();
type Ledger = Awaited<ReturnType<typeof loadPolymarketHoldingLedgers>>[number];
type Diagnostic = {
  stage: "ledgers" | "marks";
  requested: number;
  durationMs: number;
  failed: boolean;
};
type Observe = (diagnostic: Diagnostic) => void;

// Per collection only. Hold no owner, balance, mark or cached decision here.
// Read each token once even if two wallets arrive before the first SELECT ends.
export type ProvenancePass = Map<
  string,
  Promise<Map<string, HoldingProvenance[]>>
>;
async function readProvenance(
  db: Db,
  ids: string[],
  pass: ProvenancePass,
  scheduler?: ScheduledIntelPages,
) {
  const missing = ids.filter((id) => !pass.has(id));
  if (missing.length) {
    const read = (reader: Db) =>
      loadPolymarketHoldingProvenance(reader, missing, true);
    const page = (scheduler ? scheduler.run(read) : read(db)).then((rows) => {
      const groups = new Map<string, HoldingProvenance[]>();
      for (const row of rows) {
        const group = groups.get(row.token_id) ?? [];
        group.push(row);
        groups.set(row.token_id, group);
      }
      return groups;
    });
    for (const id of missing) pass.set(id, page);
    void page.catch(() => {
      for (const id of missing) pass.delete(id);
    });
  }
  const pages = ids.map((id) => pass.get(id));
  const results = await Promise.all(pages).catch(async (error) => {
    // A failed shared token may race this slice's own SELECT. Drain both
    // before releasing the collection's concurrency budget.
    await Promise.allSettled(new Set(pages));
    throw error;
  });
  return ids.flatMap((id, i) => results[i]?.get(id) ?? []);
}

export async function loadWalletIntelPolymarketLedgers(
  db: Db,
  ids: readonly string[],
  observe?: Observe,
  verifiedBindings?: readonly PolymarketAssetBinding[],
  provenance: ProvenancePass = new Map(),
  scheduler?: ScheduledIntelPages,
) {
  const tokens = [
    ...new Set(
      ids
        .map(normalizePolymarketAssetId)
        .filter((id): id is string => id !== null),
    ),
  ];
  const scoped = new Map<string, PolymarketAssetBinding[]>();
  if (verifiedBindings) {
    for (const binding of verifiedBindings) {
      const group = scoped.get(binding.asset_id) ?? [];
      group.push(binding);
      scoped.set(binding.asset_id, group);
    }
    if (tokens.some((id) => !scoped.has(id)))
      throw Error("incomplete wallet Intel binding coverage");
  }
  const ledgers = new Map<string, Ledger>();
  const pages = await boundedPages(
    Math.ceil(tokens.length / WALLET_INTEL_ENRICHMENT_BATCH),
    verifiedBindings ? (scheduler?.width ?? 1) : 1,
    async (index) => {
      const start = index * WALLET_INTEL_ENRICHMENT_BATCH;
      const chunk = tokens.slice(start, start + WALLET_INTEL_ENRICHMENT_BATCH);
      const at = Date.now();
      let failed = true;
      try {
        const page = verifiedBindings
          ? completePolymarketHoldingLedgers(
              chunk,
              chunk.flatMap((id) => scoped.get(id) ?? []),
              [],
              await readProvenance(db, chunk, provenance, scheduler),
            )
          : await loadPolymarketHoldingLedgers(db, chunk, {
              boundedTokenLookups: true,
            });
        if (verifiedBindings) {
          for (const ledger of page)
            for (const [id, context] of ledger.tokenContexts) {
              if (
                context &&
                scoped
                  .get(id)
                  ?.some(
                    (b) =>
                      b.position_contract.toLowerCase() ===
                        ledger.contractAddress &&
                      b.market_id === context.marketId &&
                      b.outcome_index === context.outcomeIndex &&
                      b.chain_id === 137 &&
                      b.asset_id === context.assetId,
                  )
              )
                verifiedContexts.add(Object.freeze(context));
            }
        }
        failed = false;
        return page;
      } finally {
        observe?.({
          stage: "ledgers",
          requested: chunk.length,
          durationMs: Date.now() - at,
          failed,
        });
      }
    },
  );
  for (const page of pages) {
    for (const ledger of page) {
      const existing = ledgers.get(ledger.contractAddress);
      if (!existing) ledgers.set(ledger.contractAddress, ledger);
      else
        for (const [id, context] of ledger.tokenContexts) {
          if (
            existing.tokenContexts.has(id) &&
            JSON.stringify(existing.tokenContexts.get(id)) !==
              JSON.stringify(context)
          )
            throw new Error("Conflicting wallet Intel ledger contexts");
          existing.tokenContexts.set(id, context);
        }
    }
  }
  return [...ledgers.values()].sort((a, b) =>
    a.contractAddress.localeCompare(b.contractAddress),
  );
}

// The refresh queue only needs the current tradable token, not bids or
// valuations. Resolve each underlying side once even across ledger generations.
export const WALLET_INTEL_REFRESH_REFS_SQL = `
 select wanted_row.market_id,wanted_row.outcome_side,canonical_token.token_id,market_row.status
 from unnest($1::text[],$2::text[]) as wanted_row(market_id,outcome_side)
 join unified_markets market_row on market_row.id=wanted_row.market_id
 -- An identified inactive market has no live price to request, even if its
 -- venue-token projection was pruned. A NULL index key avoids a point lookup
 -- for each such side; missing markets and unprojected ACTIVE sides still
 -- go through the full resolver. Post-queue valuations always read afresh.
 left join unified_market_tokens canonical_token
   on canonical_token.market_id=case when market_row.status='ACTIVE' then wanted_row.market_id end
   and canonical_token.outcome_side=wanted_row.outcome_side`;

export async function loadWalletIntelRefreshRefs(
  db: Db,
  holdings: readonly Holding[],
  scheduledReader?: Pool,
) {
  if (!scheduledReader) return readRefreshRefs(db, holdings);
  try {
    return await readRefreshRefs(db, holdings, scheduledReader);
  } catch {
    // readIntelPages has drained all in-flight work. An unavailable auxiliary
    // connection must not turn a best-effort price request into a lost cycle.
    console.warn(
      "[wallets:intel:refresh] retrying price refs on primary reader",
    );
    return readRefreshRefs(db, holdings);
  }
}

async function readRefreshRefs(
  db: Db,
  holdings: readonly Holding[],
  scheduledReader?: Pool,
) {
  const wanted = new Map<
    string,
    { marketId: string; side: "YES" | "NO"; holdings: Holding[] }
  >();
  const legacy: Holding[] = [];
  const refs = new Map<
    string,
    {
      marketId: string;
      side: "YES" | "NO";
      tokenId: string;
      venue: "polymarket";
      price: null;
    }
  >();
  for (const holding of holdings) {
    const context = holding.assetContext;
    if (!context) {
      legacy.push(holding);
      continue;
    }
    const side = context.outcomeIndex === 0 ? "YES" : "NO";
    const marketId = context.marketId;
    const key = marketId + ":" + side;
    const group = wanted.get(key) ?? {
      marketId,
      side,
      holdings: [] as Holding[],
    };
    group.holdings.push(holding);
    wanted.set(key, group);
  }
  const groups = [...wanted.values()];
  // Scheduled collection already has bounded independent readers. Preserve
  // input order when reducing pages so the urgent queue stays deterministic.
  const pages = await readIntelPages(
    Math.ceil(groups.length / WALLET_INTEL_ENRICHMENT_BATCH),
    db,
    scheduledReader,
    async (reader, index) => {
      const start = index * WALLET_INTEL_ENRICHMENT_BATCH;
      const page = groups.slice(start, start + WALLET_INTEL_ENRICHMENT_BATCH);
      try {
        const { rows } = await reader.query<{
          market_id: string;
          outcome_side: "YES" | "NO";
          token_id: string | null;
          status: string;
        }>(WALLET_INTEL_REFRESH_REFS_SQL, [
          page.map((g) => g.marketId),
          page.map((g) => g.side),
        ]);
        return { page, rows };
      } catch {
        console.warn(
          "[wallets:intel:refresh] canonical price lookup failed; falling back to marks",
        );
        return { page, rows: [] };
      }
    },
  );
  for (const { page, rows } of pages) {
    const classified = new Set<string>();
    for (const row of rows) {
      const key = row.market_id + ":" + row.outcome_side;
      // A known inactive side is not a projection miss. Do not send it
      // through the legacy fallback and back into the urgent refresh lane.
      if (row.status !== "ACTIVE" || row.token_id) classified.add(key);
      if (row.status === "ACTIVE" && row.token_id)
        refs.set(key, {
          marketId: row.market_id,
          side: row.outcome_side,
          venue: "polymarket",
          tokenId: row.token_id,
          price: null,
        });
    }
    for (const group of page)
      if (!classified.has(group.marketId + ":" + group.side))
        legacy.push(...group.holdings);
  }
  // Old markets without a canonical projection still use the full resolver.
  if (legacy.length) {
    const rows = await loadWalletIntelPolymarketMarks(db, legacy, {
      isolateBatchErrors: true,
      scheduledReader,
    });
    for (const row of rows.values()) {
      if (row.status !== "ACTIVE") continue;
      refs.set(row.market_id + ":" + row.outcome_side, {
        marketId: row.market_id,
        side: row.outcome_side,
        venue: "polymarket",
        tokenId: row.current_token_id ?? row.token_id,
        price: null,
      });
    }
  }
  return refs;
}

// Only the sequential followed-wallet snapshot loop shares these first reads.
// Never carry a mark across refreshes or into the post-queue auto-tracked read.
export function createFollowedMarkPass(reader?: Pool) {
  return {
    reader,
    polymarket: new Map<string, PolymarketHoldingMarkRow>(),
    outcomePrices: new Map<string, number | null>(),
    limitless: new Map<string, number | null>(),
    kalshi: new Map<string, number | null>(),
    requested: 0,
    reused: 0,
    queried: 0,
  };
}
export type FollowedMarkPass = ReturnType<typeof createFollowedMarkPass>;

export async function loadWalletIntelPolymarketMarks(
  db: Db,
  holdings: readonly Holding[],
  options: {
    isolateBatchErrors?: boolean;
    observe?: Observe;
    followedPass?: FollowedMarkPass;
    scheduledReader?: Pool;
    verifyClosedV1?: boolean;
  } = {},
) {
  const unique = new Map<string, Holding>();
  const conflicting = new Set<string>();
  for (const holding of holdings) {
    const contract = holding.assetContext
      ? positionStorageContract({ venue: "polymarket", ...holding })
      : (holding.positionContract ?? "");
    // A hit must not bypass the storage-ledger check in the SQL loader.
    if (
      options.followedPass &&
      holding.positionContract != null &&
      holding.positionContract !== contract
    )
      throw new Error(
        "Holding mark context does not match its storage ledger.",
      );
    const key = positionAssetKey(holding.tokenId, contract);
    const previous = unique.get(key);
    if (
      previous &&
      JSON.stringify(previous.assetContext ?? null) !==
        JSON.stringify(holding.assetContext ?? null)
    ) {
      if (!options.isolateBatchErrors)
        throw new Error("Conflicting wallet Intel mark contexts");
      conflicting.add(key);
    }
    unique.set(key, holding);
  }
  for (const key of conflicting) unique.delete(key);
  const rows: Awaited<ReturnType<typeof loadPolymarketHoldingMarkRows>> =
    new Map();
  const pass = options.followedPass;
  const wanted: Holding[] = [];
  const cacheKeys = new Map<string, string>();
  for (const [key, holding] of unique) {
    if (pass) {
      // All four inputs of the marks SELECT, including frozen outcome and
      // storage namespace: a numeric ID can be reused by another generation.
      const context = holding.assetContext;
      const cacheKey = JSON.stringify([
        key,
        context?.marketId,
        context?.outcomeIndex,
      ]);
      pass.requested++;
      const cached = pass.polymarket.get(cacheKey);
      if (cached) {
        rows.set(key, cached);
        pass.reused++;
        continue;
      }
      cacheKeys.set(key, cacheKey);
    }
    wanted.push(holding);
  }
  const pages = Math.ceil(wanted.length / WALLET_INTEL_ENRICHMENT_BATCH);
  const batches = await readIntelPages(
    pages,
    db,
    pass?.reader ?? options.scheduledReader,
    async (client, index) => {
      const start = index * WALLET_INTEL_ENRICHMENT_BATCH;
      const chunk = wanted.slice(start, start + WALLET_INTEL_ENRICHMENT_BATCH);
      const at = Date.now();
      let failed = true;
      try {
        if (pass) pass.queried += chunk.length;
        const batch = await loadPolymarketHoldingMarkRows(client, chunk, {
          skipClosedCtfBook: options.verifyClosedV1 && !pass,
          // Intel always uses the binary payout here, never a book timestamp.
          terminalPayoutOnly: true,
          verifiedContexts,
        });
        // A retry can reuse successful pages, never the missing/failed page.
        if (pass)
          for (const [key, row] of batch) {
            const cacheKey = cacheKeys.get(key);
            if (cacheKey) pass.polymarket.set(cacheKey, row);
          }
        failed = false;
        return batch;
      } catch (error) {
        if (!options.isolateBatchErrors) throw error;
        // Missing marks keep all affected wallets pending in the collector.
        // No partial batch is accepted as complete; other batches can proceed.
      } finally {
        options.observe?.({
          stage: "marks",
          requested: chunk.length,
          durationMs: Date.now() - at,
          failed,
        });
      }
    },
  );
  for (const batch of batches) {
    if (!batch) continue;
    for (const [key, row] of batch) rows.set(key, row);
  }
  return rows;
}
