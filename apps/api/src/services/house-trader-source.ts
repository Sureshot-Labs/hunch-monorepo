import type { DbQuery } from "../db.js";
import type { Action } from "./house-trader-store.js";
import {
  observeSources,
  sourceBaseline,
  type HolderObservation,
  type SourceCheck,
} from "./holder-source-balance.js";

// Only the originating signal(s) on this page of positions. For pre-upgrade
// fills the reference is the published snapshot, not an alleged chain read.
export const houseSourcesSql = `select n.id,n.source_id,m.event_id,m.metadata->'polymarketProtocol' as protocol,
 n.metrics->'socialInstrumentV1' as instrument,
 coalesce(n.metrics#>>'{signalPerformance,primaryHolderWalletId}',n.model_meta#>>'{primary_holder_credentials,primaryHolder,walletId}') as representative_id,
 n.model_meta#>'{holderConvictionV1,samples}' is not null as verified,
 n.lineage#>'{decision_snapshot,publicComparisonPositions}' as snapshot_legs,
 w.address,src.payload
 from ai_notes n join unified_markets m on m.id=n.source_id
 cross join lateral jsonb_array_elements(case
 when jsonb_typeof(n.model_meta#>'{holderConvictionV1,samples}')='array' then n.model_meta#>'{holderConvictionV1,samples}'
 when jsonb_typeof(n.lineage#>'{decision_snapshot,publicComparisonPositions}')='array'
 then n.lineage#>'{decision_snapshot,publicComparisonPositions}' else '[]'::jsonb end) src(payload)
 left join wallets w on w.id=case when src.payload->>'walletId' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' then (src.payload->>'walletId')::uuid end
 where n.id=any($1::uuid[]) and n.producer_type='holder_research' and n.note_type='signal'
 and n.lineage->>'revision_kind'='initial' and n.source_kind='market' and m.venue='polymarket'
 and (n.model_meta#>'{holderConvictionV1,samples}' is not null or
   (src.payload->>'side'=n.metrics#>>'{socialInstrumentV1,outcome}'
   and (src.payload->>'strong'='true' or src.payload->>'walletId'=coalesce(n.metrics#>>'{signalPerformance,primaryHolderWalletId}',n.model_meta#>>'{primary_holder_credentials,primaryHolder,walletId}'))))`;

export function sourceMovement(
  observation: HolderObservation,
  reference: "snapshot" | "block",
  representativeId?: string,
) {
  const worst = observation.samples.reduce((a, b) =>
    a.net / a.baseline < b.net / b.baseline ? a : b,
  );
  const ratio = worst.net / worst.baseline;
  const state =
    ratio < 0
      ? "opposite"
      : ratio === 0
        ? "flat"
        : worst.grossOnly &&
            ratio <= 0.7 &&
            worst.selected > 0.7 * worst.baseline
          ? "hedged"
          : (worst.grossOnly ? worst.selected / worst.baseline : ratio) <= 0.5
            ? "halved"
            : ratio <= 0.7
              ? "reduced"
              : "retained";
  return {
    state,
    reference,
    grossOnly: worst.grossOnly,
    asOf: observation.asOf,
    block: observation.block,
    sourceCount: observation.samples.length,
    remainingPct:
      Math.round(
        (worst.grossOnly ? worst.selected / worst.baseline : ratio) * 10000,
      ) / 100,
    currentNetShares: observation.samples.length === 1 ? worst.net : null,
    sources: observation.samples.map((s) => ({
      representative: representativeId ? s.walletId === representativeId : null,
      weakest: s === worst,
      baselineShares: s.baseline,
      grossOnly: s.grossOnly,
      selectedShares: s.selected,
      oppositeShares: s.opposite,
      netShares: s.net,
    })),
  };
}

export type SourceMovement = ReturnType<typeof sourceMovement>;

export async function houseSourceMovements(
  db: DbQuery,
  positions: Action[],
  rpc: { rpcUrl: string; timeoutMs: number },
) {
  const ids = positions
    .map((p) => p.request.noteId)
    .filter(
      (id): id is string =>
        typeof id === "string" &&
        /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id),
    );
  const result = new Map<string, SourceMovement>();
  if (!ids.length) return result;
  const { rows } = await db.query(houseSourcesSql, [ids]);
  const refs = new Map<string, "snapshot" | "block">();
  const checks: SourceCheck[] = [];
  const representatives = new Map<string, string>();
  for (const p of positions) {
    const records = rows.filter((r) => r.id === p.request.noteId);
    const first = records[0];
    const binding = first?.instrument;
    if (
      !binding ||
      !p.token_id ||
      !p.outcome ||
      binding.venue !== "polymarket" ||
      first.event_id !== p.event_id ||
      first.source_id !== p.market_id ||
      binding.marketId !== p.market_id ||
      binding.tokenId !== p.token_id ||
      binding.outcome !== p.outcome ||
      typeof p.request.generation !== "string" ||
      binding.generation !== p.request.generation
    )
      continue;
    const sources = records.flatMap((r) => {
      if (!r.address) return [];
      const base = r.verified
        ? { shares: r.payload.net, grossOnly: false }
        : sourceBaseline(r.payload, r.snapshot_legs);
      return typeof base.shares === "number" && base.shares > 0
        ? [
            {
              walletId: r.payload.walletId,
              address: r.address as string,
              ...base,
            },
          ]
        : [];
    });
    if (!sources.length || sources.length !== records.length) continue;
    refs.set(p.id, first.verified ? "block" : "snapshot");
    if (first.representative_id)
      representatives.set(p.id, first.representative_id);
    checks.push({
      key: p.id,
      metadata: { polymarketProtocol: first.protocol },
      side: p.outcome,
      token: p.token_id,
      generation: p.request.generation,
      sources,
    });
  }
  const readings = await observeSources(checks, rpc);
  for (const [id, read] of readings) {
    const ref = refs.get(id);
    if (ref) result.set(id, sourceMovement(read, ref, representatives.get(id)));
  }
  return result;
}
