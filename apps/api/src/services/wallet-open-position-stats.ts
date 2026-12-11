import type { PoolClient } from "pg";
import type { Pool } from "@hunch/infra";
import { readIntelPages } from "../lib/pg-bounded-pages.js";

import {
  loadWalletPositionLedgerMap,
  makeWalletPositionLedgerKey,
  resolveApproxOpenEntryFromLedger,
} from "./wallet-position-ledger.js";
import { buildWalletIntelTrackableMarketSql } from "./wallet-intel-market-eligibility.js";

type Queryable = Pick<PoolClient, "query">;

const OPEN_POSITION_EPSILON = 1e-9;

export type WalletOpenPositionStats = {
  trackedExposureUsd: number | null;
  openPositionsCount: number;
  openMarketsCount: number;
  avgOpenPositionSizeUsd: number | null;
  avgOpenEntryPrice: number | null;
  avgOpenEntryApprox: boolean | null;
};

export type OpenPositionSnapshotRow = {
  venue: string;
  snapshot_at: string;
  wallet_id: string;
  market_id: string;
  outcome_side: string | null;
  shares: string | null;
  size_usd: string | null;
  observed_price: string | null;
};

type OpenPositionRollupRow = {
  wallet_id: string;
  exposure_usd: string | null;
  open_positions_count: number | null;
  open_markets_count: number | null;
  avg_open_position_size_usd: string | null;
  avg_open_entry_price: string | null;
  avg_open_entry_approx: boolean | null;
};

type WalletOpenPositionAccumulator = {
  entrySharesTotal: number;
  entryWeightedPriceTotal: number;
  exposureUsdTotal: number;
  measurablePositionCount: number;
  openEntryApprox: boolean;
  openEntryCount: number;
  openMarketIds: Set<string>;
  openPositionsCount: number;
};

function parseNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function createAccumulator(): WalletOpenPositionAccumulator {
  return {
    entrySharesTotal: 0,
    entryWeightedPriceTotal: 0,
    exposureUsdTotal: 0,
    measurablePositionCount: 0,
    openEntryApprox: false,
    openEntryCount: 0,
    openMarketIds: new Set<string>(),
    openPositionsCount: 0,
  };
}

export async function loadWalletOpenPositionStatsMap(
  client: Queryable,
  walletIds: string[],
  options?: {
    asOf?: Date | null;
    onSnapshot?: (rows: OpenPositionSnapshotRow[]) => void;
    scheduledReader?: Pool;
  },
): Promise<Map<string, WalletOpenPositionStats>> {
  const byWallet = new Map<string, WalletOpenPositionStats>();
  if (walletIds.length === 0) return byWallet;

  const asOf = options?.asOf ?? new Date();
  const { rows: observations } = await client.query<OpenPositionSnapshotRow>(
    `
      with wallet_set as (
        select unnest($1::uuid[]) as wallet_id
      ),
      latest as materialized (
        select
          wallet_set.wallet_id,
          latest_venue_snapshot.venue,
          latest_venue_snapshot.snapshot_at
        from wallet_set
        join lateral (
          select distinct on (ws.venue)
            ws.venue,
            ws.snapshot_at
          from wallet_position_snapshots ws
          where ws.wallet_id = wallet_set.wallet_id
            and ws.snapshot_at <= coalesce($2::timestamptz, 'infinity'::timestamptz)
          order by ws.venue, ws.snapshot_at desc
        ) latest_venue_snapshot on true
      ),
      -- Pin snapshot reads to the wallet/venue/time index.
      snapshot_rows as materialized (
        select ws.*
        from latest l
        join lateral (
          select w.wallet_id, w.venue, w.snapshot_at, w.market_id, w.outcome_side,
                 greatest(coalesce(w.shares,0),0) as shares,
                 greatest(coalesce(w.size_usd,abs(coalesce(w.shares,0)*coalesce(w.price,0)),0),0) as size_usd,
                 case when w.price is null then null
                      when w.price < 0 then 0::numeric
                      when w.price > 1 then least(1::numeric,w.price/100::numeric)
                      else least(1::numeric,w.price) end as observed_price
          from wallet_position_snapshots w
          where w.wallet_id=l.wallet_id and w.venue=l.venue and w.snapshot_at=l.snapshot_at
          offset 0
        ) ws on true
        where ws.shares > ${OPEN_POSITION_EPSILON} or ws.size_usd > 0
      )
      select s.wallet_id, s.market_id, s.venue, s.snapshot_at::text as snapshot_at,
             case when s.outcome_side in ('YES','NO') then s.outcome_side else null end as outcome_side,
             s.shares::text as shares, s.size_usd::text as size_usd, s.observed_price::text as observed_price
      from snapshot_rows s
    `,
    [walletIds, options?.asOf ?? null],
  );

  // A single large wallet can hold 48k historical market IDs, nearly
  // all closed. Bound random PK probes per statement, not wallets per page.
  // Never publish a partial batch: any failed lookup aborts the whole chunk.
  const marketIds = [
    ...new Set(observations.map((row) => row.market_id)),
  ].sort();
  const eligible = new Set<string>();
  const batchSize = 1024;
  const pages = Math.ceil(marketIds.length / batchSize);
  await readIntelPages(
    pages,
    client,
    options?.scheduledReader,
    async (db, index) => {
      const i = index * batchSize;
      const matches = await db.query<{ market_id: string }>(
        `
        select mk.market_id
        from unnest($1::text[]) as mk(market_id)
        join lateral (
          select id, event_id, status, resolved_outcome, close_time, expiration_time
          from unified_markets where id=mk.market_id offset 0
        ) um on true
        left join lateral (
          select id, status, end_date from unified_events where id=um.event_id offset 0
        ) ue on true
        where ${buildWalletIntelTrackableMarketSql({
          marketAlias: "um",
          eventAlias: "ue",
          asOfSql: "coalesce($2::timestamptz, now())",
        })}
    `,
        [marketIds.slice(i, i + batchSize), asOf],
      );
      for (const row of matches.rows) eligible.add(row.market_id);
    },
  );
  const rows = observations.filter((row) => eligible.has(row.market_id));
  options?.onSnapshot?.(rows);
  const ledgerByKey = await loadWalletPositionLedgerMap(
    client,
    rows.map((row) => ({
      walletId: row.wallet_id,
      marketId: row.market_id,
      outcomeSide: row.outcome_side,
    })),
  );

  const accumulators = new Map<string, WalletOpenPositionAccumulator>();
  for (const row of rows) {
    const accumulator = accumulators.get(row.wallet_id) ?? createAccumulator();
    const shares = parseNumber(row.shares);
    const sizeUsd = parseNumber(row.size_usd);
    const observedPrice = parseNumber(row.observed_price);

    accumulator.openPositionsCount += 1;
    accumulator.openMarketIds.add(row.market_id);

    if (sizeUsd != null && Number.isFinite(sizeUsd) && sizeUsd > 0) {
      accumulator.exposureUsdTotal += sizeUsd;
      accumulator.measurablePositionCount += 1;
    }

    if (shares != null && shares > OPEN_POSITION_EPSILON) {
      const key = makeWalletPositionLedgerKey(
        row.wallet_id,
        row.market_id,
        row.outcome_side,
      );
      const openEntry = resolveApproxOpenEntryFromLedger({
        ledger: ledgerByKey.get(key) ?? null,
        observedPrice,
        snapshotShares: shares,
      });
      if (openEntry.entryPrice != null) {
        accumulator.entrySharesTotal += shares;
        accumulator.entryWeightedPriceTotal += openEntry.entryPrice * shares;
        accumulator.openEntryApprox ||= openEntry.approximate === true;
        accumulator.openEntryCount += 1;
      }
    }

    accumulators.set(row.wallet_id, accumulator);
  }

  for (const walletId of walletIds) {
    const accumulator = accumulators.get(walletId);
    if (!accumulator) {
      byWallet.set(walletId, {
        trackedExposureUsd: null,
        openPositionsCount: 0,
        openMarketsCount: 0,
        avgOpenPositionSizeUsd: null,
        avgOpenEntryPrice: null,
        avgOpenEntryApprox: null,
      });
      continue;
    }

    byWallet.set(walletId, {
      trackedExposureUsd:
        accumulator.exposureUsdTotal > 0 ? accumulator.exposureUsdTotal : null,
      openPositionsCount: accumulator.openPositionsCount,
      openMarketsCount: accumulator.openMarketIds.size,
      avgOpenPositionSizeUsd:
        accumulator.measurablePositionCount > 0
          ? accumulator.exposureUsdTotal / accumulator.measurablePositionCount
          : null,
      avgOpenEntryPrice:
        accumulator.entrySharesTotal > 0
          ? accumulator.entryWeightedPriceTotal / accumulator.entrySharesTotal
          : null,
      avgOpenEntryApprox:
        accumulator.openEntryCount > 0 ? accumulator.openEntryApprox : null,
    });
  }

  return byWallet;
}

