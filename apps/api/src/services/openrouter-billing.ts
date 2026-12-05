// Only project numeric billing fields. Never expose provider response bodies,
// labels, identities, headers or keys to the browser or logs.
export function traderOpenRouterKey(shared: string, dedicated: string) {
  return dedicated.trim() || shared.trim();
}
const money = (x: unknown) =>
  typeof x === "number" && Number.isFinite(x) ? x : null;
export async function readOpenRouterBilling(
  key: string,
  request: typeof fetch = fetch,
) {
  const read = async (path: string, credential: string) => {
    if (!credential) return null;
    try {
      const r = await request("https://openrouter.ai/api/v1/" + path, {
        headers: { authorization: "Bearer " + credential },
        redirect: "error",
        signal: AbortSignal.timeout(4500),
      });
      if (!r.ok) return null;
      return (await r.json()).data as Record<string, unknown> | null;
    } catch {
      return null;
    }
  };
  const [k, c] = await Promise.all([read("key", key), read("credits", key)]);
  const total = money(c?.total_credits),
    used = money(c?.total_usage);
  return {
    asOf: new Date().toISOString(),
    accountRemainingUsd: total !== null && used !== null ? total - used : null,
    keyRemainingUsd: money(k?.limit_remaining),
    keyUncapped: k?.limit === null && k?.limit_remaining === null,
    keyUsageUsd: money(k?.usage),
    keyDayUsd: money(k?.usage_daily),
    keyWeekUsd: money(k?.usage_weekly),
    keyMonthUsd: money(k?.usage_monthly),
    keyLimitUsd: money(k?.limit),
    keyLimitReset: ["daily", "weekly", "monthly"].includes(
      String(k?.limit_reset),
    )
      ? String(k?.limit_reset)
      : null,
  };
}
export function billingReader() {
  const cache = new Map<
    string,
    { at: number; reading: ReturnType<typeof readOpenRouterBilling> }
  >();
  return (scope: "shared" | "dedicated", key: string) => {
    const saved = cache.get(scope);
    if (saved && Date.now() - saved.at < 60_000) return saved.reading;
    const reading = readOpenRouterBilling(key);
    cache.set(scope, { at: Date.now(), reading });
    return reading;
  };
}
