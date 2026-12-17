import { parsePolymarketMarketAssets } from "@hunch/shared";
import { isRecord } from "../lib/type-guards.js";
import {
  fetchEvmBlockNumber,
  fetchEvmBlockTimestamp,
  fetchErc1155BalancesForOwnerTokenPairs,
} from "./polygon-rpc.js";

type Source = {
  walletId: string;
  address: string;
  shares: number;
  grossOnly?: boolean;
};
type Leg = {
  walletId: string;
  side: string;
  positionShares: number | null;
  observedAt: string | null;
};

// Missing or asynchronous opposite snapshots have no known historical net.
// Compare gross with gross then, but always check the current net direction.
export function sourceBaseline(leg: Leg, positions: Leg[]) {
  const opposite = positions.find(
    (p) =>
      p.walletId === leg.walletId &&
      p.side !== leg.side &&
      p.observedAt &&
      leg.observedAt &&
      Date.parse(p.observedAt) === Date.parse(leg.observedAt),
  );
  const gross = leg.positionShares ?? 0;
  return opposite?.positionShares != null && opposite.positionShares >= 0
    ? { shares: gross - opposite.positionShares, grossOnly: false }
    : { shares: gross, grossOnly: true };
}
export function sourceAtSnapshot(
  walletId: string,
  side: string,
  positions: Leg[],
  lookbackHours: number,
  now: number,
) {
  const leg = positions.find((p) => p.walletId === walletId && p.side === side);
  const age = now - Date.parse(leg?.observedAt ?? "");
  return leg && age >= 0 && age <= lookbackHours * 3600000
    ? sourceBaseline(leg, positions)
    : { shares: 0, grossOnly: true };
}
export type SourceCheck = {
  key: string;
  metadata: unknown;
  side: "YES" | "NO";
  token: string;
  generation?: string;
  sources: Source[];
};
type Balances = Map<string, Map<string, bigint>>;
type Sample = {
  walletId: string;
  grossOnly: boolean;
  baseline: number;
  selected: number;
  opposite: number;
  net: number;
};
export type HolderObservation = {
  block: number;
  asOf: string;
  samples: Sample[];
};

function bind(c: SourceCheck) {
  const protocol = parsePolymarketMarketAssets(
    isRecord(c.metadata) ? c.metadata.polymarketProtocol : null,
  );
  if (!protocol || !c.sources.length) return null;
  const index = c.side === "YES" ? 0 : 1;
  const generation = `137:${protocol.positionContract.toLowerCase()}:${protocol.protocolVersion}`;
  if (
    protocol.assets[index] !== c.token ||
    (c.generation !== undefined && c.generation !== generation)
  )
    return null;
  return {
    contract: protocol.positionContract,
    selected: c.token,
    opposite: protocol.assets[1 - index]!,
  };
}

export function sourceSamples(
  c: SourceCheck,
  balances: Balances,
): Sample[] | null {
  const assets = bind(c);
  if (!assets) return null;
  const result: Sample[] = [];
  for (const s of c.sources) {
    const legs = balances.get(s.address.toLowerCase());
    const selected = legs?.get(assets.selected),
      opposite = legs?.get(assets.opposite);
    if (
      selected == null ||
      opposite == null ||
      !(s.shares > 0) ||
      !Number.isFinite(s.shares)
    )
      return null;
    result.push({
      walletId: s.walletId,
      grossOnly: s.grossOnly === true,
      baseline: s.shares,
      selected: Number(selected) / 1e6,
      opposite: Number(opposite) / 1e6,
      net: Number(selected - opposite) / 1e6,
    });
  }
  return result;
}

// Pin both legs of every source to one fresh block. Never infer a zero
// balance from partial RPC data or from a missing hourly DB snapshot.
export async function observeSources(
  checks: SourceCheck[],
  rpc: { rpcUrl: string; timeoutMs: number },
) {
  const observations = new Map<string, HolderObservation>();
  const groups = new Map<string, SourceCheck[]>();
  for (const c of checks) {
    const assets = bind(c);
    if (assets)
      groups.set(assets.contract, [...(groups.get(assets.contract) ?? []), c]);
  }
  if (!groups.size || !rpc.rpcUrl) return observations;
  // Three sequential reads at most; no inherited Wallet Intel backoff on
  // the live order / hard-stop path. Retry monitoring on the next cycle.
  const request = {
    ...rpc,
    timeoutMs: Math.min(rpc.timeoutMs, 1500),
    maxAttempts: 1,
  };
  const height = await fetchEvmBlockNumber({ ...request, bypassCache: true });
  const timestamp = await fetchEvmBlockTimestamp({
    ...request,
    blockNumber: height,
  });
  if (!timestamp || !Number.isSafeInteger(Number(height))) return observations;
  const timeMs = Number(timestamp) * 1000;
  const block = Number(height);
  await Promise.all(
    [...groups].map(async ([contractAddress, batch]) => {
      const pairs = batch.flatMap((c) => {
        const { selected, opposite } = bind(c)!;
        return c.sources.flatMap(({ address: owner }) => [
          { owner, tokenId: selected },
          { owner, tokenId: opposite },
        ]);
      });
      const balances = await fetchErc1155BalancesForOwnerTokenPairs({
        ...request,
        contractAddress,
        pairs,
        blockNumber: block,
      });
      const age = Date.now() - timeMs;
      if (age < -5000 || age > 60000) return;
      for (const c of batch) {
        const samples = sourceSamples(c, balances);
        if (samples)
          observations.set(c.key, {
            block,
            asOf: new Date(timeMs).toISOString(),
            samples,
          });
      }
    }),
  );
  return observations;
}

export function sourcePublicationIssue(
  read: HolderObservation | undefined,
  ask: number,
  policy: {
    minMeaningfulHolderUsdDelta: number;
    minMeaningfulHolderPctDelta: number;
  },
) {
  if (!read?.samples.length || !(ask > 0 && ask <= 1))
    return "source_unverified";
  for (const { net, baseline, grossOnly, selected } of read.samples) {
    if (net <= 0) return net < 0 ? "source_opposite" : "source_flat";
    const reduction = baseline - (grossOnly ? selected : net);
    if (
      grossOnly &&
      net < baseline &&
      selected > net &&
      (baseline - net >= baseline * policy.minMeaningfulHolderPctDelta ||
        (baseline - net) * ask >= policy.minMeaningfulHolderUsdDelta)
    )
      return "source_net_insufficient";
    if (
      reduction > 0.000001 &&
      (reduction >= baseline * policy.minMeaningfulHolderPctDelta ||
        reduction * ask >= policy.minMeaningfulHolderUsdDelta)
    )
      return "source_reduced";
  }
  return null;
}
