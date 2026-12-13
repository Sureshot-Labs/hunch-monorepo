import { tx, type Pool } from "@hunch/infra";
import { WALLET_SWEEP_HEARTBEAT } from "./wallet-intel-retention.js";

export const STORAGE_SIZE_SQL = `SELECT now() AS observed_at,
  pg_total_relation_size('public.wallet_position_snapshots') AS wallet_positions,
  pg_total_relation_size('public.wallet_metrics_snapshots') AS wallet_metrics,
  pg_total_relation_size('public.unified_markets') AS markets,
  pg_total_relation_size('public.polymarket_markets') AS polymarket,
  hypertable_size('public.unified_book_top') AS raw_quotes,
  hypertable_size('public.unified_book_top_1m') AS minute_quotes,
  hypertable_size('public.unified_book_top_1h') AS hourly_quotes,
  ceil(pg_relation_size('public.unified_markets')::numeric/current_setting('block_size')::int)::int AS catalog_blocks`;
export const STORAGE_PROGRESS_SQL = `SELECT p.heap_block, p.updated_at, p.last_wrap_at, p.scanned_blocks, p.candidates, p.removed,
 CASE WHEN p.updated_at>=date_trunc('day',now(),'UTC') THEN p.candidates_today ELSE 0 END AS candidates_today,
 (SELECT applied_at FROM public.schema_migrations WHERE filename='0313_market_retention_progress.sql') AS installed_at
FROM (SELECT true AS singleton) seed
LEFT JOIN public.market_retention_progress p USING (singleton)`;

type Progress = {
  heap_block: string | null;
  updated_at: Date | null;
  last_wrap_at: Date | null;
  installed_at: Date | null;
  scanned_blocks: string | null;
  candidates: string | null;
  removed: string | null;
  candidates_today: number;
};
type StorageCache = {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    options: { EX: number; NX: true },
  ): Promise<unknown>;
};
const hour = 3600000;
export function storageReport(
  now: Date,
  sizes: Record<string, number>,
  catalogBlocks: number,
  progress: Progress,
  walletSweep: string | null,
  previous: string | null,
  cacheAvailable: boolean,
) {
  const issues: string[] = [];
  const elapsed = (d: Date | null) =>
    d ? (now.getTime() - d.getTime()) / hour : null;
  const lastMarket = elapsed(progress.updated_at ?? progress.installed_at);
  const wrapped = walletSweep ? new Date(walletSweep) : null;
  const walletAt =
    wrapped && Number.isFinite(wrapped.getTime()) ? wrapped : null;
  const lastWallet = elapsed(walletAt ?? progress.installed_at);
  if (lastMarket !== null && lastMarket > 36)
    issues.push("market_cleanup_late");
  // A full pass should not take longer than the retention horizon.
  const lastWrap = elapsed(progress.last_wrap_at ?? progress.installed_at);
  if (lastWrap !== null && lastWrap > 90 * 24) issues.push("market_sweep_late");
  if (!cacheAvailable) issues.push("history_unavailable");
  else if (lastWallet !== null && lastWallet > 24)
    issues.push("wallet_sweep_late");
  let growth: Record<string, number> | null = null;
  if (previous) {
    try {
      const baseline = JSON.parse(previous);
      if (Object.keys(sizes).every((k) => Number.isSafeInteger(baseline[k]))) {
        growth = Object.fromEntries(
          Object.entries(sizes).map(([k, v]) => [k, v - baseline[k]]),
        );
      }
    } catch {
      /* Redis history is optional. Do not lose the current sample. */
    }
    if (!growth) issues.push("bad_baseline");
  }
  return {
    status: issues.length
      ? "warning"
      : progress.updated_at && walletAt
        ? "ok"
        : "pending",
    issues,
    observed_at: now,
    bytes: sizes,
    delta_24h_bytes: growth,
    market_cleanup: {
      ...progress,
      catalog_blocks: catalogBlocks,
      hours_since_wrap_or_install: lastWrap,
    },
    wallet_positions_last_sweep: walletAt,
  };
}

let latest:
  | ReturnType<typeof storageReport>
  | { status: "unavailable"; observed_at: Date }
  | undefined;
export const storageMetrics = () => latest;

export async function collectStorage(
  pool: Pool,
  cache: () => Promise<StorageCache | null>,
) {
  try {
    const { row, progress } = await tx(pool, async (client) => {
      await client.query("SET TRANSACTION READ ONLY");
      await client.query("SET LOCAL statement_timeout='5s'");
      await client.query("SET LOCAL lock_timeout='1s'");
      const {
        rows: [row],
      } = await client.query(STORAGE_SIZE_SQL);
      const {
        rows: [progress],
      } = await client.query<Progress>(STORAGE_PROGRESS_SQL);
      return { row, progress };
    });
    const { observed_at, catalog_blocks, ...values } = row;
    if (
      Object.values(values).some(
        (v) => v == null || !Number.isSafeInteger(Number(v)),
      )
    )
      throw Error("Storage size unavailable");
    const bytes = Object.fromEntries(
      Object.entries(values).map(([k, v]) => [k, Number(v)]),
    );
    const slot = Math.floor(observed_at.getTime() / hour);
    const key = (n: number) => "storage:bytes:v1:" + n;
    const history = async () => {
      const r = await cache();
      if (!r) return null;
      const [wallet, previous] = await Promise.all([
        r.get(WALLET_SWEEP_HEARTBEAT),
        r.get(key(slot - 24)),
      ]);
      await r.set(key(slot), JSON.stringify(bytes), {
        EX: 26 * 3600,
        NX: true,
      });
      return { wallet, previous };
    };
    let timeout: NodeJS.Timeout | undefined;
    const data = await Promise.race([
      history().catch(() => null),
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), 2000);
        timeout.unref();
      }),
    ]).finally(() => clearTimeout(timeout));
    latest = storageReport(
      observed_at,
      bytes,
      catalog_blocks,
      progress,
      data?.wallet ?? null,
      data?.previous ?? null,
      !!data,
    );
  } catch {
    latest = { status: "unavailable", observed_at: new Date() };
  }
  return latest;
}
