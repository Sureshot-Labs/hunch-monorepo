import { z } from "zod";
import type { DbQuery } from "../db.js";
import {
  aggregateKalshiCandlesticks as aggregateCandles,
  deriveNoCandlesticksFromYes,
  formatKalshiCandlesticks as formatCandles,
  resolveBaseIntervalWithCap,
  type CandleValues,
} from "../lib/candlesticks.js";
import {
  loadDbCandlestickSeries,
  selectCandlestickSeries,
  shouldUseDbCandlestickFallback,
  resolveCandlestickHistorySource,
  type CandlestickSeriesEntry,
} from "../services/candlestick-history.js";
import { WorldEventTooLarge, worldRequest } from "./client.js";

const probability = z.number().min(0).max(1);
const seriesSchema = z.object({
  ticker: z.string().optional(),
  marketTicker: z.string().optional(),
  candlesticks: z
    .array(
      z
        .object({
          ts: z.int().nonnegative(),
          open: probability,
          high: probability,
          low: probability,
          close: probability,
        })
        .refine(
          (c) =>
            c.low <= Math.min(c.open, c.close) &&
            c.high >= Math.max(c.open, c.close),
        )
        .transform((c) => ({
          t: c.ts,
          o: c.open,
          h: c.high,
          l: c.low,
          c: c.close,
        })),
    )
    .max(2100),
});
const eventSchema = z.object({
  eventTicker: z.string(),
  markets: z.array(seriesSchema.extend({ ticker: z.string() })),
});
type History = Map<string, CandleValues[]>;
const requests = new Map<string, Promise<History>>();
type ChartRow = {
  market_id: string | null;
  venue_market_id: string | null;
  token_yes: string | null;
  token_no: string | null;
  market_title?: string | null;
  market_slug?: string | null;
};
type Input = {
  kind: "event" | "market";
  ticker: string;
  id: string;
  startTs: number;
  endTs: number;
  requestedMinutes: number | null;
  side: string;
  rows: {
    row: ChartRow;
    probability?: { value: number | null; source: string | null };
  }[];
  limit?: number;
};
async function readCandles(
  { ticker, kind, startTs, endTs }: Input,
  base: number,
  read: ReturnType<typeof worldRequest>,
) {
  if (!ticker || ticker === "." || ticker === "..")
    throw new Error("Invalid ticker");
  const path =
    kind +
    "/" +
    encodeURIComponent(ticker) +
    "/candlesticks?" +
    new URLSearchParams({
      startTs: String(startTs),
      endTs: String(endTs),
      periodInterval: String(base),
    });
  const pending = requests.get(path);
  if (pending) return pending;
  if (requests.size >= 12)
    throw new WorldChartBusy("World upstream capacity exceeded");
  const task = (async (): Promise<History> => {
    if (kind === "market") {
      const result = await read(path, seriesSchema);
      if (
        (result.ticker != null && result.ticker !== ticker) ||
        (result.marketTicker != null && result.marketTicker !== ticker)
      ) {
        throw new Error("Unexpected World market");
      }
      return new Map([[ticker, result.candlesticks]]);
    }
    const event = await read(path, eventSchema);
    if (event.eventTicker !== ticker) throw new Error("Unexpected event");
    return new Map(
      event.markets
        .filter((m) => !m.marketTicker || m.marketTicker === m.ticker)
        .map((m) => [m.ticker, m.candlesticks]),
    );
  })();
  requests.set(path, task);
  try {
    return await task;
  } finally {
    requests.delete(path);
  }
}

async function loadVisibleHistory(db: DbQuery, input: Input, base: number) {
  const { venueLifecycleAllows } =
    await import("../services/venue-lifecycle.js");
  if (!(await venueLifecycleAllows(db, "world", "discovery"))) return null;
  return readWorldHistory(
    input,
    base,
    worldRequest(process.env.WORLD_API_KEY ?? ""),
  );
}

// Large events (e.g. 32 teams) are refused by the event endpoint. Fetch only
// the already ranked page, sharing in-flight requests with market detail.
export async function readWorldHistory(
  input: Input,
  base: number,
  read: ReturnType<typeof worldRequest>,
): Promise<History> {
  try {
    return await readCandles(input, base, read);
  } catch (error) {
    if (input.kind !== "event" || !(error instanceof WorldEventTooLarge))
      throw error;
  }
  const tickers = new Set(
    input.rows
      .slice(0, 10)
      .map(({ row }) => row.venue_market_id)
      .filter((t): t is string => !!t),
  );
  const results = await Promise.allSettled(
    Array.from(tickers, (ticker) =>
      readCandles({ ...input, kind: "market", ticker }, base, read),
    ),
  );
  const history: History = new Map();
  for (const result of results) {
    if (result.status === "fulfilled") {
      for (const [ticker, candles] of result.value)
        history.set(ticker, candles);
    }
  }
  if (!history.size) throw new Error("No World market histories available");
  return history;
}

