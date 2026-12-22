import type { BackgroundPositionResult } from "./polymarket-background-positions.js";
import { runWalletIntelDiscoveryQueue } from "./wallet-intel-discovery-queue.js";

type Discover = (
  owner: string,
  budgetMs: number,
) => Promise<BackgroundPositionResult>;

/** Recheck prior exposure on chain, even if discovery is empty/unavailable.
 * The extra IDs are observation targets, never evidence of a balance. */
export function withPreviousExposure(
  read: FollowedDiscoveryRead,
  prior: ReadonlyMap<string, ReadonlySet<string>>,
): FollowedDiscoveryRead {
  return async (address) => {
    const inventory = await read(address);
    const previous = prior.get(address.toLowerCase());
    if (!previous?.size) return inventory;
    const combined = new Map(
      (inventory ?? []).map((item) => [item.tokenId, item]),
    );
    for (const tokenId of previous)
      if (!combined.has(tokenId))
        combined.set(tokenId, { tokenId, averagePrice: null });
    return [...combined.values()];
  };
}

/** Per refresh, not per subscriber. Only the background walker may own Redis
 * cursors; never populate the interactive position cache with this inventory. */
export async function followedDiscoveryPass(input: {
  addresses: string[];
  concurrency: number;
  sliceBudgetMs: number;
  discover: Discover;
  protocolAddresses: readonly string[];
}) {
  const excluded = new Set(input.protocolAddresses.map((a) => a.toLowerCase()));
  const attempted = new Set<string>();
  const pending = new Map<string, Promise<void>>();
  const completed = new Map<string, BackgroundPositionResult>();
  const summary = {
    selected: 0,
    complete: 0,
    empty: 0,
    excluded: 0,
    partial: 0,
    failed: 0,
    retries: 0,
    resumed: 0,
    recovered: 0,
    continuations: 0,
    reasons: {} as Record<string, number>,
  };
  const run = async (targets: string[]) => {
    const queue = await runWalletIntelDiscoveryQueue({
      targets,
      concurrency: Math.min(input.concurrency, 2),
      repairTransient: true,
      sliceBudgetMs: input.sliceBudgetMs,
      discover: input.discover,
    });
    summary.continuations += queue.summary.continuations;
    summary.retries += queue.summary.pageRetries;
    for (const owner of targets) {
      const item = queue.errors.has(owner)
        ? undefined
        : queue.results.get(owner);
      attempted.add(owner);
      summary.selected++;
      if (item?.resumed) summary.resumed++;
      if (item?.status === "complete") {
        summary.complete++;
        if (!item.tokens.length) summary.empty++;
        if (item.resumed || item.retries || queue.repairs.has(owner))
          summary.recovered++;
        completed.set(owner, item);
      } else {
        const reason = item?.reason ?? "discovery_failure";
        if (reason === "protocol_contract") {
          excluded.add(owner);
          summary.excluded++;
        } else {
          if (item?.pages) summary.partial++;
          else summary.failed++;
          console.warn("[wallets:intel:refresh] followed discovery gap", {
            owner,
            reason,
            pages: item?.pages,
            httpStatus: item?.httpStatus,
            rateLimitSource: item?.rateLimitSource,
            timeoutCause: item?.timeoutCause,
            retryAfterMs: item?.retryAfterMs,
            parameter: item?.parameter,
            resumable: item?.checkpointAvailable,
          });
        }
        summary.reasons[reason] = (summary.reasons[reason] ?? 0) + 1;
      }
    }
  };
  const unique = [...new Set(input.addresses.map((a) => a.toLowerCase()))];
  const targets = unique.filter((a) => !excluded.has(a));
  summary.selected = summary.excluded = unique.length - targets.length;
  await run(targets);
  return {
    summary,
    completed,
    excluded: (address: string) => excluded.has(address.toLowerCase()),
    count: (address: string) =>
      completed.get(address.toLowerCase())?.tokens.length ?? 0,
    async read(address: string) {
      const owner = address.toLowerCase();
      if (excluded.has(owner)) return null;
      // Linked funders are only known after the user-scoped expansion. Share
      // their in-flight reads as well, including on an RPC fallback.
      if (!attempted.has(owner)) {
        if (!pending.has(owner))
          pending.set(
            owner,
            run([owner]).finally(() => pending.delete(owner)),
          );
        await pending.get(owner);
      }
      return completed.get(owner)?.tokens ?? null;
    },
  };
}

export type FollowedDiscoveryRead = Awaited<
  ReturnType<typeof followedDiscoveryPass>
>["read"];
