// Charge public inventory work and private projection work to their existing
// budgets. A completed page resets only the stall timer, never either budget.
export type FollowedPhase = "catalog" | "portfolio";

// At most one replay per collection, only before the private portfolio
// transaction. Never replay a timeout in persistence or ambiguous commit.
export function catalogRecoverySlot() {
  let used = false;
  return (stage: string, deadline: string) => {
    if (
      used ||
      stage !== "catalog_verify" ||
      deadline !== "followedPolymarketPositions:catalog:budget"
    )
      return false;
    used = true;
    return true;
  };
}
export async function withFollowedPortfolioDeadline<T>(
  limits: { portfolioMs: number; catalogMs: number },
  run: (
    checkpoint: (stage: string) => void,
    remainingMs: () => number,
  ) => Promise<T>,
  timeoutError: (
    phase: FollowedPhase,
    limit: number,
    kind: "stall" | "budget",
  ) => Error,
  now: () => number = () => performance.now(),
): Promise<T> {
  const ms = limits.portfolioMs;
  if (!Number.isFinite(ms) || ms <= 0)
    return run(
      () => {},
      () => 2147483647,
    );
  const budgets = {
    catalog:
      limits.catalogMs > 0 && Number.isFinite(limits.catalogMs)
        ? limits.catalogMs
        : ms,
    portfolio: ms,
  };
  const remaining = { ...budgets };
  let phase: FollowedPhase = "portfolio";
  let since = now();
  let failure: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectTimeout!: (error: Error) => void;
  const timeout = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });
  const expire = (kind: "stall" | "budget") => {
    failure ??= timeoutError(
      phase,
      kind === "stall" ? ms : budgets[phase],
      kind,
    );
    rejectTimeout(failure);
    return failure;
  };
  const arm = () => {
    if (timer) clearTimeout(timer);
    const kind = remaining[phase] <= ms ? "budget" : "stall";
    timer = setTimeout(
      () => expire(kind),
      Math.ceil(Math.min(ms, remaining[phase])),
    );
    timer.unref();
  };
  const available = () => {
    if (failure) throw failure;
    const gap = now() - since;
    if (gap >= remaining[phase]) throw expire("budget");
    if (gap >= ms) throw expire("stall");
    return Math.max(1, Math.floor(Math.min(remaining[phase], ms) - gap));
  };
  const checkpoint = (stage: string) => {
    // Promise.race cannot cancel an in-flight DB statement. A late completion
    // must not open another transaction/page or proceed from upsert to commit.
    if (failure) throw failure;
    const time = now();
    const gap = time - since;
    remaining[phase] -= gap;
    since = time;
    if (remaining[phase] <= 0) throw expire("budget");
    if (gap >= ms) throw expire("stall");
    phase =
      stage === "catalog_repair" || stage === "catalog_verify"
        ? "catalog"
        : "portfolio";
    arm();
  };
  arm();
  try {
    return await Promise.race([
      timeout,
      Promise.resolve().then(async () => {
        const result = await run(checkpoint, available);
        checkpoint("done");
        return result;
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