export async function loadWalletOpenPositionStatsRollupMap(
  client: Queryable,
  walletIds: string[],
): Promise<Map<string, WalletOpenPositionStats>> {
  const byWallet = new Map<string, WalletOpenPositionStats>();
  if (walletIds.length === 0) return byWallet;

  const { rows } = await client.query<OpenPositionRollupRow>(
    `
      select
        wallet_id,
        exposure_usd::text as exposure_usd,
        open_positions_count,
        open_markets_count,
        avg_open_position_size_usd::text as avg_open_position_size_usd,
        avg_open_entry_price::text as avg_open_entry_price,
        avg_open_entry_approx
      from wallet_position_exposure
      where wallet_id = any($1::uuid[])
        and open_positions_count is not null
    `,
    [walletIds],
  );

  for (const row of rows) {
    const exposureUsd = parseNumber(row.exposure_usd);
    byWallet.set(row.wallet_id, {
      trackedExposureUsd:
        exposureUsd != null && exposureUsd > 0 ? exposureUsd : null,
      openPositionsCount: row.open_positions_count ?? 0,
      openMarketsCount: row.open_markets_count ?? 0,
      avgOpenPositionSizeUsd: parseNumber(row.avg_open_position_size_usd),
      avgOpenEntryPrice: parseNumber(row.avg_open_entry_price),
      avgOpenEntryApprox: row.avg_open_entry_approx,
    });
  }

  return byWallet;
}

export async function loadWalletOpenPositionStatsPreferRollupMap(
  client: Queryable,
  walletIds: string[],
): Promise<Map<string, WalletOpenPositionStats>> {
  const uniqueWalletIds = Array.from(new Set(walletIds));
  const rollup = await loadWalletOpenPositionStatsRollupMap(
    client,
    uniqueWalletIds,
  );
  const missingWalletIds = uniqueWalletIds.filter((walletId) => {
    return !rollup.has(walletId);
  });
  if (missingWalletIds.length === 0) return rollup;

  const fallback = await loadWalletOpenPositionStatsMap(
    client,
    missingWalletIds,
  );
  for (const [walletId, stats] of fallback.entries()) {
    rollup.set(walletId, stats);
  }

  return rollup;
}
