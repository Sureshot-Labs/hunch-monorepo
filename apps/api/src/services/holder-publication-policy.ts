// Sidecar-safe subset: do not import the API-wide env/runtime-policy resolver.
import { fetchActiveRuntimePolicy } from "@hunch/db";
import type { DbQuery } from "../db.js";
import type { SignalBotNote } from "./signal-bot-contracts.js";
import { holderPublicationComparisonSchema } from "../schemas/holder-publication-comparison.js";
import {
  assessHolderSideChange,
  publicSnapshotPositions,
  type HolderContractHistory,
} from "./holder-research-publication-history.js";

// Issued only by the final evidence check, never by the model or the shortlist.
export type SportsSpecialistProof = {
  version: 1;
  qualification: string;
  marketId: string;
  segment: string;
  side: "YES" | "NO";
  walletId: string;
};

// The relative position exception does not require the specialist z-score.
export type SportsPositionProof = SportsSpecialistProof & {
  kind: "relative_position";
  observedAt: string;
  activityAt: string;
};

function sharpQualification(row: Record<string, unknown>) {
  return [
    row.minHolderPositionUsd ?? 5_000,
    row.minResolvedWinRateEdge30d ?? 0.1,
    row.minResolvedEdgeZScore30d ?? 1.5,
    row.minResolvedEdgeSampleCount30d ?? 10,
    row.minResolvedStakeUsd30d ?? 0,
    row.minTrades30d ?? 10,
  ];
}

export function sportsPositionQualification(value: unknown) {
  const row = (value ?? {}) as Record<string, unknown>;
  return JSON.stringify([
    "segment-v2",
    row.singleGameSportsRequirePositivePnl ?? true,
    ...sharpQualification(row),
    row.minSidePositionUsd ?? 25_000,
    row.activityLookbackHours ?? 24,
    row.candidateLookbackHours ?? 72,
  ]);
}

// Compare only criteria used by isSharpHolder, holderHasStrongCredential and
// the segment check. A model or budget edit cannot invalidate a valid proof.
export function specialistQualification(value: unknown) {
  const row = (value ?? {}) as Record<string, unknown>;
  return JSON.stringify([
    "segment-v2",
    row.singleGameSportsMinHolderUsd ?? 25_000,
    row.singleGameSportsMinEdge ?? 0.15,
    row.singleGameSportsMinSamples ?? 20,
    row.singleGameSportsRequirePositivePnl ?? true,
    ...sharpQualification(row),
  ]);
}

type SportsNote = Pick<
  SignalBotNote,
  | "marketId"
  | "marketSegment"
  | "holderWalletId"
  | "holderSide"
  | "holderActorMode"
  | "holderClusterSharpHolders"
  | "holderClusterSharpUsd"
  | "metrics"
  | "createdAt"
>;

function matchesSportsProof(
  note: SportsNote,
  side: "YES" | "NO",
  policy: ReturnType<typeof parseHolderPublicationPolicy>,
) {
  const matches = (
    proof: Partial<SportsSpecialistProof> | undefined,
    qualification: string,
  ) =>
    proof?.version === 1 &&
    proof.qualification === qualification &&
    note.holderActorMode === "single_holder" &&
    !!note.marketId &&
    proof.marketId === note.marketId &&
    !!note.holderWalletId &&
    proof.walletId === note.holderWalletId &&
    proof.segment === note.marketSegment &&
    proof.side === side &&
    note.holderSide === side;
  if (
    note.marketSegment !== "sports_other_game" &&
    matches(
      note.metrics?.sportsSpecialistV1 as
        | Partial<SportsSpecialistProof>
        | undefined,
      policy.specialistQualification,
    )
  )
    return true;
  const proof = note.metrics?.sportsPositionV1 as
    | Partial<SportsPositionProof>
    | undefined;
  return (
    proof?.kind === "relative_position" &&
    matches(proof, policy.sportsPositionQualification) &&
    Date.parse(proof.activityAt ?? "") <= Date.parse(proof.observedAt ?? "") &&
    Date.parse(proof.observedAt ?? "") <= Date.parse(note.createdAt)
  );
}

export function parseHolderPublicationPolicy(value: unknown) {
  const row =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const finite = (key: string, fallback: number) =>
    typeof row[key] === "number" && Number.isFinite(row[key]) && row[key] >= 0
      ? row[key]
      : fallback;
  return {
    specialistQualification: specialistQualification(row),
    sportsPositionQualification: sportsPositionQualification(row),
    singleGameSportsClusterOnly: row.singleGameSportsClusterOnly !== false,
    sideChangeRequiresEvidence: row.sideChangeRequiresEvidence !== false,
    minSidePositionUsd: finite("minSidePositionUsd", 25_000),
    minMeaningfulHolderUsdDelta: finite("minMeaningfulHolderUsdDelta", 5_000),
    minMeaningfulHolderPctDelta: finite("minMeaningfulHolderPctDelta", 0.25),
  };
}
export async function loadHolderPublicationPolicy(db: DbQuery) {
  const row = await fetchActiveRuntimePolicy(db, "holder_research");
  return parseHolderPublicationPolicy(row?.payload);
}
export function sportsDeliveryBlocked(
  note: SportsNote,
  side: "YES" | "NO",
  policy: ReturnType<typeof parseHolderPublicationPolicy>,
) {
  return Boolean(
    policy.singleGameSportsClusterOnly &&
    note.marketSegment?.endsWith("_game") &&
    (note.holderActorMode !== "sharp_cluster" ||
      (note.holderClusterSharpHolders ?? 0) < 2 ||
      (note.holderClusterSharpUsd ?? 0) < policy.minSidePositionUsd) &&
    !matchesSportsProof(note, side, policy),
  );
}

export function validatePendingHolderPublication(input: {
  note: SignalBotNote;
  policy: ReturnType<typeof parseHolderPublicationPolicy>;
  history: HolderContractHistory;
  side: "YES" | "NO";
}) {
  const { note, policy } = input;
  // The delivery reader recomputes marketSegment using current taxonomy.
  if (sportsDeliveryBlocked(note, input.side, policy)) {
    return { allowed: false, reason: "single_game_sports_cluster_required" };
  }
  const saved = note.metrics?.holderPublicationComparisonV1 as
    | Record<string, unknown>
    | undefined;
  const parsed = holderPublicationComparisonSchema.safeParse(saved?.comparison);
  return assessHolderSideChange({
    enabled: policy.sideChangeRequiresEvidence,
    singleGame: note.marketSegment?.endsWith("_game"),
    side: input.side,
    history: input.history,
    comparison: parsed.success ? parsed.data : null,
    positions: publicSnapshotPositions(note.decisionSnapshot),
    externalResearch: note.modelMeta.external_research,
    externalFactEvidence: note.modelMeta.update_evidence,
    minUsd: policy.minMeaningfulHolderUsdDelta,
    minPct: policy.minMeaningfulHolderPctDelta,
    now: new Date(note.createdAt),
  });
}
