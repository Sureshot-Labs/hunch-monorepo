const hour = 3600_000;
const key = "wallet-intel:hourly-sweep:v1";
type Progress = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options: { EX: number }): Promise<unknown>;
};

function priorSweep(raw: string | null, at: number): string[] {
  if (raw) {
    try {
      const state = JSON.parse(raw);
      if (
        Number.isSafeInteger(state.at) &&
        state.at <= at &&
        at - state.at < 48 * hour &&
        Array.isArray(state.queue) &&
        state.queue.every((id: unknown) => typeof id === "string")
      )
        return state.queue;
    } catch {
      /* Missing or invalid progress means full repair. */
    }
  }
  return [];
}

// Under the scheduled collector lock only. Recent buckets are rebuilt from
// events (not added twice). Rotate the oldest full scans for late corrections.
export async function rollupWalletHours(
  ids: string[],
  asOf: Date,
  progress: Progress | null,
  refresh: (walletIds: string[], since: Date) => Promise<void>,
  backfilled?: ReadonlySet<string>,
) {
  const at = asOf.getTime();
  const prior = priorSweep(
    progress ? await progress.get(key).catch(() => null) : null,
    at,
  );
  // FIFO by completed pass, not snapshot timestamp: several cron runs can
  // share a single snapshot bucket. New, returning and backfilled wallets
  // need the full window before downstream attribution.
  const unprocessed = new Set(ids);
  const recent: string[] = [];
  for (const id of prior) {
    if (!backfilled?.has(id) && unprocessed.delete(id)) recent.push(id);
  }
  const full = [
    ...unprocessed,
    ...recent.splice(0, Math.ceil(recent.length / 12)),
  ];
  const boundary = Math.floor(at / hour) * hour;
  if (recent.length) await refresh(recent, new Date(boundary - 48 * hour));
  if (full.length) await refresh(full, new Date(boundary - 365 * 24 * hour));
  if (progress) {
    await progress
      .set(key, JSON.stringify({ at, queue: [...recent, ...full] }), {
        EX: 48 * 3600,
      })
      .catch(() => {
        console.warn("[wallets:intel:refresh] hourly progress unavailable");
      });
  }
  return { full: full.length, recent: recent.length };
}