const pendingCharts = new Map<string, ReturnType<typeof buildWorldCharts>>();
export class WorldChartBusy extends Error {}
export async function worldCharts(
  db: DbQuery,
  input: Input,
  loader = loadVisibleHistory,
) {
  const key = JSON.stringify([
    input.kind,
    input.id,
    input.startTs,
    input.endTs,
    input.requestedMinutes,
    input.side,
    input.limit,
    input.rows.map(({ row }) => [row.market_id, row.token_yes, row.token_no]),
  ]);
  const pending = pendingCharts.get(key);
  if (pending) return pending;
  if (pendingCharts.size >= 12)
    throw new WorldChartBusy("World chart capacity exceeded");
  const result = buildWorldCharts(db, input, loader);
  pendingCharts.set(key, result);
  try {
    return await result;
  } finally {
    pendingCharts.delete(key);
  }
}

async function buildWorldCharts(
  db: DbQuery,
  input: Input,
  loader: typeof loadVisibleHistory,
) {
  const { startTs, endTs, requestedMinutes, side } = input;
  const supportedMinutes = [1, 5, 15, 60, 1440];
  const info = resolveBaseIntervalWithCap({
    startTs,
    endTs,
    requestedMinutes,
    supportedMinutes,
  });
  // Aggregate only whole provider buckets, and never request an unbounded page.
  const baseMinutes =
    supportedMinutes
      .filter((n) => n >= info.baseMinutes && info.normalizedMinutes % n === 0)
      .at(-1) ?? info.baseMinutes;
  const normalizedMinutes =
    Math.ceil(info.normalizedMinutes / baseMinutes) * baseMinutes;
  const interval = {
    requestedMinutes,
    normalizedMinutes,
    baseMinutes,
    startTs,
    endTs,
  };
  const source = await loader(db, input, baseMinutes).catch(() => null);
  const range = { startTs, endTs, bucketMinutes: normalizedMinutes };
  const includeYes = side !== "NO",
    includeNo = side !== "YES";
  const markets = [];
  let upstreamFailed = !source;
  // A single event must not occupy the entire API pool on an upstream outage.
  for (const { row, probability } of input.rows) {
    const ticker = row.venue_market_id ?? "";
    const raw = source?.get(ticker) ?? [];
    const ordered = Array.from(
      new Map(
        raw.filter((c) => c.t >= startTs && c.t <= endTs).map((c) => [c.t, c]),
      ).values(),
    ).sort((a, b) => a.t - b.t);
    const yes =
      normalizedMinutes === baseMinutes
        ? ordered
        : aggregateCandles(ordered, normalizedMinutes, startTs, endTs, "end");
    const fallback = shouldUseDbCandlestickFallback({ ...range, candles: yes })
      ? await loadDbCandlestickSeries(db, {
          ...range,
          venue: "world",
          tokens: { YES: row.token_yes, NO: row.token_no },
          includeYes,
          includeNo,
        })
      : {};
    const series: Partial<Record<"YES" | "NO", CandlestickSeriesEntry>> = {};
    const upstreamOk = source?.has(ticker) ?? false;
    if (!upstreamOk) upstreamFailed = true;
    const common = { ...range, upstreamOk };
    if (includeYes)
      series.YES = selectCandlestickSeries({
        ...common,
        tokenId: row.token_yes,
        venueCandles: yes,
        dbCandles: fallback.YES?.candles,
      });
    if (includeNo)
      series.NO = selectCandlestickSeries({
        ...common,
        tokenId: row.token_no,
        venueCandles: deriveNoCandlesticksFromYes(yes),
        dbCandles: fallback.NO?.candles,
        derived: true,
      });
    markets.push({
      marketId: row.market_id,
      marketTitle: row.market_title,
      venueMarketId: ticker,
      marketSlug: row.market_slug ?? null,
      probability: probability?.value ?? null,
      probabilitySource: probability?.source ?? null,
      tokens: { yes: row.token_yes, no: row.token_no },
      series,
      historySource: resolveCandlestickHistorySource(Object.values(series)),
    });
  }
  const common = {
    ok: true,
    venue: "world",
    ticker: input.ticker,
    interval,
    ...(upstreamFailed ? { fallbackReason: "upstream_error" } : {}),
  };
  const data = formatCandles(
    (markets[0]?.series.YES ?? markets[0]?.series.NO)?.candles ?? [],
  );
  return input.kind === "market"
    ? { ...common, ...markets[0], data }
    : {
        ...common,
        eventId: input.id,
        markets,
        limit: input.limit,
        rankedBy: "yesProbability",
        data,
      };
}
