import { createHash } from "node:crypto";

type Version = { id: string; createdAt: string; digest: string };
export type HouseExitBasis = {
  versions: Version[];
  price: number;
  sourceState?: string;
};
export function houseExitBasis<
  T extends { id: string; at: string; createdAt: string },
>(facts: T[], price: number, sourceState?: string): HouseExitBasis {
  return {
    price,
    ...(sourceState ? { sourceState } : {}),
    versions: facts
      .map(({ at: _checked, createdAt, id, ...content }) => ({
        id,
        createdAt,
        digest: createHash("sha256")
          .update(JSON.stringify(content))
          .digest("hex"),
      }))
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      ),
  };
}
// Aging out, reordering rows or touching updated_at is not new information.
// The newest creation tuple also excludes an older note exposed by removal.
function addsEvidence(previous: Version[], current: Version[]) {
  const head = previous[0];
  return current.some((v) => {
    const known = previous.find((p) => p.id === v.id);
    return known
      ? known.digest !== v.digest
      : !head ||
          v.createdAt > head.createdAt ||
          (v.createdAt === head.createdAt && v.id > head.id);
  });
}
export type HouseAiExitCheckpoint = {
  hash: string;
  price: number;
  sequence: number;
  revision?: number;
  // Absent on historical checkpoints: never treat those as failed attempts.
  actionId?: string;
  retryCount?: number;
  basis?: HouseExitBasis;
};

export type HouseAiExitAttempt = {
  state: string;
  reason: string | null;
  reference: string | null;
  updated_at: Date;
  review_at?: Date;
  evaluated?: HouseExitBasis | null;
};
// Before v2 a checkpoint carried a hash over volatile fields, not the
// evidence actually sent. Seed it once without charging or placing a sell.
export function legacyHouseExitBasis(
  old: HouseAiExitCheckpoint | undefined,
  revision: number,
  basis: HouseExitBasis,
) {
  return old &&
    old.revision === revision &&
    !old.basis &&
    /^[0-9a-f]{64}$/.test(old.hash)
    ? { ...old, hash: "evidence-v2", basis: { ...basis, price: old.price } }
    : null;
}

const retryableBeforeSend = new Set([
  "exit_trigger_changed",
  "ai_key_unavailable",
  "ai_rate_limited",
  "ai_exit_quote_changed",
  "sell_balance_changed_before_send",
  "ai_provider_rejected",
  "ai_response_unavailable",
  "venue_disabled",
  "preflight_unavailable",
  "venue_balance_sync_unavailable",
  "stale_orderbook",
  "missing_top_of_book",
  "no_liquidity",
  "fee_unavailable",
  "invalid_orderbook",
]);

/** Returns the retry count for a fresh evaluation, never a command to resend. */
export function nextHouseAiExitReview(
  old: HouseAiExitCheckpoint | undefined,
  attempt: HouseAiExitAttempt | undefined,
  next: {
    hash: string;
    price: number;
    revision: number;
    priceChangeBps: number;
    basis?: HouseExitBasis;
  },
  now: number,
): number | null {
  if (!old || old.revision !== next.revision) return 0;
  const basis = attempt?.evaluated ?? old.basis;
  // Only debounce price noise, per position, from the last completed attempt.
  // Material research, revised settings, hard exits and their own retries
  // do not need to wait for this price-only window.
  const priceReviewReady =
    !attempt ||
    now - (attempt.review_at ?? attempt.updated_at).getTime() >= 10 * 60_000;
  const changed =
    (basis && next.basis
      ? addsEvidence(basis.versions, next.basis.versions) ||
        (!!next.basis.sourceState &&
          next.basis.sourceState !== "retained" &&
          next.basis.sourceState !== basis.sourceState)
      : old.hash !== next.hash) ||
    (priceReviewReady &&
      next.priceChangeBps > 0 &&
      Math.abs((basis?.price ?? old.price) - next.price) >=
        next.priceChangeBps);
  if (!old.actionId || !attempt) return changed ? 0 : null;
  if (attempt.state !== "skipped" && attempt.state !== "done") return null;
  const failedAt = attempt.updated_at.getTime();
  const budgetBlocked =
    attempt.state === "skipped" &&
    attempt.reference === null &&
    attempt.reason === "ai_budget_or_claim_unavailable";
  if (budgetBlocked) {
    // Both the reservation and its daily ceiling use UTC. Check a fresh policy
    // revision immediately; unchanged limits need no repeated failed jobs today.
    const reset = new Date(failedAt);
    reset.setUTCHours(24, 0, 0, 0);
    if (now < reset.getTime()) return null;
  }
  if (changed) return 0;
  if (attempt.state !== "skipped" || !attempt.reason) return null;
  const safeFailure =
    budgetBlocked ||
    (attempt.reference === null && retryableBeforeSend.has(attempt.reason)) ||
    // Only the definitive rejection or verified zero-fill pathways set these.
    attempt.reason === "venue_definitive_rejection" ||
    attempt.reason === "venue_no_fill";
  if (!safeFailure) return null;
  const count = old.retryCount ?? 0;
  // 5, 15, then 60 minutes: recover without repeatedly billing a bad provider.
  const wait = [5, 15, 60][Math.min(count, 2)] * 60_000;
  return budgetBlocked || now >= failedAt + wait
    ? Math.min(count + 1, 2)
    : null;
}
