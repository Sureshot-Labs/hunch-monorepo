import { catalogValue } from "../world/metrics.js";
import { createHash } from "node:crypto";
import {
  diverseFirst,
  holderDiscovery,
  newDiscoveryMove,
} from "./holder-research-discovery.js";
import {
  sportsDeliveryBlocked,
  parseHolderPublicationPolicy,
  specialistQualification,
  sportsPositionQualification,
  type SportsPositionProof,
  type SportsSpecialistProof,
} from "./holder-publication-policy.js";
import {
  intelHoldingObservation,
  intelPublicActorName,
  INTEL_ACTIVITY_COPY_VERSION,
} from "./intel-activity-copy.js";
import {
  assessHolderSideChange,
  compareHolderPositionQuantities,
  holderPublicationPromptContext,
  holderPublicPositionChanges,
  loadHolderComparisonPositions,
  loadHolderPublicHistory,
  latestHolderComparisonPositions,
  publicHistoryBaselineMatches,
  publicSnapshotPositions,
  type HolderContractHistory,
  type HolderPublicPosition,
} from "./holder-research-publication-history.js";
import { buildSocialInstrument } from "./social-instrument.js";
import {
  publicationQuoteQuality,
  readFrozenPublicationEntry,
} from "./signal-publication-snapshot.js";
import { resolveLimitlessPositionContract } from "./limitless-protocol-config.js";
import {
  buildHolderResearchPriceMovement,
  loadHolderResearchPriceBaselines,
  HOLDER_RESEARCH_PRICE_MOVEMENT_VERSION,
  type HolderResearchPriceBaseline,
  type HolderResearchPriceMovement,
} from "./holder-research-price-movement.js";

import {
  getMarketPriceSideState,
  type MarketPriceBlocker,
  type MarketPriceState,
} from "@hunch/shared";
import type { PoolClient } from "pg";

import {
  containsHolderResearchExternalClaim,
  normalizeHolderResearchExternalResearchV2,
  parseHolderResearchExternalResearchV2,
  type HolderResearchAgentOutputV1,
  type HolderResearchBucket,
  type HolderResearchExternalResearchV2,
  type HolderResearchFinalOutputV2,
  type HolderResearchStatus,
} from "../schemas/holder-research.js";
import type { HolderResearchPolicy } from "./runtime-policies.js";
import {
  buildMarketTypeText,
  classifyMarketSegment,
  classifyMarketSegmentFromText,
  classifyMarketType,
  classifyMarketTypeFromText,
  computeMarketHoursToClose,
  type MarketSegment,
  type MarketType,
} from "./market-type-classifier.js";
import {
  buildMarketSideCopy,
  buildMarketSideCopyPair,
  type MarketSideCopy,
} from "./market-side-copy.js";
import { resolveTelegramMarketPresentation } from "./telegram-market-presentation.js";
import { buildHolderResearchSignalEvidence } from "./holder-research-signal-evidence.js";
import {
  buildHolderResearchUpdateV1,
  buildSignalPriceSnapshotV1,
  buildTelegramMarketIdentityV1,
  HOLDER_RESEARCH_PUBLICATION_DECISION_V1,
  type HolderResearchPublicationAuditV1,
  type HolderResearchPublicationRejectionReason,
  type HolderResearchUpdateV1,
  type SignalPriceSnapshotV1,
  type TelegramMarketIdentityV1,
} from "./signal-publication-contract.js";
import {
  buildWalletIntelAcceptingOrdersSql,
  buildWalletIntelTrackableMarketSql,
} from "./wallet-intel-market-eligibility.js";
import {
  loadWalletMarketTaxonomyMetricsMaps,
  makeWalletMarketSegmentMetricKey,
  makeWalletMarketTypeMetricKey,
  type WalletMarketSegmentMetric,
  type WalletMarketTypeMetric,
} from "./wallet-market-type-metrics.js";
import { buildWalletMmSuspectedSql } from "./wallet-intel-mm.js";
import { loadLatestWalletPositionNowMap } from "./wallet-position-approx.js";
import { makeWalletPositionLedgerKey } from "./wallet-position-ledger.js";
import {
  buildHolderResearchSignalSnapshot,
  loadHolderResearchPerformanceCalibrationMemo,
  resolveHolderResearchFinalYesProbability,
} from "./holder-research-performance.js";
import { parseMarketOutcomes } from "./wallet-intel-helpers.js";
import { resolveHolderResearchPublishHorizon } from "./holder-research-horizon.js";
import { resolveVerifiedExternalSourceUrl } from "./holder-research-source-url.js";
import {
  resolveWalletTrackingSubjectsEnabled,
  upsertWalletTrackingSubjects,
} from "./wallet-tracking-subjects.js";

type Queryable = Pick<PoolClient, "query">;

export type HolderResearchSideKey = "YES" | "NO";

export const HOLDER_RESEARCH_EXTERNAL_SEARCH_SPORTS_WORDING =
  "For sports and esports, verify the exact fixture, competition, season, team category, start time and pre-match or live state. Seek official team, federation or tournament updates and reliable beat reporters on X when live injuries, suspensions, roster changes or lineups need checking. Separate confirmed absences and announced starters from doubtful players, predicted lineups and betting previews. A preview's pick or fan poll is opinion, not team news. Resolve availability conflicts using the exact fixture, source authority and timing; a later official lineup or correction can supersede an earlier report. Attribute any remaining disagreement. Never present a player as both unavailable and a confirmed starter for the same fixture at the same time. Distinguish regulation-time results from qualification, extra time or series outcomes.";

export type HolderResearchMmThresholds = {
  whaleUsd: number;
  whaleUsdSolana: number;
};

export type HolderResearchEvidence = {
  id: string;
  kind: "market" | "event" | "side" | "holder" | "activity" | "note";
  title: string;
  summary: string;
  relevance: number;
};

export type HolderResearchRelatedPosition = {
  eventId?: string | null;
  marketId: string;
  marketTitle: string;
  eventTitle: string | null;
  side: HolderResearchSideKey;
  positionUsd: number;
  yesProbability: number | null;
  snapshotAt: string | null;
};

export type HolderResearchMarketMovementContext = {
  yesProbabilityNow: number | null;
  yesDeltaProbability24h: number | null;
  priceBaseline?: HolderResearchPriceBaseline | null;
  priceMovement?: HolderResearchPriceMovement;
  volume24h: number | null;
  volumeChange24h: number | null;
  volumeChangePct24h: number | null;
  liquidity: number | null;
  liquidityChange24h: number | null;
  liquidityChangePct24h: number | null;
  openInterestChange24h: number | null;
  openInterestChangePct24h: number | null;
  updatedAt: string | null;
  previousDecisionYesProbability: number | null;
  yesChangeSincePreviousDecision: number | null;
  previousDecisionCheckedAt: string | null;
};

export type HolderResearchLivePriceCheck = {
  blockersBySide: Record<HolderResearchSideKey, MarketPriceBlocker[]>;
  checkedAt: string;
  fresh: boolean;
  sideBuyPrices: Record<HolderResearchSideKey, number | null>;
  tops?: Record<
    HolderResearchSideKey,
    {
      ask: number | null;
      asOf: string;
      bid: number | null;
      tokenId: string;
    } | null
  >;
  tokenIds: string[];
  yesProbability: number | null;
};

export type HolderResearchHolder = {
  walletId: string;
  address: string;
  chain: string;
  label: string | null;
  identityDisplayName: string | null;
  identityDisplayNameSource: string | null;
  identityProfileUrl: string | null;
  side: HolderResearchSideKey;
  positionUsd: number;
  positionShares: number | null;
  openPnlUsd: number | null;
  realizedPnlUsd: number | null;
  totalPnlUsd: number | null;
  avgEntryPrice: number | null;
  currentPrice: number | null;
  entryToCurrentDelta: number | null;
  approxReliable: boolean | null;
  approxPnlSource: "activity" | "snapshot" | null;
  positionSnapshotAt: string | null;
  firstObservedActivityAt?: string | null;
  latestSupportingActivityAt?: string | null;
  livePositionConfirmedAt?: string | null;
  // Live quantity still matches the snapshot of this specific BUY.
  confirmedSportsBuyAt?: string | null;
  discoveryActivity?: {
    // A verified, unusually large relative increase or concurrent cohort.
    // Research ranking only; never a substitute for live confirmation.
    flowLead?: boolean;
    deltaShares?: number | null;
    unmatchedDelta?: number | null;
    lastSeen: string | null;
    availableAt?: string | null;
    at: string | null;
    action: "BUY" | "SELL" | null;
    usd: number | null;
  };
  pnl30dUsd: number | null;
  resolvedWinRateEdge30d: number | null;
  resolvedEdgeZScore30d: number | null;
  resolvedEdgeSampleCount30d: number | null;
  resolvedStakeUsd30d: number | null;
  trades30d: number | null;
  winRate30d: number | null;
  volume30dUsd: number | null;
  walletKind: string | null;
  ownerAddress: string | null;
  walletUsdLikeBalance: number | null;
  ownerUsdLikeBalance: number | null;
  mmSuspected: boolean;
  marketTypeMetrics30d?: WalletMarketTypeMetric | null;
  marketSegmentMetrics30d?: WalletMarketSegmentMetric | null;
  relatedOpenPositions: HolderResearchRelatedPosition[];
};

export type HolderResearchSide = {
  side: HolderResearchSideKey;
  usd: number;
  wallets: number;
  openPnlUsd: number | null;
  sharpHolders: number;
  sharpUsd: number;
  bestEdge: number | null;
  bestZScore: number | null;
  bestSampleCount: number | null;
  bestResolvedStakeUsd: number | null;
  bestTrades30d: number | null;
};

export type HolderResearchMarketInput = {
  /** Smaller positions are research context only. Never count them as qualified votes. */
  secondaryPositions?: Partial<
    Record<
      HolderResearchSideKey,
      {
        wallets: number;
        usd: number;
        shares: number;
        oldestAt: string;
        // A single, exact BUY below the holder floor. For Jev only.
        watch?: {
          at: string;
          usd: number;
          shares: number;
          positionUsd: number;
          meanStake: number;
          edge: number;
          samples: number;
          zScore: number;
          pnl30dUsd: number;
          positionShares: number;
        } | null;
      }
    >
  >;
  smallExposureDiscoveryOnly?: boolean;
  marketId: string;
  eventId: string | null;
  venue: string;
  marketTitle: string;
  marketSlug: string | null;
  marketDescription: string | null;
  metadata?: unknown;
  outcomes: string[] | null;
  eventTitle: string | null;
  eventSlug: string | null;
  eventDescription: string | null;
  seriesKey: string | null;
  seriesTitle: string | null;
  resolutionSource: string | null;
  category: string | null;
  closeTime: string | null;
  expirationTime: string | null;
  yesProbability: number | null;
  volume24h: number | null;
  liquidity: number | null;
  marketMovementContext: HolderResearchMarketMovementContext;
  livePriceCheck: HolderResearchLivePriceCheck | null;
  sides: Record<HolderResearchSideKey, HolderResearchSide>;
  holders: HolderResearchHolder[];
  recentActivityUsd: number;
  recentActivityAt: string | null;
  firstObservedActivityAt?: string | null;
  latestSharpSideActivityAt?: string | null;
  crossMarketWalletCount: number;
  previousNote: HolderResearchPreviousNote | null;
};

export type HolderResearchPreviousNote = {
  noteId: string;
  createdAt: string;
  title: string;
  summary?: string | null;
  externalResearch?: HolderResearchExternalResearchV2 | null;
  inputDigest: string | null;
  cooldownUntil: string | null;
  decisionSnapshot?: HolderResearchDecisionSnapshot | null;
  walletTargets: Array<{
    side: HolderResearchSideKey | null;
    walletId: string;
  }>;
};

export type HolderResearchCandidate = {
  /** Final comparison must not treat a USD-only read as fresh shares. */
  liveQuantitiesComplete?: boolean;
  lostDirectionalSupport?: boolean;
  /** Confirmed same share quantities versus this exact publication, not just unchanged dollar marks. */
  unchangedPublicationQuantities?: boolean;
  /** Spare triage slot only. The publication and paid-research gates still use the live ask. */
  lowPriceReview?: true;
  hasMaterialActivitySincePublication?: boolean;
  /** Jev research only unless a small mover independently passes live review. */
  researchOnly?:
    | "fresh_small_side"
    | "sports_lead"
    | "crypto_lead"
    | "watch_move";
  priorCheck?: Pick<
    HolderResearchCachedDecision,
    | "checkedAt"
    | "status"
    | "editorialDuplicate"
    | "snapshot"
    | "researchQuestion"
    | "researchSummary"
  > & { rationale?: string | null };
  discovery?: {
    unseen24h: boolean;
    freshSupport: boolean;
    freshFlow?: boolean;
    lateSupport?: boolean;
    latestIncreaseAt: string | null;
    increased: number;
    reduced: number;
    estimatedIncreaseUsd: number | null;
  };
  publicationHistory?: HolderContractHistory;
  comparisonPositions?: HolderPublicPosition[];
  comparisonPositionsUnavailable?: boolean;
  key: string;
  thesisKey: string;
  inputDigest: string;
  bucket: HolderResearchBucket;
  score: number;
  side: HolderResearchSideKey | null;
  direction: "up" | "down" | "mixed";
  signalType: "catalyst" | "risk" | "update";
  reasons: string[];
  market: HolderResearchMarketInput;
  evidence: HolderResearchEvidence[];
  cooldownUntil: string | null;
  meaningfulDeltaReasons: string[];
  jevPreTriage?: {
    selectedAt: string;
    model: string;
  };
  investigationReserve?: true;
};

export type HolderResearchActorMode =
  | "none"
  | "sharp_cluster"
  | "single_holder";

export type HolderResearchActorSummary = {
  mode: HolderResearchActorMode;
  side: HolderResearchSideKey | null;
  credentialBullets: string[];
  primaryHolder: {
    walletId: string;
    label: string | null;
    side: HolderResearchSideKey;
    positionUsd: number;
    openPnlUsd: number | null;
    pnl30dUsd: number | null;
  } | null;
  cluster: {
    sharpHolders: number;
    sharpUsd: number;
    openPnlUsd: number | null;
    pnl30dUsd: number | null;
    availableSharpHolders: number;
  } | null;
};

export type HolderResearchMarketType = MarketType;
export type HolderResearchMarketSegment = MarketSegment;

export type HolderResearchActorStrength =
  | "cluster"
  | "exceptional_single"
  | "solid_single"
  | "weak_single";

export type HolderResearchCredentialStrength =
  | "strong"
  | "medium"
  | "weak"
  | "contradicted";

export type HolderResearchPriceContext =
  | "with_signal"
  | "against_signal"
  | "already_priced"
  | "flat"
  | "unknown";

export type HolderResearchPublicContextRisk =
  | "confirms_holder"
  | "fully_explains_move"
  | "conflicts_holder"
  | "unknown";

export type HolderResearchFlowProfile =
  | "aligned"
  | "mixed"
  | "raw_opposed"
  | "sharp_opposed"
  | "credential_weighted_minority"
  | "unknown";

export type HolderResearchRepeatProfile =
  | "none"
  | "same_wallet_side"
  | "same_market_side"
  | "independent_persistence";

export type HolderResearchQualityAssessment = {
  marketType: HolderResearchMarketType;
  marketSegment: HolderResearchMarketSegment;
  hoursToClose: number | null;
  publicationHorizon: ReturnType<typeof resolveHolderResearchPublishHorizon>;
  actorStrength: HolderResearchActorStrength;
  credentialStrength: HolderResearchCredentialStrength;
  priceContext: HolderResearchPriceContext;
  publicContextRisk: HolderResearchPublicContextRisk;
  flowProfile: HolderResearchFlowProfile;
  repeatProfile: HolderResearchRepeatProfile;
  riskTags: string[];
  reasons: string[];
};

export type HolderResearchActionabilityBlocker =
  | "live_price_invalid_spread"
  | "live_price_missing_side"
  | "live_price_no_book"
  | "live_price_stale"
  | "live_price_terminal"
  | "live_price_too_high"
  | "support_only_bucket"
  | "no_clear_side"
  | "non_actionable_bucket"
  | "action_price_too_high"
  | "credential_contradicted"
  | "single_game_sports_weak_single"
  | "single_game_sports_cluster_required"
  | "unsupported_crypto_single"
  | "negative_single_minority"
  | "entry_price_below_publish_floor"
  | "publish_horizon_too_long"
  | "research_only_side_exposure"
  | "research_only_sports_lead"
  | "research_only_crypto_lead"
  | "publish_horizon_unknown"
  | "sports_outright_context_only";

export type HolderResearchCandidateActionability = {
  isPrimaryResearchCandidate: boolean;
  supportOnly: boolean;
  estimatedActionPrice: number | null;
  hoursToClose: number | null;
  likelyFinalGateBlockers: HolderResearchActionabilityBlocker[];
  selectionStrengths: string[];
  expiryBoost: number;
};

export type HolderResearchSideDecisionFacts = {
  trackedUsd: number;
  walletCount: number;
  sharpUsd: number;
  sharpHolderCount: number;
  sharpShareOfTracked: number | null;
  bestEdge30d: number | null;
  bestZ30d: number | null;
  resolvedSamples30d: number | null;
  resolvedStakeUsd30d: number | null;
  trades30d: number | null;
  exposureWeightedEdge30d: number | null;
};

export type HolderResearchDecisionFeaturesV2 = {
  version: 2;
  identity: {
    thesisKey: string;
    sourceMarketId: string;
    eventId: string | null;
    venue: string;
    side: HolderResearchSideKey | null;
  };
  market: {
    title: string;
    eventTitle: string | null;
    marketType: HolderResearchMarketType;
    marketSegment: HolderResearchMarketSegment;
    sideLabel: string | null;
    entryPrice: number | null;
    oppositeEntryPrice: number | null;
    priceCheckedAt: string | null;
    hoursToClose: number | null;
    publicationHorizon: ReturnType<typeof resolveHolderResearchPublishHorizon>;
  };
  selectedSide: HolderResearchSideDecisionFacts | null;
  oppositeSide: HolderResearchSideDecisionFacts | null;
  actor: {
    mode: HolderResearchActorMode;
    strength: HolderResearchActorStrength;
    credentialStrength: HolderResearchCredentialStrength;
    credentialLines: string[];
  };
  timing: {
    firstActivityAt: string | null;
    lastActivityAt: string | null;
    latestExactSideHolderActivityAt: string | null;
    positionSnapshotAt: string | null;
    firstActivityAgeHours: number | null;
    lastActivityAgeHours: number | null;
    priceChange24hForSide: number | null;
    priceMovementVersion: typeof HOLDER_RESEARCH_PRICE_MOVEMENT_VERSION;
    priceChangeUnit: "probability";
    priceReferenceAt: string | null;
  };
  context: {
    flowProfile: HolderResearchFlowProfile;
    priceContext: HolderResearchPriceContext;
    repeatProfile: HolderResearchRepeatProfile;
    recentActivityUsd: number;
    meaningfulDeltaReasons: string[];
  };
  gates: {
    publishEligible: boolean;
    jevHorizonReviewSelected: boolean;
    supportOnly: boolean;
    blockers: HolderResearchActionabilityBlocker[];
    strengths: string[];
  };
};

export type HolderResearchSelectionDiagnostics = {
  loaded: number;
  primaryEligible: number;
  supportOnly: number;
  selectedForTriage: number;
  blockedByReason: Record<string, number>;
  selectedByBucket: Record<string, number>;
  expiryBoosted: number;
};

export type HolderResearchSelectionResult = {
  selected: HolderResearchCandidate[];
  skipped: Array<{
    candidate: HolderResearchCandidate;
    reason:
      | "below_score"
      | "cooldown"
      | "quota"
      | "duplicate_market"
      | "support_only"
      | "actionability";
  }>;
};

export type HolderResearchObservationCandidate = {
  candidate: HolderResearchCandidate;
  candidateRank: number;
  selectionTelemetry?: {
    version: 2;
    clusterBonus: number;
    baselineClusterBonus: 0.18;
    liveRank: number;
    baselineRank: number;
    liveScore: number;
    baselineScore: number;
    rankSnapshot: "initial_scan";
    outcomeCoverage: "observed_pool_only";
  };
};

export type HolderResearchPersistDecision = {
  candidate: HolderResearchCandidate;
  output: HolderResearchAgentOutputV1;
  modelMeta: Record<string, unknown>;
};

export type HolderResearchPersistStats = {
  considered: number;
  persisted: number;
  rejected: number;
  rejectedByReason: Partial<
    Record<HolderResearchPublicationRejectionReason, number>
  >;
  skippedExisting: number;
  superseded: number;
  errors: number;
  outcomesByKey: Record<
    string,
    {
      status: "persisted" | "rejected" | "skipped_existing" | "error";
      frozenIdentity?: TelegramMarketIdentityV1;
      reason?: string;
    }
  >;
};

export type HolderResearchResolvedEvaluationStats = {
  considered: number;
  evaluated: number;
  correct: number;
  wrong: number;
  unknown: number;
  errors: number;
};

const PUBLISHABLE_HOLDER_RESEARCH_BUCKETS = new Set<HolderResearchBucket>([
  "followup_existing",
  "sharp_minority",
  "sharp_side",
]);

export type HolderResearchDecisionSnapshot = {
  contractKey?: string;
  exposureBasis?: "directional_v1";
  publicComparisonPositions?: HolderPublicPosition[];
  publicBaselineNoteId?: string | null;
  version: 1;
  priceMovementVersion?: typeof HOLDER_RESEARCH_PRICE_MOVEMENT_VERSION;
  key: string;
  bucket: HolderResearchBucket;
  side: HolderResearchSideKey | null;
  marketId: string;
  eventId: string | null;
  yesProbability: number | null;
  sides: Record<
    HolderResearchSideKey,
    {
      usd: number;
      wallets: number;
      sharpHolders: number;
      sharpUsd: number;
      openPnlUsd: number | null;
    }
  >;
  evidenceHolders: Array<{
    walletId: string;
    side: HolderResearchSideKey;
    positionUsd: number;
    openPnlUsd: number | null;
    relatedOpenPositions: Array<{
      marketId: string;
      side: HolderResearchSideKey;
      positionUsd: number;
    }>;
  }>;
  recentActivityUsd: number;
  recentActivityAt: string | null;
  crossMarketWalletCount: number;
};

export type HolderResearchCachedDecision = {
  researchQuestion?: string;
  researchSummary?: string;
  observedBuyKeys?: string[];
  reviewedAsk?: number;
  confirmedExactDuplicateOfNoteId?: string;
  editorialDuplicate?: boolean;
  version: 1;
  candidateKey: string;
  status: HolderResearchStatus;
  model: string;
  modelConfigSignature?: string;
  checkedAt: string;
  nextEligibleAt: string | null;
  forceEligibleAt: string | null;
  snapshot: HolderResearchDecisionSnapshot;
  digest: string;
  rationale: string | null;
};

export type HolderResearchDecisionCacheEvaluation = {
  action: "analyze" | "skip";
  reason:
    | "no_cache"
    | "cache_parse_error"
    | "cache_key_mismatch"
    | "decision_cache"
    | "editorial_cooldown"
    | "confirmed_editorial_repeat"
    | "quantity_unavailable"
    | "meaningful_delta"
    | "force_recheck"
    | "cooldown_expired"
    | "new_external_context";
  snapshot: HolderResearchDecisionSnapshot;
  digest: string;
  cachedDecision: HolderResearchCachedDecision | null;
  cachedStatus: HolderResearchStatus | null;
  lastCheckedAt: string | null;
  nextEligibleAt: string | null;
  meaningfulDeltaReasons: string[];
};

type HolderResearchPromptPolicy = HolderResearchPolicy;

type HolderResearchPromptMode = "final" | "triage" | "search";

const PROMPT_TEXT_MARKET_MAX = 700;
const PROMPT_TEXT_EVIDENCE_MAX = 320;

type HolderResearchMarketRow = {
  small_exposure_discovery_only?: boolean;
  market_id: string;
  event_id: string | null;
  venue: string;
  market_title: string | null;
  market_slug: string | null;
  market_description: string | null;
  market_metadata: unknown;
  outcomes: string | null;
  event_title: string | null;
  event_slug: string | null;
  event_description: string | null;
  series_key: string | null;
  series_title: string | null;
  resolution_source: string | null;
  category: string | null;
  close_time: Date | string | null;
  expiration_time: Date | string | null;
  best_bid: string | number | null;
  best_ask: string | number | null;
  last_price: string | number | null;
  volume_24h: string | number | null;
  liquidity: string | number | null;
  market_change_24h: string | number | null;
  volume_last_24h_change: string | number | null;
  volume_last_24h_change_pct: string | number | null;
  liquidity_change_24h: string | number | null;
  liquidity_change_pct_24h: string | number | null;
  open_interest_change_24h: string | number | null;
  open_interest_change_pct_24h: string | number | null;
  market_activity_metrics_updated_at: Date | string | null;
  yes_usd: string | number | null;
  no_usd: string | number | null;
  yes_wallets: string | number | null;
  no_wallets: string | number | null;
  yes_sharp_holders: string | number | null;
  no_sharp_holders: string | number | null;
  yes_sharp_usd: string | number | null;
  no_sharp_usd: string | number | null;
  yes_best_edge: string | number | null;
  no_best_edge: string | number | null;
  yes_best_z_score: string | number | null;
  no_best_z_score: string | number | null;
  yes_best_sample_count: string | number | null;
  no_best_sample_count: string | number | null;
  yes_best_resolved_stake_usd: string | number | null;
  no_best_resolved_stake_usd: string | number | null;
  yes_best_trades_30d: string | number | null;
  no_best_trades_30d: string | number | null;
  largest_holder_usd: string | number | null;
  recent_activity_usd: string | number | null;
  recent_activity_at: Date | string | null;
  cross_market_wallet_count: string | number | null;
  top_holders: unknown;
  secondary_positions?: HolderResearchMarketInput["secondaryPositions"] | null;
};

type HolderResearchRelatedPositionRow = {
  event_id?: string | null;
  wallet_id: string;
  market_id: string;
  market_title: string | null;
  event_title: string | null;
  side: string | null;
  position_usd: string | number | null;
  snapshot_at: Date | string | null;
  best_bid: string | number | null;
  best_ask: string | number | null;
  last_price: string | number | null;
  position_source?: HolderResearchPositionReadSource;
};

type HolderResearchResolvedNoteRow = {
  note_id: string;
  direction: string | null;
  confidence: string | number | null;
  created_at: Date | string;
  metrics: unknown;
  model_meta: unknown;
  market_id: string;
  market_title: string | null;
  event_title: string | null;
  category: string | null;
  close_time: Date | string | null;
  expiration_time: Date | string | null;
  best_bid: string | number | null;
  best_ask: string | number | null;
  last_price: string | number | null;
  resolved_outcome: string | null;
  resolved_outcome_pct: string | number | null;
  accepting_orders: boolean | null;
};

const SIDE_KEYS: HolderResearchSideKey[] = ["YES", "NO"];
const DECISION_DELTA_EPSILON = 1e-9;

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toInt(value: unknown): number {
  const parsed = toNumber(value);
  if (parsed == null) return 0;
  return Math.max(0, Math.trunc(parsed));
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return null;
  return parsed.toISOString();
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function safeText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeSide(value: unknown): HolderResearchSideKey | null {
  const side = safeText(value)?.toUpperCase();
  return side === "YES" || side === "NO" ? side : null;
}

function parseJsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    try {
      const parsed = JSON.parse(value) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function sideDirection(
  side: HolderResearchSideKey | null,
): "up" | "down" | "mixed" {
  if (side === "YES") return "up";
  if (side === "NO") return "down";
  return "mixed";
}

function formatUsd(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 1_000_000) return `$${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
  return `$${value.toFixed(0)}`;
}

function scoreLog(value: number, anchor: number): number {
  if (value <= 0 || anchor <= 0) return 0;
  return clamp01(Math.log10(1 + value / anchor) / 2);
}

function calculateYesProbability(row: {
  best_bid: string | number | null;
  best_ask: string | number | null;
  last_price: string | number | null;
}): number | null {
  const bid = toNumber(row.best_bid);
  const ask = toNumber(row.best_ask);
  if (bid != null && ask != null && bid >= 0 && ask >= 0) {
    return clamp01((bid + ask) / 2);
  }
  const last = toNumber(row.last_price);
  return last != null ? clamp01(last) : null;
}

function isExtremeOdds(
  yesProbability: number | null,
  policy: Pick<HolderResearchPolicy, "maxExtremeOdds">,
): boolean {
  if (yesProbability == null) return false;
  const max = Math.max(0.5, Math.min(1, policy.maxExtremeOdds));
  return yesProbability >= max || yesProbability <= 1 - max;
}

export function isSharpHolder(
  holder: Pick<
    HolderResearchHolder,
    | "positionUsd"
    | "resolvedWinRateEdge30d"
    | "resolvedEdgeZScore30d"
    | "resolvedEdgeSampleCount30d"
    | "resolvedStakeUsd30d"
    | "trades30d"
    | "mmSuspected"
  >,
  policy: Pick<
    HolderResearchPolicy,
    | "minHolderPositionUsd"
    | "minResolvedWinRateEdge30d"
    | "minResolvedEdgeZScore30d"
    | "minResolvedEdgeSampleCount30d"
    | "minResolvedStakeUsd30d"
    | "minTrades30d"
  >,
): boolean {
  return (
    !holder.mmSuspected &&
    holder.positionUsd >= policy.minHolderPositionUsd &&
    (holder.resolvedWinRateEdge30d ?? -Infinity) >=
      policy.minResolvedWinRateEdge30d &&
    (holder.resolvedEdgeZScore30d ?? -Infinity) >=
      policy.minResolvedEdgeZScore30d &&
    (holder.resolvedEdgeSampleCount30d ?? -Infinity) >=
      policy.minResolvedEdgeSampleCount30d &&
    (holder.resolvedStakeUsd30d ?? 0) >= policy.minResolvedStakeUsd30d &&
    (holder.trades30d ?? -Infinity) >= policy.minTrades30d
  );
}

function sideHasStrongSharpEvidence(
  side: HolderResearchSide,
  policy: HolderResearchPolicy,
): boolean {
  return (
    side.sharpHolders > 0 &&
    side.usd >= policy.minSidePositionUsd &&
    (side.bestEdge ?? -Infinity) >= policy.strongResolvedWinRateEdge30d &&
    (side.bestZScore ?? -Infinity) >= policy.strongResolvedEdgeZScore30d &&
    (side.bestSampleCount ?? -Infinity) >=
      policy.strongResolvedEdgeSampleCount30d &&
    (side.bestResolvedStakeUsd ?? 0) >= policy.strongResolvedStakeUsd30d
  );
}

function buildBaseEvidence(
  market: HolderResearchMarketInput,
): HolderResearchEvidence[] {
  const yes = market.sides.YES;
  const no = market.sides.NO;
  const total = yes.usd + no.usd;
  const sideCopies = buildHolderResearchSideCopies(market);
  const yesLabel = holderResearchPromptOutcome(sideCopies.YES).outcomeLabel;
  const noLabel = holderResearchPromptOutcome(sideCopies.NO).outcomeLabel;
  return [
    {
      id: `market:${market.marketId}`,
      kind: "market",
      title: market.marketTitle,
      summary: `${formatUsd(total)} tracked across ${yesLabel} ${formatUsd(yes.usd)} / ${noLabel} ${formatUsd(no.usd)}.`,
      relevance: 1,
    },
    {
      id: `side:${market.marketId}:YES`,
      kind: "side",
      title: `${yesLabel} side`,
      summary: `${formatUsd(yes.usd)}, ${yes.wallets} wallets, ${yes.sharpHolders} sharp holders.`,
      relevance: 0.8,
    },
    {
      id: `side:${market.marketId}:NO`,
      kind: "side",
      title: `${noLabel} side`,
      summary: `${formatUsd(no.usd)}, ${no.wallets} wallets, ${no.sharpHolders} sharp holders.`,
      relevance: 0.8,
    },
  ];
}

function holderEvidence(
  holder: HolderResearchHolder,
  market: HolderResearchMarketInput,
): HolderResearchEvidence {
  const label = holderPromptDisplayName(holder) ?? holder.address;
  const outcomeLabel = holderResearchPromptOutcome(
    buildHolderResearchMarketSideCopy(market, holder.side),
  ).outcomeLabel;
  const facts: string[] = [`${formatUsd(holder.positionUsd)} open`];
  const resolvedEdge = holder.resolvedWinRateEdge30d;
  const resolvedEdgeSamples = holder.resolvedEdgeSampleCount30d;
  const hasEdgeFact = resolvedEdge != null && resolvedEdgeSamples != null;
  if (hasEdgeFact) {
    facts.push(
      `beat market prices by ${formatPointDelta(resolvedEdge)} across ${resolvedEdgeSamples} resolved bets`,
    );
  }
  if (!hasEdgeFact && holder.winRate30d != null && holder.trades30d != null) {
    facts.push(
      `final outcomes favored this wallet in ${formatWholePercent(holder.winRate30d)} of ${holder.trades30d} samples`,
    );
  }
  if (facts.length === 1 && holder.pnl30dUsd != null) {
    facts.push(`${formatUsd(holder.pnl30dUsd)} 30d PnL`);
  }
  return {
    id: buildHolderEvidenceId(holder),
    kind: "holder",
    title: `${label} ${outcomeLabel}`,
    summary: `${facts.join(", ")}.`,
    relevance: 0.9,
  };
}

function buildHolderEvidenceId(
  holder: Pick<HolderResearchHolder, "walletId" | "side">,
): string {
  return `holder:${holder.walletId}:${holder.side}`;
}

// Inspect the exact evidence the decision cites, not the newest row for
// another wallet, the other side or the wall clock of the refresh job.
export function holderEvidenceFreshness(
  candidate: HolderResearchCandidate,
  evidenceIds: readonly string[],
  lookbackHours: number,
  nowMs = Date.now(),
) {
  const cited = new Set(evidenceIds);
  const observations = candidate.market.holders
    .filter(
      (holder) =>
        (!candidate.side || holder.side === candidate.side) &&
        cited.has(buildHolderEvidenceId(holder)),
    )
    .map((holder) => {
      const observedAt =
        holder.livePositionConfirmedAt ?? holder.positionSnapshotAt;
      const ageMs = nowMs - Date.parse(observedAt ?? "");
      const state = !Number.isFinite(ageMs)
        ? "unknown"
        : ageMs < 0
          ? "future"
          : ageMs > lookbackHours * 3_600_000
            ? "expired"
            : "within_policy";
      return {
        evidenceId: buildHolderEvidenceId(holder),
        observedAt,
        sharesAt: holder.positionSnapshotAt,
        ageMinutes: Number.isFinite(ageMs) ? Math.floor(ageMs / 60000) : null,
        state,
      };
    });
  return {
    checkedAt: new Date(nowMs).toISOString(),
    lookbackHours,
    observations,
    staleOnly:
      observations.length > 0 &&
      observations.every(
        (row) => row.state === "expired" || row.state === "future",
      ),
  };
}

function bestHolderForSide(
  market: HolderResearchMarketInput,
  side: HolderResearchSideKey,
  policy?: HolderResearchPolicy,
): HolderResearchHolder | null {
  const sideHolders = market.holders.filter((holder) => holder.side === side);
  const nonMmHolders = sideHolders.filter((holder) => !holder.mmSuspected);
  const sharpHolders = policy
    ? nonMmHolders.filter((holder) => isSharpHolder(holder, policy))
    : [];
  const ranked =
    sharpHolders.length > 0
      ? sharpHolders
      : nonMmHolders.length > 0
        ? nonMmHolders
        : sideHolders;
  return (
    ranked.sort((a, b) => {
      const edgeDelta =
        (b.resolvedWinRateEdge30d ?? -Infinity) -
        (a.resolvedWinRateEdge30d ?? -Infinity);
      if (edgeDelta !== 0) return edgeDelta;
      const zDelta =
        (b.resolvedEdgeZScore30d ?? -Infinity) -
        (a.resolvedEdgeZScore30d ?? -Infinity);
      if (zDelta !== 0) return zDelta;
      const sampleDelta =
        (b.resolvedEdgeSampleCount30d ?? -Infinity) -
        (a.resolvedEdgeSampleCount30d ?? -Infinity);
      if (sampleDelta !== 0) return sampleDelta;
      return b.positionUsd - a.positionUsd;
    })[0] ?? null
  );
}

export function buildHolderResearchInputDigest(
  candidate: Omit<HolderResearchCandidate, "inputDigest">,
): string {
  const movement = candidate.market.marketMovementContext;
  const digestInput = {
    bucket: candidate.bucket,
    side: candidate.side,
    marketId: candidate.market.marketId,
    eventId: candidate.market.eventId,
    yesProbability: candidate.market.yesProbability,
    marketMovementContext: {
      yesProbabilityNow: movement.yesProbabilityNow,
      priceMovementVersion: HOLDER_RESEARCH_PRICE_MOVEMENT_VERSION,
      yesDeltaProbability24h: movement.yesDeltaProbability24h,
      priceReferenceAt: movement.priceMovement?.referenceAt ?? null,
      volume24h: movement.volume24h,
      volumeChange24h: movement.volumeChange24h,
      volumeChangePct24h: movement.volumeChangePct24h,
      liquidity: movement.liquidity,
      liquidityChange24h: movement.liquidityChange24h,
      liquidityChangePct24h: movement.liquidityChangePct24h,
      openInterestChange24h: movement.openInterestChange24h,
      openInterestChangePct24h: movement.openInterestChangePct24h,
      updatedAt: movement.updatedAt,
    },
    sides: candidate.market.sides,
    recentActivityUsd: candidate.market.recentActivityUsd,
    crossMarketWalletCount: candidate.market.crossMarketWalletCount,
    holders: candidate.market.holders.map((holder) => ({
      walletId: holder.walletId,
      side: holder.side,
      positionUsd: holder.positionUsd,
      positionShares: holder.positionShares,
      openPnlUsd: holder.openPnlUsd,
      realizedPnlUsd: holder.realizedPnlUsd,
      totalPnlUsd: holder.totalPnlUsd,
      avgEntryPrice: holder.avgEntryPrice,
      currentPrice: holder.currentPrice,
      entryToCurrentDelta: holder.entryToCurrentDelta,
      approxReliable: holder.approxReliable,
      approxPnlSource: holder.approxPnlSource,
      positionSnapshotAt: holder.positionSnapshotAt,
      pnl30dUsd: holder.pnl30dUsd,
      edge: holder.resolvedWinRateEdge30d,
      z: holder.resolvedEdgeZScore30d,
      samples: holder.resolvedEdgeSampleCount30d,
      stake: holder.resolvedStakeUsd30d,
      trades: holder.trades30d,
      walletKind: holder.walletKind,
      ownerAddress: holder.ownerAddress,
      walletUsdLikeBalance: holder.walletUsdLikeBalance,
      ownerUsdLikeBalance: holder.ownerUsdLikeBalance,
      mmSuspected: holder.mmSuspected,
    })),
  };
  return createHash("sha256").update(JSON.stringify(digestInput)).digest("hex");
}

function roundDecisionNumber(
  value: number | null,
  digits: number,
): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function roundDecisionUsd(value: number | null): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return Math.round(value);
}

function parseHolderEvidenceId(
  id: string,
): { walletId: string; side: HolderResearchSideKey } | null {
  const match = /^holder:(.+):(YES|NO)$/.exec(id);
  if (!match?.[1] || !match[2]) return null;
  return {
    walletId: match[1],
    side: match[2] as HolderResearchSideKey,
  };
}

function parsePreviousNoteWalletTargets(
  value: unknown,
): HolderResearchPreviousNote["walletTargets"] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const record = entry as Record<string, unknown>;
      const walletId =
        typeof record.walletId === "string" ? record.walletId.trim() : "";
      if (!walletId) return null;
      const side = normalizeSide(record.side);
      return { side, walletId };
    })
    .filter(
      (
        entry,
      ): entry is {
        side: HolderResearchSideKey | null;
        walletId: string;
      } => entry != null,
    );
}

export function clipPromptText(
  value: string | null | undefined,
  maxChars: number,
): string | null {
  const normalized = value?.replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  if (normalized.length <= maxChars) return normalized;
  const clipped = normalized.slice(0, Math.max(0, maxChars - 1));
  const boundary = Math.max(
    clipped.lastIndexOf(". "),
    clipped.lastIndexOf("; "),
    clipped.lastIndexOf(", "),
  );
  if (boundary >= Math.floor(maxChars * 0.55)) {
    return `${clipped.slice(0, boundary + 1).trimEnd()}...`;
  }
  const space = clipped.lastIndexOf(" ");
  return `${clipped.slice(0, space > 0 ? space : maxChars - 1).trimEnd()}...`;
}

function selectedEvidenceHolders(
  candidate: HolderResearchCandidate,
): HolderResearchHolder[] {
  const evidenceKeys = new Set(
    candidate.evidence
      .map((evidence) => parseHolderEvidenceId(evidence.id))
      .filter(
        (entry): entry is { walletId: string; side: HolderResearchSideKey } =>
          entry != null,
      )
      .map((entry) => `${entry.walletId}:${entry.side}`),
  );
  const holders = candidate.market.holders.filter((holder) =>
    evidenceKeys.has(`${holder.walletId}:${holder.side}`),
  );
  if (holders.length > 0) return holders;
  if (candidate.side) {
    const holder = bestHolderForSide(candidate.market, candidate.side);
    return holder ? [holder] : [];
  }
  return [...candidate.market.holders]
    .sort((a, b) => b.positionUsd - a.positionUsd)
    .slice(0, 2);
}

function compactPromptTaxonomyMetrics(metrics: WalletMarketTypeMetric) {
  return {
    type: metrics.marketType,
    trades: metrics.tradesCount,
    volUsd: metrics.volumeUsd,
    pnlUsd: metrics.pnlUsd,
    roi: metrics.roi,
    win: metrics.winRate,
    edge30d: metrics.resolvedWinRateEdge,
    edgeBets: metrics.resolvedEdgeSampleCount,
    stakeUsd: metrics.resolvedStakeUsd,
    lastTradeAt: metrics.lastTradeAt,
    approx: metrics.approximate,
  };
}

function compactPromptMarketTypeMetrics(
  metrics: WalletMarketTypeMetric | null | undefined,
) {
  if (!metrics) return null;
  return compactPromptTaxonomyMetrics(metrics);
}

function compactPromptMarketSegmentMetrics(
  metrics: WalletMarketSegmentMetric | null | undefined,
) {
  if (!metrics) return null;
  return {
    segment: metrics.marketSegment,
    ...compactPromptTaxonomyMetrics(metrics),
  };
}

function compactPromptRelatedPosition(position: HolderResearchRelatedPosition) {
  return {
    mktId: position.marketId,
    title: position.marketTitle,
    evt: position.eventTitle,
    side: position.side,
    posUsd: position.positionUsd,
    pYes: position.yesProbability,
    at: position.snapshotAt,
  };
}

function holderResearchPromptActivityContext(holder: HolderResearchHolder) {
  return {
    averageObservedActivityEventsPerDay30d:
      holder.trades30d != null && holder.trades30d >= 0
        ? Math.round((holder.trades30d / 30) * 100) / 100
        : null,
    firstObservedExactSideActivityAt: holder.firstObservedActivityAt ?? null,
    latestSupportingActivityAt: holder.latestSupportingActivityAt ?? null,
    livePositionConfirmedAt: holder.livePositionConfirmedAt ?? null,
    scope:
      "30-day observed activity includes trades and snapshot deltas, not exact filled orders. First observation is not entry; a live-position check is not activity. Continuous holding duration and trading style are unknown.",
  };
}

function compactPromptHolder(
  holder: HolderResearchHolder,
  mode: "holder" | "entry",
) {
  const base: Record<string, unknown> = {
    walletId: holder.walletId,
    addr: holder.address,
    name: holderPromptDisplayName(holder),
    kind: holder.walletKind,
    side: holder.side,
    posUsd: holder.positionUsd,
    openPnl: holder.openPnlUsd,
    pnl30d: holder.pnl30dUsd,
    entry: holder.avgEntryPrice,
    cur: holder.currentPrice,
    dEntry: holder.entryToCurrentDelta,
    trades30d: holder.trades30d,
    win30d: holder.winRate30d,
    edge30d: holder.resolvedWinRateEdge30d,
    edgeZ30d: holder.resolvedEdgeZScore30d,
    edgeBets: holder.resolvedEdgeSampleCount30d,
    stake30d: holder.resolvedStakeUsd30d,
    vol30d: holder.volume30dUsd,
    mm: holder.mmSuspected,
    positionSnapshotAt: holder.positionSnapshotAt,
    observedActivity: intelHoldingObservation({
      displayName: holderPromptDisplayName(holder),
      positionUsd: holder.positionUsd,
      positionShares: holder.positionShares,
      observedAt: holder.positionSnapshotAt,
    }),
    firstObservedActivityAt: holder.firstObservedActivityAt ?? null,
    latestSupportingActivityAt: holder.latestSupportingActivityAt ?? null,
    activityContext: holderResearchPromptActivityContext(holder),
    observedCash: {
      walletUsdLike: holder.walletUsdLikeBalance,
      ownerUsdLike: holder.ownerUsdLikeBalance,
      scope:
        "Partial observed USD-like liquidity, not total wealth or portfolio value; amounts may overlap and are not additive.",
    },
    relatedPositions: holder.relatedOpenPositions
      .slice(0, 2)
      .map(compactPromptRelatedPosition),
    sameType: compactPromptMarketTypeMetrics(holder.marketTypeMetrics30d),
    sameSegment: compactPromptMarketSegmentMetrics(
      holder.marketSegmentMetrics30d,
    ),
  };
  if (mode === "entry") {
    base.realizedPnl = holder.realizedPnlUsd;
    base.totalPnl = holder.totalPnlUsd;
    base.pnlReliable = holder.approxReliable;
    base.pnlSrc = holder.approxPnlSource;
    base.at = holder.positionSnapshotAt;
  }
  return base;
}

function buildHolderEntryContext(candidate: HolderResearchCandidate) {
  return selectedEvidenceHolders(candidate)
    .slice(0, 3)
    .map((holder) => compactPromptHolder(holder, "entry"));
}

function previousNoteTargetHolders(
  candidate: HolderResearchCandidate,
): HolderResearchHolder[] {
  const targets = candidate.market.previousNote?.walletTargets ?? [];
  if (targets.length === 0) return [];
  const holders: HolderResearchHolder[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const holder = candidate.market.holders.find(
      (entry) =>
        entry.walletId === target.walletId &&
        (target.side == null || entry.side === target.side),
    );
    if (!holder) continue;
    const key = `${holder.walletId}:${holder.side}`;
    if (seen.has(key)) continue;
    seen.add(key);
    holders.push(holder);
  }
  return holders;
}

function selectHolderResearchTargetHolders(
  candidate: HolderResearchCandidate,
  evidenceIds: string[],
): HolderResearchHolder[] {
  const referencedHolderIds = new Set(
    evidenceIds.filter((evidenceId) => evidenceId.startsWith("holder:")),
  );
  const referencedHolders = candidate.market.holders.filter(
    (holder) =>
      referencedHolderIds.has(buildHolderEvidenceId(holder)) &&
      (candidate.side == null || holder.side === candidate.side),
  );
  if (referencedHolders.length > 0) return referencedHolders;
  if (candidate.bucket === "followup_existing") {
    return previousNoteTargetHolders(candidate).slice(0, 1);
  }
  return candidate.side ? selectedEvidenceHolders(candidate).slice(0, 1) : [];
}

function formatWholePercent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function formatPointDelta(value: number): string {
  const points = Math.round(Math.abs(value) * 100);
  return `${points} point${points === 1 ? "" : "s"}`;
}

function plural(
  value: number,
  singular: string,
  pluralLabel = `${singular}s`,
): string {
  return `${value} ${value === 1 ? singular : pluralLabel}`;
}

function stripLeadingTelegramMention(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("@") ? trimmed.slice(1).trim() || trimmed : trimmed;
}

function holderPromptDisplayName(holder: HolderResearchHolder): string | null {
  return stripLeadingTelegramMention(
    intelPublicActorName(holder.identityDisplayName ?? holder.label),
  );
}

function buildHolderCredentialBullets(holder: HolderResearchHolder): string[] {
  const bullets: string[] = [];
  if (holder.pnl30dUsd != null && holder.pnl30dUsd >= 1_000) {
    bullets.push(
      `Approximate 30-day PnL: ${formatUsd(holder.pnl30dUsd)} (may include open positions)`,
    );
  }
  let hasEdgeCredential = false;
  if (
    holder.resolvedWinRateEdge30d != null &&
    holder.resolvedWinRateEdge30d >= 0.05 &&
    (holder.resolvedEdgeSampleCount30d ?? 0) >= 5
  ) {
    hasEdgeCredential = true;
    bullets.push(
      `Beat market prices by ${formatPointDelta(holder.resolvedWinRateEdge30d)} across ${holder.resolvedEdgeSampleCount30d} resolved bets`,
    );
  }
  if (
    !hasEdgeCredential &&
    holder.winRate30d != null &&
    holder.winRate30d >= 0.55 &&
    (holder.trades30d ?? 0) >= 5
  ) {
    bullets.push(
      `Final outcomes favored this wallet in ${formatWholePercent(holder.winRate30d)} of recent samples`,
    );
  }
  if (
    bullets.length > 0 &&
    holder.volume30dUsd != null &&
    holder.volume30dUsd >= 25_000
  ) {
    bullets.push(
      `Traded ${formatUsd(holder.volume30dUsd)} over the last 30 days`,
    );
  }
  return bullets.slice(0, 3);
}

function buildClusterCredentialBullets(input: {
  candidate: HolderResearchCandidate;
  policy: Pick<
    HolderResearchPolicy,
    | "minHolderPositionUsd"
    | "minResolvedEdgeSampleCount30d"
    | "minResolvedEdgeZScore30d"
    | "minResolvedStakeUsd30d"
    | "minResolvedWinRateEdge30d"
    | "minTrades30d"
    | "minSidePositionUsd"
  >;
  side: HolderResearchSideKey;
}): {
  availableSharpHolders: number;
  bullets: string[];
  openPnlUsd: number | null;
  pnl30dUsd: number | null;
} {
  const sideData = input.candidate.market.sides[input.side];
  const availableSharpHolders = input.candidate.market.holders.filter(
    (holder) =>
      holder.side === input.side && isSharpHolder(holder, input.policy),
  );
  const hasCompletePnl =
    availableSharpHolders.length >= sideData.sharpHolders &&
    availableSharpHolders.length > 0 &&
    availableSharpHolders.every((holder) => holder.pnl30dUsd != null);
  const pnl30dUsd = hasCompletePnl
    ? availableSharpHolders.reduce(
        (sum, holder) => sum + (holder.pnl30dUsd ?? 0),
        0,
      )
    : null;
  const hasCompleteOpenPnl =
    availableSharpHolders.length >= sideData.sharpHolders &&
    availableSharpHolders.length > 0 &&
    availableSharpHolders.every((holder) => holder.openPnlUsd != null);
  const openPnlUsd = hasCompleteOpenPnl
    ? availableSharpHolders.reduce(
        (sum, holder) => sum + (holder.openPnlUsd ?? 0),
        0,
      )
    : null;
  const bullets: string[] = [];
  if (pnl30dUsd != null && pnl30dUsd >= 1_000) {
    bullets.push(
      `Combined approximate 30-day PnL: ${formatUsd(pnl30dUsd)} (may include open positions)`,
    );
  }
  bullets.push(
    `${plural(sideData.sharpHolders, "strong wallet")} on the same side`,
  );
  bullets.push(`${formatUsd(sideData.sharpUsd)} tracked by strong wallets`);
  return {
    availableSharpHolders: availableSharpHolders.length,
    bullets: bullets.slice(0, 3),
    openPnlUsd,
    pnl30dUsd,
  };
}

export function buildHolderResearchActorSummary(input: {
  candidate: HolderResearchCandidate;
  evidenceIds: string[];
  policy: Pick<
    HolderResearchPolicy,
    | "minHolderPositionUsd"
    | "minResolvedEdgeSampleCount30d"
    | "minResolvedEdgeZScore30d"
    | "minResolvedStakeUsd30d"
    | "minResolvedWinRateEdge30d"
    | "minTrades30d"
    | "minSidePositionUsd"
  >;
}): HolderResearchActorSummary {
  const targetHolders = selectHolderResearchTargetHolders(
    input.candidate,
    input.evidenceIds,
  );
  const primaryHolder = targetHolders[0] ?? null;
  const side = input.candidate.side ?? primaryHolder?.side ?? null;
  if (!side) {
    return {
      mode: "none",
      side: null,
      credentialBullets: [],
      primaryHolder: null,
      cluster: null,
    };
  }

  const sideData = input.candidate.market.sides[side];
  if (
    sideData.sharpHolders >= 2 &&
    sideData.sharpUsd >= input.policy.minSidePositionUsd
  ) {
    const cluster = buildClusterCredentialBullets({
      candidate: input.candidate,
      policy: input.policy,
      side,
    });
    return {
      mode: "sharp_cluster",
      side,
      credentialBullets: cluster.bullets,
      primaryHolder: primaryHolder
        ? {
            walletId: primaryHolder.walletId,
            label:
              holderPromptDisplayName(primaryHolder) ?? primaryHolder.label,
            side: primaryHolder.side,
            positionUsd: primaryHolder.positionUsd,
            openPnlUsd: primaryHolder.openPnlUsd,
            pnl30dUsd: primaryHolder.pnl30dUsd,
          }
        : null,
      cluster: {
        sharpHolders: sideData.sharpHolders,
        sharpUsd: sideData.sharpUsd,
        openPnlUsd: cluster.openPnlUsd,
        pnl30dUsd: cluster.pnl30dUsd,
        availableSharpHolders: cluster.availableSharpHolders,
      },
    };
  }

  if (!primaryHolder) {
    return {
      mode: "none",
      side,
      credentialBullets: [],
      primaryHolder: null,
      cluster: null,
    };
  }

  const credentialBullets = buildHolderCredentialBullets(primaryHolder);
  return {
    mode: credentialBullets.length > 0 ? "single_holder" : "none",
    side,
    credentialBullets,
    primaryHolder: {
      walletId: primaryHolder.walletId,
      label: holderPromptDisplayName(primaryHolder) ?? primaryHolder.label,
      side: primaryHolder.side,
      positionUsd: primaryHolder.positionUsd,
      openPnlUsd: primaryHolder.openPnlUsd,
      pnl30dUsd: primaryHolder.pnl30dUsd,
    },
    cluster: null,
  };
}

function computeHoursToClose(market: HolderResearchMarketInput): number | null {
  return computeMarketHoursToClose({
    closeTime: market.closeTime,
    expirationTime: market.expirationTime,
  });
}

export function classifyHolderResearchMarketType(
  market: HolderResearchMarketInput,
): HolderResearchMarketType {
  return classifyMarketType({
    category: market.category,
    seriesKey: market.seriesKey,
    seriesTitle: market.seriesTitle,
    eventTitle: market.eventTitle,
    marketTitle: market.marketTitle,
    closeTime: market.closeTime,
    expirationTime: market.expirationTime,
  });
}

function classifyHolderResearchMarketSegment(
  market: HolderResearchMarketInput,
): HolderResearchMarketSegment {
  return classifyMarketSegment({
    category: market.category,
    seriesKey: market.seriesKey,
    seriesTitle: market.seriesTitle,
    eventTitle: market.eventTitle,
    marketTitle: market.marketTitle,
    closeTime: market.closeTime,
    expirationTime: market.expirationTime,
  });
}

function selectedSignalPriceChange(
  candidate: HolderResearchCandidate,
): number | null {
  const movement = candidate.market.marketMovementContext;
  const rawChange =
    movement.yesChangeSincePreviousDecision ?? movement.yesDeltaProbability24h;
  if (rawChange == null || candidate.side == null) return null;
  return candidate.side === "YES" ? rawChange : -rawChange;
}

function classifyPriceContext(
  candidate: HolderResearchCandidate,
  policy: Pick<HolderResearchPolicy, "priceAgainstSignalBlockPp">,
): HolderResearchPriceContext {
  const signalChange = selectedSignalPriceChange(candidate);
  if (signalChange == null) return "unknown";
  const threshold = Math.max(0.01, policy.priceAgainstSignalBlockPp);
  if (signalChange <= -threshold) return "against_signal";
  if (signalChange >= threshold * 2) return "already_priced";
  if (signalChange >= threshold) return "with_signal";
  return "flat";
}

function holderHasStrongCredential(input: {
  holder: HolderResearchHolder;
  policy: Pick<
    HolderResearchPolicy,
    | "singleGameSportsMinEdge"
    | "singleGameSportsMinHolderUsd"
    | "singleGameSportsMinSamples"
    | "singleGameSportsRequirePositivePnl"
    | "minResolvedStakeUsd30d"
    | "minTrades30d"
  >;
}): boolean {
  const pnlOk =
    !input.policy.singleGameSportsRequirePositivePnl ||
    (input.holder.pnl30dUsd ?? 0) > 0;
  if (!pnlOk) return false;
  if (input.holder.positionUsd < input.policy.singleGameSportsMinHolderUsd) {
    return false;
  }
  const edgeStrong =
    (input.holder.resolvedWinRateEdge30d ?? -Infinity) >=
      input.policy.singleGameSportsMinEdge &&
    (input.holder.resolvedEdgeSampleCount30d ?? 0) >=
      input.policy.singleGameSportsMinSamples &&
    (input.holder.resolvedStakeUsd30d ?? 0) >=
      input.policy.minResolvedStakeUsd30d &&
    (input.holder.trades30d ?? 0) >= input.policy.minTrades30d;
  return edgeStrong;
}

function oppositeSideKey(side: HolderResearchSideKey): HolderResearchSideKey {
  return side === "YES" ? "NO" : "YES";
}

function hasSameSideCluster(
  side: HolderResearchSide,
  policy: Pick<HolderResearchPolicy, "minSidePositionUsd">,
): boolean {
  return side.sharpHolders >= 2 && side.sharpUsd >= policy.minSidePositionUsd;
}

function isCryptoHolderResearchMarket(input: {
  marketType: HolderResearchMarketType;
  marketSegment: HolderResearchMarketSegment;
  category: string | null;
}): boolean {
  return (
    input.marketSegment.startsWith("crypto_") ||
    (input.category?.trim().toLowerCase() === "crypto" &&
      !input.marketSegment.startsWith("macro_"))
  );
}

function classifyHolderResearchFlowProfile(input: {
  candidate: HolderResearchCandidate;
  actor: HolderResearchActorSummary;
  policy: Pick<
    HolderResearchPolicy,
    | "minMeaningfulSidePctDelta"
    | "minMeaningfulSideUsdDelta"
    | "minSidePositionUsd"
    | "minSideWallets"
  >;
}): HolderResearchFlowProfile {
  const side = input.candidate.side;
  if (!side) return "unknown";
  const target = input.candidate.market.sides[side];
  const opposite = input.candidate.market.sides[oppositeSideKey(side)];
  const totalUsd = target.usd + opposite.usd;
  if (totalUsd <= 0) return "unknown";

  const targetCluster = hasSameSideCluster(target, input.policy);
  const oppositeCluster = hasSameSideCluster(opposite, input.policy);
  const sharpOpposed =
    oppositeCluster &&
    (!targetCluster ||
      opposite.sharpUsd - target.sharpUsd >=
        diffThreshold(target.sharpUsd, input.policy));
  if (sharpOpposed) return "sharp_opposed";

  const rawOpposed =
    opposite.usd - target.usd >= diffThreshold(target.usd, input.policy) &&
    opposite.wallets >= input.policy.minSideWallets;
  if (rawOpposed && targetCluster) return "credential_weighted_minority";
  if (rawOpposed) return "raw_opposed";

  const bothSidesMaterial =
    target.usd >= input.policy.minSidePositionUsd &&
    opposite.usd >= input.policy.minSidePositionUsd;
  const targetShare = target.usd / totalUsd;
  const rawClose =
    bothSidesMaterial &&
    Math.abs(target.usd - opposite.usd) <=
      diffThreshold(Math.max(target.usd, opposite.usd), input.policy);
  const sharpClose =
    target.sharpUsd > 0 &&
    opposite.sharpUsd > 0 &&
    Math.abs(target.sharpUsd - opposite.sharpUsd) <=
      diffThreshold(Math.max(target.sharpUsd, opposite.sharpUsd), input.policy);
  if (
    rawClose ||
    sharpClose ||
    (bothSidesMaterial && targetShare >= 0.4 && targetShare <= 0.6)
  ) {
    return "mixed";
  }

  if (
    input.actor.mode === "single_holder" &&
    !targetCluster &&
    oppositeCluster
  ) {
    return "sharp_opposed";
  }

  return "aligned";
}

function classifyHolderResearchRepeatProfile(input: {
  candidate: HolderResearchCandidate;
  actor: HolderResearchActorSummary;
}): HolderResearchRepeatProfile {
  const previous = input.candidate.market.previousNote;
  const side = input.candidate.side;
  if (!previous || !side || previous.walletTargets.length === 0) {
    return "none";
  }

  const selectedWalletIds = new Set(
    selectedEvidenceHolders(input.candidate)
      .filter((holder) => holder.side === side)
      .map((holder) => holder.walletId),
  );
  const hasSameWalletSide = previous.walletTargets.some(
    (target) =>
      selectedWalletIds.has(target.walletId) &&
      (target.side == null || target.side === side),
  );
  if (hasSameWalletSide) return "same_wallet_side";

  const hasSameMarketSide = previous.walletTargets.some(
    (target) => target.side === side,
  );
  if (!hasSameMarketSide) return "none";

  if (
    input.actor.mode === "sharp_cluster" &&
    input.actor.cluster &&
    input.actor.cluster.sharpHolders >= 2
  ) {
    return "independent_persistence";
  }

  return "same_market_side";
}

function holderResearchRiskTags(input: {
  candidate: HolderResearchCandidate;
  actor: HolderResearchActorSummary;
  marketType: HolderResearchMarketType;
  marketSegment: HolderResearchMarketSegment;
  hoursToClose: number | null;
  credentialStrength: HolderResearchCredentialStrength;
  priceContext: HolderResearchPriceContext;
  publicContextRisk: HolderResearchPublicContextRisk;
  flowProfile: HolderResearchFlowProfile;
  repeatProfile: HolderResearchRepeatProfile;
  estimatedActionPrice: number | null;
  policy: Pick<HolderResearchPolicy, "minSidePositionUsd">;
}): string[] {
  const tags: string[] = [];
  const actorMode = input.actor.mode;
  const targetSide = input.candidate.side
    ? input.candidate.market.sides[input.candidate.side]
    : null;
  const hasCluster = targetSide
    ? hasSameSideCluster(targetSide, input.policy)
    : false;
  const crypto = isCryptoHolderResearchMarket({
    marketType: input.marketType,
    marketSegment: input.marketSegment,
    category: input.candidate.market.category,
  });

  if (input.flowProfile === "mixed") tags.push("mixed_flow");
  if (input.flowProfile === "raw_opposed") tags.push("raw_opposed_flow");
  if (input.flowProfile === "sharp_opposed") tags.push("sharp_opposed_flow");
  if (input.flowProfile === "credential_weighted_minority") {
    tags.push("credential_weighted_minority");
  }
  if (input.repeatProfile === "same_wallet_side") {
    tags.push("same_wallet_side_repeat", "risky_repeat");
  }
  if (input.repeatProfile === "same_market_side") {
    tags.push("same_market_side_repeat");
  }
  if (input.repeatProfile === "independent_persistence") {
    tags.push("independent_persistence");
  }
  if (
    crypto &&
    actorMode === "single_holder" &&
    !hasCluster &&
    input.flowProfile !== "aligned"
  ) {
    tags.push("unsupported_crypto_single");
  }
  if (
    input.candidate.bucket === "sharp_minority" &&
    actorMode === "single_holder" &&
    input.credentialStrength === "contradicted"
  ) {
    tags.push("negative_single_minority");
  }
  if (
    input.marketType === "single_game_sports" &&
    actorMode === "single_holder" &&
    input.hoursToClose != null &&
    input.hoursToClose > 6 &&
    input.hoursToClose <= 24
  ) {
    tags.push("sports_single_6_24h");
  }
  if (
    input.priceContext === "already_priced" ||
    input.publicContextRisk === "fully_explains_move"
  ) {
    tags.push("public_priced");
  }
  if (
    input.estimatedActionPrice != null &&
    input.estimatedActionPrice >= 0.8 &&
    tags.includes("public_priced")
  ) {
    tags.push("public_priced_high_entry");
  }
  if (input.actor.primaryHolder) {
    const holder = input.candidate.market.holders.find(
      (entry) =>
        entry.walletId === input.actor.primaryHolder?.walletId &&
        entry.side === input.actor.primaryHolder.side,
    );
    if (
      holder &&
      (holder.avgEntryPrice == null ||
        holder.currentPrice == null ||
        holder.approxReliable === false)
    ) {
      tags.push("uncertain_holder_entry");
    }
  }

  return [...new Set(tags)];
}

export function buildHolderResearchQualityAssessment(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  publicContextRisk: HolderResearchPublicContextRisk = "unknown",
  selectedEvidenceIds?: string[],
): HolderResearchQualityAssessment {
  const actor = buildHolderResearchActorSummary({
    candidate,
    evidenceIds:
      selectedEvidenceIds ?? candidate.evidence.map((evidence) => evidence.id),
    policy,
  });
  const marketType = classifyHolderResearchMarketType(candidate.market);
  const marketSegment = classifyHolderResearchMarketSegment(candidate.market);
  const hoursToClose = computeHoursToClose(candidate.market);
  const reasons: string[] = [];
  let credentialStrength: HolderResearchCredentialStrength = "weak";
  let actorStrength: HolderResearchActorStrength = "weak_single";

  if (actor.mode === "sharp_cluster" && actor.cluster) {
    actorStrength = "cluster";
    credentialStrength =
      actor.cluster.sharpHolders >= 2 &&
      actor.cluster.sharpUsd >= policy.minSidePositionUsd
        ? "strong"
        : "medium";
    reasons.push("sharp_cluster");
  } else if (actor.mode === "single_holder" && actor.primaryHolder) {
    const holder = candidate.market.holders.find(
      (entry) =>
        entry.walletId === actor.primaryHolder?.walletId &&
        entry.side === actor.primaryHolder.side,
    );
    if (holder?.pnl30dUsd != null && holder.pnl30dUsd < 0) {
      credentialStrength = "contradicted";
      reasons.push("negative_30d_pnl");
    } else if (
      holder &&
      holderHasStrongCredential({
        holder,
        policy,
      })
    ) {
      credentialStrength = "strong";
      actorStrength = "exceptional_single";
      reasons.push("exceptional_single_holder");
    } else if (actor.credentialBullets.length > 0) {
      credentialStrength = "medium";
      actorStrength = "solid_single";
      reasons.push("single_holder_credentials");
    }
  }

  const priceContext = classifyPriceContext(candidate, policy);
  if (marketType === "single_game_sports") reasons.push("single_game_sports");
  if (priceContext === "against_signal") reasons.push("price_against_signal");
  if (priceContext === "already_priced") reasons.push("already_priced");
  if (publicContextRisk === "fully_explains_move") {
    reasons.push("public_news_fully_explains_move");
  }
  const flowProfile = classifyHolderResearchFlowProfile({
    actor,
    candidate,
    policy,
  });
  const repeatProfile = classifyHolderResearchRepeatProfile({
    actor,
    candidate,
  });
  const estimatedActionPrice = estimatedHolderResearchActionPrice(candidate);
  const riskTags = holderResearchRiskTags({
    actor,
    candidate,
    credentialStrength,
    estimatedActionPrice,
    flowProfile,
    hoursToClose,
    marketSegment,
    marketType,
    policy,
    priceContext,
    publicContextRisk,
    repeatProfile,
  });
  if (flowProfile !== "aligned" && flowProfile !== "unknown") {
    reasons.push(flowProfile);
  }
  if (repeatProfile !== "none") reasons.push(repeatProfile);
  reasons.push(...riskTags);

  return {
    marketType,
    marketSegment,
    hoursToClose,
    publicationHorizon: resolveHolderResearchPublishHorizon({
      policy,
      marketSegment,
    }),
    actorStrength,
    credentialStrength,
    priceContext,
    publicContextRisk,
    flowProfile,
    repeatProfile,
    riskTags,
    reasons: [...new Set(reasons)],
  };
}

function estimatedHolderResearchActionPrice(
  candidate: HolderResearchCandidate,
): number | null {
  if (candidate.side == null) return null;
  const liveBuyPrice =
    candidate.market.livePriceCheck?.sideBuyPrices[candidate.side] ?? null;
  if (liveBuyPrice != null) return liveBuyPrice;
  if (candidate.market.yesProbability == null) return null;
  return candidate.side === "YES"
    ? candidate.market.yesProbability
    : 1 - candidate.market.yesProbability;
}

export function classifyHolderResearchHunchStrength(input: {
  candidate: HolderResearchCandidate;
  output: HolderResearchAgentOutputV1;
  policy: HolderResearchPolicy;
}): { version: 1; grade: "strong" | "good"; reasons: string[] } {
  const quality = buildHolderResearchQualityAssessment(
    input.candidate,
    input.policy,
    normalizePublicContextRisk(input.output.public_context_risk),
    input.output.evidence_ids,
  );
  const strong =
    quality.credentialStrength === "strong" &&
    (quality.actorStrength === "cluster" ||
      quality.actorStrength === "exceptional_single") &&
    quality.flowProfile === "aligned" &&
    quality.publicContextRisk !== "conflicts_holder";
  return {
    version: 1,
    grade: strong ? "strong" : "good",
    reasons: strong ? ["strong_credentials", "aligned_positioning"] : [],
  };
}

// The standard side floor still governs discovery. After Jev, require the
// actual mover, a substantial share delta and live corroboration. A 30-day
// mean resolved stake is a size reference, not the price of this trade.
export function relativeHolderEntry(
  c: HolderResearchCandidate,
  p: HolderResearchPolicy,
  ids?: string[],
  now = new Date(),
) {
  if (!c.jevPreTriage) return null;
  return relativeMover(c, p, now, { ids });
}

// For screening only: a DB snapshot can warrant a Jev vote, never a public
// signal. The final gate requires nomination AND a fresh live observation.
export function relativeHolderLead(
  c: HolderResearchCandidate,
  p: HolderResearchPolicy,
  now = new Date(),
) {
  if (c.researchOnly !== "fresh_small_side") return null;
  const move = relativeMover(c, p, now);
  if (
    !move ||
    buildHolderResearchCandidateActionability(
      c,
      p,
    ).likelyFinalGateBlockers.some((b) => b !== "research_only_side_exposure")
  )
    return null;
  return move;
}

function relativeMover(
  c: HolderResearchCandidate,
  p: HolderResearchPolicy,
  now: Date,
  live?: { ids?: string[] },
) {
  const side = c.side;
  if (
    c.researchOnly !== "fresh_small_side" ||
    !side ||
    c.bucket !== "sharp_side" ||
    !c.market.livePriceCheck?.fresh ||
    !holderResearchCurrentAsk(c, now) ||
    c.market.livePriceCheck.blockersBySide[side].length ||
    c.publicationHistory?.status !== "ok" ||
    c.comparisonPositionsUnavailable ||
    c.lostDirectionalSupport ||
    !c.discovery?.freshSupport
  )
    return null;
  const positions = holderResearchPublicPositions(c, p);
  for (const h of c.market.holders) {
    const evidenceId = buildHolderEvidenceId(h);
    const move = h.discoveryActivity;
    const samples = h.resolvedEdgeSampleCount30d ?? 0;
    const stake = h.resolvedStakeUsd30d ?? 0;
    if (
      h.side !== side ||
      !isSharpHolder(h, p) ||
      (live && !isConfirmedSharpSideHolder(h, side, p, +now)) ||
      !c.evidence.some((e) => e.id === evidenceId) ||
      (live?.ids && !live.ids.includes(evidenceId)) ||
      samples < Math.max(1, p.strongResolvedEdgeSampleCount30d) ||
      !(stake > 0) ||
      stake < p.strongResolvedStakeUsd30d ||
      move?.action !== "BUY" ||
      !newDiscoveryMove(move, move.lastSeen, +now) ||
      !isRecentHolderResearchTimestamp(
        move.at,
        p.activityLookbackHours,
        +now,
      ) ||
      !(move.deltaShares && move.deltaShares > 0) ||
      !(
        move.usd &&
        move.usd >=
          Math.max(
            p.minMeaningfulHolderUsdDelta,
            c.market.sides[side].usd * p.minMeaningfulHolderPctDelta,
            h.positionUsd * p.minMeaningfulHolderPctDelta,
          )
      )
    )
      continue;
    const leg = positions.find(
      (x) => x.walletId === h.walletId && x.side === side,
    );
    const opposite = positions.find(
      (x) => x.walletId === h.walletId && x.side !== side,
    );
    if (
      !leg?.positionShares ||
      !(leg.positionShares >= move.deltaShares) ||
      !isRecentHolderResearchTimestamp(
        leg.observedAt,
        p.candidateLookbackHours,
        +now,
      ) ||
      !(Date.parse(leg.observedAt ?? "") >= Date.parse(move.at ?? "")) ||
      (live &&
        (!h.positionSnapshotAt ||
          h.livePositionConfirmedAt !== h.positionSnapshotAt ||
          Date.parse(h.positionSnapshotAt) !==
            Date.parse(leg.observedAt ?? "") ||
          leg.positionShares !== h.positionShares ||
          Date.parse(h.positionSnapshotAt) < Date.parse(move.at ?? ""))) ||
      (opposite &&
        (opposite.positionShares !== 0 ||
          !(
            Date.parse(opposite.observedAt ?? "") <=
            Date.parse(leg.observedAt ?? "")
          )))
    )
      continue;
    const mean = stake / samples;
    if (h.positionUsd >= 2 * mean)
      return {
        evidenceId,
        meanResolvedStakeUsd30d: roundDecisionUsd(mean),
        multiple: roundDecisionNumber(h.positionUsd / mean, 2),
        observedIncreaseShares: move.deltaShares,
        // A historical exit is not a contemporaneous observation.
        oppositeObserved:
          Date.parse(opposite?.observedAt ?? "") ===
          Date.parse(leg.observedAt ?? ""),
      };
  }
  return null;
}

function researchOnlyReason(candidate: HolderResearchCandidate) {
  if (candidate.researchOnly === "crypto_lead")
    return "research_only_crypto_lead";
  return candidate.researchOnly === "sports_lead"
    ? "research_only_sports_lead"
    : "research_only_side_exposure";
}

export function evaluateHolderResearchPublishRiskGates(input: {
  candidate: HolderResearchCandidate;
  policy: HolderResearchPolicy;
  evidenceIds?: string[];
  now?: Date;
}): HolderResearchActionabilityBlocker[] {
  const blockers: HolderResearchActionabilityBlocker[] = [];
  const price = estimatedHolderResearchActionPrice(input.candidate);
  if (
    input.candidate.researchOnly &&
    !relativeHolderEntry(input.candidate, input.policy, input.evidenceIds)
  )
    blockers.push(researchOnlyReason(input.candidate));
  const quality = buildHolderResearchQualityAssessment(
    input.candidate,
    input.policy,
  );

  if (
    input.policy.singleGameSportsClusterOnly &&
    quality.marketType === "single_game_sports" &&
    quality.actorStrength !== "cluster" &&
    !hasHolderResearchSportsSpecialist(
      input.candidate,
      input.policy,
      input.evidenceIds,
    ) &&
    !(input.evidenceIds === undefined
      ? sportsPositionLead(input.candidate, input.policy)
      : sportsPositionProof(
          input.candidate,
          input.policy,
          input.evidenceIds,
          input.now,
        ))
  ) {
    blockers.push("single_game_sports_cluster_required");
  }

  if (input.candidate.side != null && price == null) {
    pushUnique(blockers, "live_price_missing_side");
  } else if (price != null && price < input.policy.minPublishEntryPrice) {
    pushUnique(blockers, "entry_price_below_publish_floor");
  }
  if (quality.hoursToClose == null) {
    pushUnique(blockers, "publish_horizon_unknown");
  } else if (quality.hoursToClose > quality.publicationHorizon.maxHours) {
    pushUnique(blockers, "publish_horizon_too_long");
  }
  if (
    quality.marketSegment === "sports_outright" &&
    input.policy.sportsOutrightPublishMode === "context_only"
  ) {
    pushUnique(blockers, "sports_outright_context_only");
  }
  return blockers;
}

/** Reuse the existing exceptional-single credential limits. The exception
 * also requires sufficient positive edge in this exact sport segment. */
export function hasHolderResearchSportsSpecialist(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  evidenceIds?: string[],
): boolean {
  return sportsSpecialistProof(candidate, policy, evidenceIds) !== null;
}

// A large recent move can substitute for specialist-level statistical
// confidence, never for a positive record in the actual game segment.
function qualifyingSportsRecord(
  h: HolderResearchHolder,
  c: HolderResearchCandidate,
  p: HolderResearchPolicy,
) {
  const m = h.marketSegmentMetrics30d;
  return m &&
    m.walletId === h.walletId &&
    m.period === "30d" &&
    m.marketType === "single_game_sports" &&
    m.marketSegment !== "sports_other_game" &&
    m.marketSegment === classifyHolderResearchMarketSegment(c.market) &&
    m.resolvedEdgeSampleCount >= p.minResolvedEdgeSampleCount30d &&
    (m.resolvedWinRateEdge ?? -Infinity) >= p.minResolvedWinRateEdge30d &&
    (!p.singleGameSportsRequirePositivePnl || (m.pnlUsd ?? 0) > 0)
    ? m
    : null;
}

// A refreshed size or quote cannot create a missing league record. A
// cluster is independent of the single-holder exception and stays eligible.
export function sportsRecordBlocker(
  c: HolderResearchCandidate,
  p: HolderResearchPolicy,
) {
  if (
    !p.singleGameSportsClusterOnly ||
    !c.side ||
    c.bucket !== "sharp_side" ||
    classifyHolderResearchMarketType(c.market) !== "single_game_sports" ||
    c.market.sides[c.side].sharpHolders !== 1
  )
    return null;
  const sources = c.market.holders.filter(
    (h) => h.side === c.side && isSharpHolder(h, p),
  );
  const source = sources[0];
  if (!source || sources.length !== 1 || qualifyingSportsRecord(source, c, p))
    return null;
  const segment = classifyHolderResearchMarketSegment(c.market);
  if (segment === "sports_other_game") return "sports_segment_unknown";
  const m = source.marketSegmentMetrics30d;
  if (
    !m ||
    m.walletId !== source.walletId ||
    m.period !== "30d" ||
    m.marketType !== "single_game_sports" ||
    m.marketSegment !== segment
  )
    return "sports_record_missing";
  if (m.resolvedEdgeSampleCount < p.minResolvedEdgeSampleCount30d)
    return "sports_sample_insufficient";
  if ((m.resolvedWinRateEdge ?? -Infinity) < p.minResolvedWinRateEdge30d)
    return "sports_edge_insufficient";
  return "sports_pnl_insufficient";
}

export function missingSportsRecord(
  c: HolderResearchCandidate,
  p: HolderResearchPolicy,
) {
  return sportsRecordBlocker(c, p) !== null;
}

export function sportsSpecialistProof(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  evidenceIds?: string[],
): SportsSpecialistProof | null {
  if (
    !candidate.side ||
    classifyHolderResearchMarketType(candidate.market) !==
      "single_game_sports" ||
    classifyHolderResearchMarketSegment(candidate.market) ===
      "sports_other_game"
  )
    return null;
  const actor = buildHolderResearchActorSummary({
    candidate,
    evidenceIds: evidenceIds ?? candidate.evidence.map((entry) => entry.id),
    policy,
  });
  if (actor.mode !== "single_holder" || !actor.primaryHolder) return null;
  const holder = candidate.market.holders.find(
    (entry) =>
      entry.side === candidate.side &&
      entry.walletId === actor.primaryHolder?.walletId,
  );
  if (
    !holder ||
    (evidenceIds != null &&
      !evidenceIds.includes(buildHolderEvidenceId(holder))) ||
    !isSharpHolder(holder, policy) ||
    !holderHasStrongCredential({ holder, policy })
  )
    return null;
  const metric = qualifyingSportsRecord(holder, candidate, policy);
  return metric != null &&
    (metric.resolvedEdgeZScore ?? -Infinity) >= policy.minResolvedEdgeZScore30d
    ? {
        version: 1,
        qualification: specialistQualification(policy),
        marketId: candidate.market.marketId,
        segment: metric.marketSegment,
        side: candidate.side,
        walletId: holder.walletId,
      }
    : null;
}

// This only proposes an investigation. Publication needs fresh quantities,
// a live ask and an explicit citation of this exact holder below.
function sportsPositionLead(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  now = Date.now(),
) {
  const { side, market } = candidate;
  if (
    !policy.singleGameSportsClusterOnly ||
    !side ||
    candidate.bucket !== "sharp_side" ||
    candidate.researchOnly ||
    market.venue !== "polymarket" ||
    (computeHoursToClose(market) ?? 0) <= 0 ||
    market.sides[side].sharpHolders !== 1 ||
    !(market.sides[side].usd >= policy.minSidePositionUsd) ||
    market.sides[oppositeSideKey(side)].sharpHolders !== 0 ||
    candidate.comparisonPositionsUnavailable ||
    candidate.lostDirectionalSupport ||
    classifyHolderResearchMarketType(market) !== "single_game_sports"
  )
    return null;
  const h = market.holders.find(
    (h) => h.side === side && isSharpHolder(h, policy),
  );
  const move = h?.discoveryActivity;
  if (
    !h ||
    !(h.pnl30dUsd && h.pnl30dUsd > 0) ||
    !(h.resolvedStakeUsd30d && h.resolvedStakeUsd30d > 0) ||
    !(h.resolvedEdgeSampleCount30d && h.resolvedEdgeSampleCount30d > 0) ||
    h.positionUsd * h.resolvedEdgeSampleCount30d < h.resolvedStakeUsd30d ||
    move?.action !== "BUY" ||
    !move.at ||
    !(move.deltaShares && move.deltaShares > 0) ||
    !isRecentHolderResearchTimestamp(
      move.at,
      policy.activityLookbackHours,
      now,
    ) ||
    !newDiscoveryMove(move, null, now) ||
    !candidate.evidence.some((e) => e.id === buildHolderEvidenceId(h))
  )
    return null;
  return { holder: h, activityAt: move.at, deltaShares: move.deltaShares };
}

export function sportsPositionProof(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  evidenceIds: string[],
  now = new Date(),
): SportsPositionProof | null {
  const lead = sportsPositionLead(candidate, policy, +now);
  const side = candidate.side;
  if (
    !lead ||
    !side ||
    !candidate.market.livePriceCheck?.fresh ||
    !holderResearchCurrentAsk(candidate, now) ||
    candidate.market.livePriceCheck.sideBuyPrices[side] == null ||
    candidate.market.livePriceCheck.blockersBySide[side].length
  )
    return null;
  const { holder: h, activityAt, deltaShares } = lead;
  const actor = buildHolderResearchActorSummary({
    candidate,
    evidenceIds,
    policy,
  });
  if (
    actor.mode !== "single_holder" ||
    actor.primaryHolder?.walletId !== h.walletId ||
    !qualifyingSportsRecord(h, candidate, policy) ||
    !evidenceIds.includes(buildHolderEvidenceId(h)) ||
    !isConfirmedSharpSideHolder(h, side, policy, +now) ||
    h.confirmedSportsBuyAt !== activityAt ||
    !h.positionSnapshotAt ||
    h.positionSnapshotAt !== h.livePositionConfirmedAt ||
    !(h.positionShares && h.positionShares >= deltaShares) ||
    Date.parse(h.positionSnapshotAt) < Date.parse(activityAt)
  )
    return null;
  const positions = holderResearchPublicPositions(candidate, policy).filter(
    (p) => p.walletId === h.walletId,
  );
  const mainLeg = positions.find((p) => p.side === side);
  const hedge = positions.find((p) => p.side !== side);
  if (
    mainLeg?.positionShares !== h.positionShares ||
    mainLeg?.observedAt !== h.positionSnapshotAt ||
    (hedge && hedge.positionShares !== 0)
  )
    return null;
  return {
    version: 1,
    kind: "relative_position",
    qualification: sportsPositionQualification(policy),
    walletId: h.walletId,
    marketId: candidate.market.marketId,
    segment: classifyHolderResearchMarketSegment(candidate.market),
    side,
    activityAt,
    observedAt: h.positionSnapshotAt,
  };
}

/** A Jev lead can acquire its exact segment record after the first shortlist.
 * The tag is not evidence. Only re-enter the ordinary path for an independently
 * qualified specialist or a verified relative position after the live pass,
 * never for a below-floor lead. */
export function recheckSportsSpecialist(
  c: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  now = new Date(),
) {
  const { side, market } = c;
  if (
    c.researchOnly !== "sports_lead" ||
    !c.jevPreTriage ||
    !side ||
    c.bucket !== "sharp_side" ||
    !policy.singleGameSportsClusterOnly ||
    market.smallExposureDiscoveryOnly ||
    !(market.sides[side].usd >= policy.minSidePositionUsd) ||
    c.lostDirectionalSupport ||
    c.comparisonPositionsUnavailable ||
    c.publicationHistory?.status !== "ok" ||
    !market.livePriceCheck?.fresh ||
    !holderResearchCurrentAsk(c, now) ||
    market.livePriceCheck.blockersBySide[side].length
  )
    return c;
  const ordinary = { ...c, researchOnly: undefined };
  const ids = c.evidence.map((e) => e.id);
  const proof =
    sportsSpecialistProof(ordinary, policy, ids) ??
    sportsPositionProof(ordinary, policy, ids, now);
  const source =
    proof &&
    market.holders.find(
      (h) => h.walletId === proof.walletId && h.side === side,
    );
  if (
    !source ||
    !isConfirmedSharpSideHolder(source, side, policy, +now) ||
    !(source.positionShares && source.positionShares > 0) ||
    source.positionSnapshotAt !== source.livePositionConfirmedAt
  )
    return c;
  const positions = holderResearchPublicPositions(c, policy).filter(
    (row) => row.walletId === source.walletId,
  );
  if (
    !positions.some(
      (row) =>
        row.side === side &&
        row.positionShares === source.positionShares &&
        row.observedAt === source.positionSnapshotAt,
    ) ||
    positions.some((row) => row.side !== side && row.positionShares !== 0)
  )
    return c;
  return buildHolderResearchCandidateActionability(ordinary, policy)
    .isPrimaryResearchCandidate
    ? ordinary
    : c;
}

/** A shortlist is provisional. No paid search can fix a lost sports proof. */
export function sportsReviewBlockedAfterRefresh(
  c: HolderResearchCandidate,
  policy: HolderResearchPolicy,
) {
  return (
    policy.singleGameSportsClusterOnly &&
    c.bucket === "sharp_side" &&
    classifyHolderResearchMarketType(c.market) === "single_game_sports" &&
    evaluateHolderResearchPublishRiskGates({
      candidate: c,
      policy,
      evidenceIds: c.evidence.map((e) => e.id),
    }).includes("single_game_sports_cluster_required")
  );
}

export async function enrichHolderResearchSportsSpecialists(
  client: Queryable,
  candidates: HolderResearchCandidate[],
  policy: HolderResearchPolicy,
) {
  if (
    !policy.singleGameSportsClusterOnly ||
    !policy.preTriageActionabilityEnabled
  )
    return candidates;
  const nowMs = Date.now();
  const shortlist = candidates
    .filter((candidate) => {
      if (
        candidate.score < policy.minScore ||
        quotaForBucket(candidate.bucket, policy) <= 0 ||
        (candidate.cooldownUntil != null &&
          Date.parse(candidate.cooldownUntil) > nowMs)
      )
        return false;
      const action = buildHolderResearchCandidateActionability(
        candidate,
        policy,
      );
      return (
        action.likelyFinalGateBlockers.length === 1 &&
        action.likelyFinalGateBlockers[0] ===
          "single_game_sports_cluster_required" &&
        action.hoursToClose != null &&
        action.hoursToClose > 0 &&
        classifyHolderResearchMarketSegment(candidate.market) !==
          "sports_other_game" &&
        candidate.market.holders.some(
          (holder) =>
            holder.side === candidate.side &&
            isSharpHolder(holder, policy) &&
            holderHasStrongCredential({ holder, policy }),
        )
      );
    })
    .sort(compareHolderResearchCandidates(policy))
    .slice(0, policy.maxCandidatesPerRun);
  const enriched = new Map(
    (await enrichHolderResearchMarketTypeMetrics(client, shortlist)).map(
      (candidate) => [candidate.key, candidate],
    ),
  );
  return candidates.map(
    (candidate) => enriched.get(candidate.key) ?? candidate,
  );
}

function livePriceBlockerToActionabilityBlocker(
  blocker: MarketPriceBlocker,
): HolderResearchActionabilityBlocker {
  switch (blocker) {
    case "buy_price_too_high":
      return "live_price_too_high";
    case "invalid_spread":
      return "live_price_invalid_spread";
    case "live_price_stale":
      return "live_price_stale";
    case "missing_side_price":
      return "live_price_missing_side";
    case "no_book":
      return "live_price_no_book";
    case "terminal_price":
      return "live_price_terminal";
  }
  return "live_price_no_book";
}

function selectionExpiryBoostForHours(
  hoursToClose: number | null,
  policy: Pick<
    HolderResearchPolicy,
    | "selectionExpiryBoostEnabled"
    | "selectionExpiryBoostMax"
    | "selectionExpiryFarHours"
    | "selectionExpiryNearHours"
    | "selectionExpirySoonHours"
  >,
): number {
  if (!policy.selectionExpiryBoostEnabled || hoursToClose == null) return 0;
  if (hoursToClose <= 0) return 0;
  const boostMax = Math.max(0, policy.selectionExpiryBoostMax);
  if (boostMax <= 0) return 0;
  if (hoursToClose <= policy.selectionExpirySoonHours) return boostMax;
  if (hoursToClose <= policy.selectionExpiryNearHours) return boostMax * 0.6;
  if (hoursToClose <= policy.selectionExpiryFarHours) return boostMax * 0.25;
  return 0;
}

function pushUnique<T extends string>(items: T[], item: T): void {
  if (!items.includes(item)) items.push(item);
}

export function buildHolderResearchCandidateActionability(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
): HolderResearchCandidateActionability {
  const quality = buildHolderResearchQualityAssessment(candidate, policy);
  const estimatedActionPrice = estimatedHolderResearchActionPrice(candidate);
  const blockers: HolderResearchActionabilityBlocker[] = [];
  const strengths: string[] = [];
  const supportOnly = policy.supportOnlyBuckets.includes(candidate.bucket);
  const hasClearSide =
    candidate.side != null &&
    (candidate.direction === "up" || candidate.direction === "down");

  if (supportOnly) pushUnique(blockers, "support_only_bucket");
  if (!hasClearSide) pushUnique(blockers, "no_clear_side");
  if (
    !supportOnly &&
    !PUBLISHABLE_HOLDER_RESEARCH_BUCKETS.has(candidate.bucket)
  ) {
    pushUnique(blockers, "non_actionable_bucket");
  }
  if (
    estimatedActionPrice != null &&
    estimatedActionPrice >= policy.livePriceMaxBuyPrice
  ) {
    pushUnique(blockers, "action_price_too_high");
  }
  if (candidate.side != null && candidate.market.livePriceCheck) {
    for (const blocker of candidate.market.livePriceCheck.blockersBySide[
      candidate.side
    ]) {
      pushUnique(blockers, livePriceBlockerToActionabilityBlocker(blocker));
    }
  }
  if (quality.credentialStrength === "contradicted") {
    pushUnique(blockers, "credential_contradicted");
  }
  if (quality.riskTags.includes("unsupported_crypto_single")) {
    pushUnique(blockers, "unsupported_crypto_single");
  }
  if (quality.riskTags.includes("negative_single_minority")) {
    pushUnique(blockers, "negative_single_minority");
  }
  for (const blocker of evaluateHolderResearchPublishRiskGates({
    candidate,
    policy,
  })) {
    pushUnique(blockers, blocker);
  }
  if (
    policy.singleGameSportsStrictMode &&
    quality.marketType === "single_game_sports" &&
    quality.actorStrength !== "cluster" &&
    quality.actorStrength !== "exceptional_single" &&
    !sportsPositionLead(candidate, policy)
  ) {
    pushUnique(blockers, "single_game_sports_weak_single");
  }

  if (quality.actorStrength === "cluster") strengths.push("sharp_cluster");
  if (quality.actorStrength === "exceptional_single") {
    strengths.push("exceptional_single");
  }
  if (quality.credentialStrength === "strong") strengths.push("strong_history");
  if (candidate.bucket === "sharp_side") strengths.push("sharp_side");
  if (quality.priceContext === "with_signal")
    strengths.push("price_confirming");
  if (quality.marketType !== "single_game_sports") {
    strengths.push("non_single_game_sports");
  }

  const actionabilityEnabled = Boolean(policy.preTriageActionabilityEnabled);
  const isPrimaryResearchCandidate =
    (!candidate.researchOnly || !!relativeHolderEntry(candidate, policy)) &&
    !blockers.includes("single_game_sports_cluster_required") &&
    (!actionabilityEnabled || blockers.length === 0);
  const expiryBoost = isPrimaryResearchCandidate
    ? selectionExpiryBoostForHours(quality.hoursToClose, policy)
    : 0;
  if (expiryBoost > 0) strengths.push("nearer_resolution");

  return {
    isPrimaryResearchCandidate,
    supportOnly,
    estimatedActionPrice,
    hoursToClose: quality.hoursToClose,
    likelyFinalGateBlockers:
      actionabilityEnabled || candidate.researchOnly
        ? blockers
        : blockers.filter(
            (blocker) =>
              blocker === "single_game_sports_cluster_required" ||
              blocker === "research_only_side_exposure",
          ),
    selectionStrengths: [...new Set(strengths)],
    expiryBoost,
  };
}

function isRecentHolderResearchTimestamp(
  value: string | null | undefined,
  hours: number,
  nowMs: number,
): boolean {
  const atMs = value ? Date.parse(value) : Number.NaN;
  return (
    Number.isFinite(atMs) && atMs <= nowMs && nowMs - atMs <= hours * 3_600_000
  );
}

function isConfirmedSharpSideHolder(
  holder: HolderResearchHolder,
  side: HolderResearchSideKey,
  policy: HolderResearchPolicy,
  nowMs: number,
): boolean {
  return (
    holder.side === side &&
    holder.positionUsd > 0 &&
    isSharpHolder(holder, policy) &&
    isRecentHolderResearchTimestamp(
      holder.livePositionConfirmedAt,
      Math.min(policy.candidateLookbackHours, policy.activityLookbackHours),
      nowMs,
    )
  );
}

function hasConfirmedSupportingActivity(
  holder: HolderResearchHolder,
  policy: HolderResearchPolicy,
  nowMs: number,
): boolean {
  const activityAt = holder.latestSupportingActivityAt;
  return (
    isRecentHolderResearchTimestamp(
      activityAt,
      policy.activityLookbackHours,
      nowMs,
    ) &&
    Date.parse(holder.livePositionConfirmedAt ?? "") >=
      Date.parse(activityAt ?? "")
  );
}

/** Check after the live pass, before a search. Only the existing horizon
 * exception can still be established by external evidence at this point. */
export function holderPaidResearchBlocked(
  c: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  now = new Date(),
) {
  const blockers = buildHolderResearchCandidateActionability(
    c,
    policy,
  ).likelyFinalGateBlockers;
  if (!blockers.length) return false;
  const side = c.side;
  return !(
    c.jevPreTriage &&
    side &&
    blockers.length === 1 &&
    blockers[0] === "publish_horizon_too_long" &&
    c.market.livePriceCheck?.fresh &&
    c.market.holders.some((h) =>
      isConfirmedSharpSideHolder(h, side, policy, +now),
    )
  );
}

/** Jev only nominates a review; this is the shared V1/V2 publication exception. */
export function assessHolderResearchHorizonException(input: {
  candidate: HolderResearchCandidate;
  policy: HolderResearchPolicy;
  externalResearch?: HolderResearchExternalResearchV2 | null;
  finalEvidence?: HolderResearchAgentOutputV1["horizonEvidence"] | null;
  now?: Date;
}): "holder_activity" | "dated_source" | null {
  const { candidate, policy } = input;
  const side = candidate.side;
  if (!candidate.jevPreTriage || !side) return null;
  const blockers = buildHolderResearchCandidateActionability(
    candidate,
    policy,
  ).likelyFinalGateBlockers;
  if (blockers.length !== 1 || blockers[0] !== "publish_horizon_too_long") {
    return null;
  }
  const livePrice = candidate.market.livePriceCheck;
  const nowMs = (input.now ?? new Date()).getTime();
  const priceCheckedAtMs = livePrice ? Date.parse(livePrice.checkedAt) : NaN;
  const confirmedHolders = candidate.market.holders.filter((holder) =>
    isConfirmedSharpSideHolder(holder, side, policy, nowMs),
  );
  if (
    !livePrice?.fresh ||
    !Number.isFinite(priceCheckedAtMs) ||
    priceCheckedAtMs > nowMs ||
    nowMs - priceCheckedAtMs > HOLDER_RESEARCH_SIGNAL_PRICE_MAX_AGE_MS ||
    livePrice.sideBuyPrices[side] == null ||
    livePrice.blockersBySide[side].length > 0 ||
    confirmedHolders.length === 0
  ) {
    return null;
  }
  if (
    confirmedHolders.some((holder) =>
      hasConfirmedSupportingActivity(holder, policy, nowMs),
    )
  ) {
    return "holder_activity";
  }
  const research = input.externalResearch;
  const fact = research?.freshFact;
  const confirmed = input.finalEvidence;
  if (
    research?.status === "ok" &&
    research.verdict === "supports_holder_side" &&
    fact?.matchesExactContract === true &&
    fact.supportsSelectedSide === true &&
    fact.trackerUpdateOnly === false &&
    isRecentHolderResearchTimestamp(
      fact.eventAt,
      policy.externalSearchWindowHours,
      nowMs,
    ) &&
    research.citations.some(
      (citation) =>
        citation.url === fact.sourceUrl &&
        isRecentHolderResearchTimestamp(
          citation.publishedAt,
          policy.externalSearchWindowHours,
          nowMs,
        ),
    ) &&
    confirmed?.sourceUrl === fact.sourceUrl &&
    confirmed.matchesExactContract === true &&
    confirmed.supportsSelectedSide === true &&
    confirmed.factSupported === true
  ) {
    return "dated_source";
  }
  return null;
}

function ageHoursFromIso(value: string | null, now: Date): number | null {
  if (!value) return null;
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, (now.getTime() - timestamp) / 3_600_000);
}

function latestIso(values: Array<string | null>): string | null {
  const valid = values
    .filter((value): value is string => value != null)
    .map((value) => ({ value, timestamp: new Date(value).getTime() }))
    .filter((entry) => Number.isFinite(entry.timestamp))
    .sort((left, right) => right.timestamp - left.timestamp);
  return valid[0]?.value ?? null;
}

function buildHolderResearchSideDecisionFacts(
  candidate: HolderResearchCandidate,
  side: HolderResearchSideKey,
  policy: HolderResearchPolicy,
): HolderResearchSideDecisionFacts {
  const sideData = candidate.market.sides[side];
  const weighted = candidate.market.holders.filter(
    (holder) =>
      holder.side === side &&
      holder.positionUsd > 0 &&
      holder.resolvedWinRateEdge30d != null &&
      isSharpHolder(holder, policy),
  );
  const weight = weighted.reduce((sum, holder) => sum + holder.positionUsd, 0);
  const exposureWeightedEdge30d =
    weight > 0
      ? weighted.reduce(
          (sum, holder) =>
            sum + holder.positionUsd * (holder.resolvedWinRateEdge30d ?? 0),
          0,
        ) / weight
      : null;
  return {
    trackedUsd: sideData.usd,
    walletCount: sideData.wallets,
    sharpUsd: sideData.sharpUsd,
    sharpHolderCount: sideData.sharpHolders,
    sharpShareOfTracked:
      sideData.usd > 0 ? sideData.sharpUsd / sideData.usd : null,
    bestEdge30d: sideData.bestEdge,
    bestZ30d: sideData.bestZScore,
    resolvedSamples30d: sideData.bestSampleCount,
    resolvedStakeUsd30d: sideData.bestResolvedStakeUsd,
    trades30d: sideData.bestTrades30d,
    exposureWeightedEdge30d,
  };
}

function isJevHorizonReview(
  candidate: HolderResearchCandidate,
  quality: HolderResearchQualityAssessment | null,
) {
  return (
    candidate.jevPreTriage != null &&
    quality?.hoursToClose != null &&
    quality.hoursToClose > quality.publicationHorizon.maxHours
  );
}

export function buildHolderResearchDecisionFeaturesV2(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  now: Date = new Date(),
): HolderResearchDecisionFeaturesV2 {
  const quality = buildHolderResearchQualityAssessment(candidate, policy);
  const actionability = buildHolderResearchCandidateActionability(
    candidate,
    policy,
  );
  const actor = buildHolderResearchActorSummary({
    candidate,
    evidenceIds: candidate.evidence.map((evidence) => evidence.id),
    policy,
  });
  const side = candidate.side;
  const opposite = side ? oppositeSideKey(side) : null;
  const sideCopies = buildHolderResearchSideCopies(candidate.market);
  const entryPrice = estimatedHolderResearchActionPrice(candidate);
  const oppositeEntryPrice = opposite
    ? (candidate.market.livePriceCheck?.sideBuyPrices[opposite] ??
      (candidate.market.yesProbability == null
        ? null
        : opposite === "YES"
          ? candidate.market.yesProbability
          : 1 - candidate.market.yesProbability))
    : null;
  const relevantHolders = side
    ? candidate.market.holders.filter((holder) => holder.side === side)
    : [];
  const positionSnapshotAt = latestIso(
    relevantHolders.map((holder) => holder.positionSnapshotAt),
  );
  const rawPriceChange =
    candidate.market.marketMovementContext.yesDeltaProbability24h;
  return {
    version: 2,
    identity: {
      thesisKey: candidate.thesisKey,
      sourceMarketId: candidate.market.marketId,
      eventId: candidate.market.eventId,
      venue: candidate.market.venue,
      side,
    },
    market: {
      title: candidate.market.marketTitle,
      eventTitle: candidate.market.eventTitle,
      marketType: quality.marketType,
      marketSegment: quality.marketSegment,
      sideLabel: side
        ? holderResearchPromptOutcome(sideCopies[side]).outcomeLabel
        : null,
      entryPrice,
      oppositeEntryPrice,
      priceCheckedAt: candidate.market.livePriceCheck?.checkedAt ?? null,
      hoursToClose: quality.hoursToClose,
      publicationHorizon: quality.publicationHorizon,
    },
    selectedSide: side
      ? buildHolderResearchSideDecisionFacts(candidate, side, policy)
      : null,
    oppositeSide: opposite
      ? buildHolderResearchSideDecisionFacts(candidate, opposite, policy)
      : null,
    actor: {
      mode: actor.mode,
      strength: quality.actorStrength,
      credentialStrength: quality.credentialStrength,
      credentialLines: actor.credentialBullets
        .filter((line) => !line.startsWith("Final outcomes favored"))
        .slice(0, 3),
    },
    timing: {
      priceMovementVersion: HOLDER_RESEARCH_PRICE_MOVEMENT_VERSION,
      priceChangeUnit: "probability",
      priceReferenceAt:
        candidate.market.marketMovementContext.priceMovement?.referenceAt ??
        null,
      // This is the earliest exact-pair activity observed in the bounded
      // hourly window, not proof of the holder's lifetime first trade.
      firstActivityAt: candidate.market.firstObservedActivityAt ?? null,
      lastActivityAt: candidate.market.recentActivityAt,
      latestExactSideHolderActivityAt:
        candidate.market.latestSharpSideActivityAt ?? null,
      positionSnapshotAt,
      firstActivityAgeHours: ageHoursFromIso(
        candidate.market.firstObservedActivityAt ?? null,
        now,
      ),
      lastActivityAgeHours: ageHoursFromIso(
        candidate.market.recentActivityAt,
        now,
      ),
      priceChange24hForSide:
        rawPriceChange == null || side == null
          ? null
          : side === "YES"
            ? rawPriceChange
            : -rawPriceChange,
    },
    context: {
      flowProfile: quality.flowProfile,
      priceContext: quality.priceContext,
      repeatProfile: quality.repeatProfile,
      recentActivityUsd: candidate.market.recentActivityUsd,
      meaningfulDeltaReasons: candidate.meaningfulDeltaReasons,
    },
    gates: {
      publishEligible: actionability.isPrimaryResearchCandidate,
      jevHorizonReviewSelected: isJevHorizonReview(candidate, quality),
      supportOnly: actionability.supportOnly,
      blockers: actionability.likelyFinalGateBlockers,
      strengths: actionability.selectionStrengths,
    },
  };
}

export function scoreHolderResearchCandidateShadowV2(
  features: HolderResearchDecisionFeaturesV2,
  policy: HolderResearchPolicy,
): number {
  const side = features.selectedSide;
  if (!side || !features.identity.side) return 0;
  const normalize = (value: number | null, minimum: number, strong: number) =>
    value == null
      ? 0
      : clamp01((value - minimum) / Math.max(0.0001, strong - minimum));
  const edge = normalize(
    side.exposureWeightedEdge30d ?? side.bestEdge30d,
    policy.minResolvedWinRateEdge30d,
    policy.strongResolvedWinRateEdge30d,
  );
  const z = normalize(
    side.bestZ30d,
    policy.minResolvedEdgeZScore30d,
    policy.strongResolvedEdgeZScore30d,
  );
  const recency =
    features.timing.lastActivityAgeHours == null
      ? 0
      : clamp01(1 - features.timing.lastActivityAgeHours / 24);
  const actor =
    features.actor.strength === "cluster"
      ? 1
      : features.actor.strength === "exceptional_single"
        ? 0.75
        : features.actor.strength === "solid_single"
          ? 0.4
          : 0;
  const opposition =
    features.oppositeSide &&
    features.oppositeSide.sharpHolderCount > 0 &&
    features.oppositeSide.sharpUsd >= policy.minSidePositionUsd
      ? 1
      : 0;
  return clamp01(
    edge * 0.35 + z * 0.25 + recency * 0.2 + actor * 0.2 - opposition * 0.15,
  );
}

export function holderResearchPublicPositions(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
): HolderPublicPosition[] {
  const current = candidate.market.holders.map((holder) => ({
    walletId: holder.walletId,
    side: holder.side,
    positionShares: holder.positionShares,
    observedAt: holder.positionSnapshotAt,
    currentPrice: holder.currentPrice,
    strong: isSharpHolder(holder, policy),
  }));
  return latestHolderComparisonPositions([
    ...(candidate.comparisonPositions ?? []),
    ...current,
  ]);
}

/** Shared bounded input for cache, Luna and final; never changes eligibility. */
export async function enrichHolderPublicComparison(
  client: Queryable,
  candidates: HolderResearchCandidate[],
  policy: HolderResearchPolicy,
): Promise<void> {
  const pending = candidates.filter(
    (candidate) => candidate.publicationHistory == null,
  );
  const histories = await loadHolderPublicHistory(
    client,
    pending.map((candidate) => candidate.market.marketId),
  );
  for (const candidate of pending)
    candidate.publicationHistory = histories.get(candidate.market.marketId);
  const originalKeys = pending.flatMap((candidate) =>
    [
      ...candidate.market.holders.map((holder) => ({
        walletId: holder.walletId,
        side: holder.side,
      })),
      ...publicSnapshotPositions(
        histories.get(candidate.market.marketId)?.items[0]?.decisionSnapshot,
      ).filter(
        (position) => position.strong && (position.positionShares ?? 0) > 0,
      ),
    ].map((position) => ({
      walletId: position.walletId,
      side: position.side,
      venue: candidate.market.venue,
      marketId: candidate.market.marketId,
    })),
  );
  // Probe both legs even when a cheap opposite leg fell below the USD
  // floor or outside the top eight. The loader deduplicates exact keys.
  const keys = originalKeys.flatMap((key) =>
    SIDE_KEYS.map((side) => ({ ...key, side })),
  );
  let positions: Map<string, HolderPublicPosition>;
  try {
    positions = await loadHolderComparisonPositions(client, keys);
  } catch (error) {
    for (const candidate of pending)
      candidate.comparisonPositionsUnavailable = true;
    throw error; // caller records operational failure; valid history stays usable
  }
  for (const candidate of pending) {
    candidate.publicationHistory = histories.get(candidate.market.marketId);
    candidate.comparisonPositions = latestHolderComparisonPositions(
      keys
        .filter((key) => key.marketId === candidate.market.marketId)
        .flatMap((key) => {
          const position = positions.get(
            `${key.walletId}:${key.venue}:${key.marketId}:${key.side}`,
          );
          if (!position) return [];
          const holder = candidate.market.holders.find(
            (holder) =>
              holder.walletId === key.walletId && holder.side === key.side,
          );
          return [
            {
              ...position,
              strong:
                holder != null &&
                (position.positionShares ?? 0) > 0 &&
                isSharpHolder(holder, policy),
            },
          ];
        }),
    );
  }
}

export function withHolderPublicComparison(
  json: Record<string, unknown>,
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  useV2 = true,
  stage: "triage" | "final" = "final",
): Record<string, unknown> {
  const history = candidate.publicationHistory ?? {
    status: "unavailable" as const,
    items: [],
  };
  const entry = relativeHolderEntry(candidate, policy);
  const evidence = buildHolderResearchPromptEvidenceRecordsV2(
    candidate,
    policy,
  );
  const changes = holderChangeBrief(candidate, policy);
  if (!useV2)
    for (const row of changes.holders)
      row.evidenceId = evidence.find(
        (e) => e.promptId === row.evidenceId,
      )?.sourceId;
  const moverId = useV2
    ? evidence.find((e) => e.sourceId === entry?.evidenceId)?.promptId
    : entry?.evidenceId;
  const relativeEntry =
    entry && moverId ? { ...entry, evidenceId: moverId } : null;
  return {
    ...json,
    observedChanges: changes,
    publicationPolicy: {
      ...(stage === "triage" && candidate.lowPriceReview
        ? {
            researchBelowPriceFloor: true,
            minPublishEntryPrice: policy.minPublishEntryPrice,
          }
        : {}),
      ...(relativeEntry
        ? { relativeEntry }
        : candidate.researchOnly
          ? { researchOnly: candidate.researchOnly, maxDisposition: "CONTEXT" }
          : {}),
      singleGameSportsClusterOnly: policy.singleGameSportsClusterOnly,
      sportsSpecialistException:
        policy.singleGameSportsClusterOnly &&
        hasHolderResearchSportsSpecialist(candidate, policy),
      ...((
        stage === "triage"
          ? candidate.market.holders.some(
              (h) =>
                h.side === candidate.side &&
                qualifyingSportsRecord(h, candidate, policy) &&
                sportsPositionLead(candidate, policy)?.holder === h,
            )
          : sportsPositionProof(
              candidate,
              policy,
              candidate.evidence.map((e) => e.id),
            )
      )
        ? { sportsPositionException: true }
        : {}),
      sideChangeRequiresEvidence: policy.sideChangeRequiresEvidence,
    },
    publicThesisHistory: buildHolderResearchPublicContext(candidate, policy),
    publicationPriceComparison: {
      latestDeliveredSide: history.items[0]?.side ?? null,
      latestDeliveredAt: history.items[0]?.publishedAt ?? null,
      latestDeliveredQuoteAt: history.items[0]?.quoteSentAt ?? null,
      latestDeliveredAsk: latestHolderResearchDeliveredAsk(candidate),
      proposedSide: candidate.side,
      proposedQuote: holderResearchCurrentAsk(candidate),
    },
  };
}

/** Gross balances remain the publication/audit baseline. Compare only shares
 * observed together, never dollars, adjacent markets or different snapshots. */
export function holderDirectionalEvidence(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  now = Date.now(),
) {
  const positions = holderResearchPublicPositions(candidate, policy);
  const side = candidate.side;
  const support = candidate.market.holders.filter(
    (h) => h.side === side && isSharpHolder(h, policy),
  );
  const ids = buildHolderResearchPromptEvidenceRecordsV2(candidate, policy);
  const rows = support.map((h) => {
    const sameWallet = positions.filter((p) => p.walletId === h.walletId);
    const p = sameWallet.find((q) => q.side === side);
    const other = sameWallet.find((q) => q.side !== side);
    const at = p?.observedAt;
    const shares = p?.positionShares;
    const valid =
      at &&
      shares != null &&
      shares > 0 &&
      isRecentHolderResearchTimestamp(at, policy.candidateLookbackHours, now);
    const opposite =
      valid &&
      other?.observedAt &&
      Date.parse(other.observedAt) === Date.parse(at) &&
      other.positionShares != null &&
      other.positionShares >= 0
        ? other.positionShares
        : null;
    const residual =
      opposite != null && shares != null
        ? Math.max(0, shares - opposite)
        : null;
    const mark = p?.currentPrice;
    const unmatchedUsd =
      residual === 0
        ? 0
        : residual != null && mark != null && mark > 0 && mark <= 1
          ? residual * mark
          : null;
    const move = h.discoveryActivity;
    const counter = candidate.market.holders.find(
      (q) => q.walletId === h.walletId && q.side !== side,
    )?.discoveryActivity;
    const delta = move?.deltaShares ?? null;
    // Same timestamp = comparable snapshot deltas. Missing is not a zero.
    const pairedChange =
      opposite != null &&
      counter?.at &&
      counter.at === move?.at &&
      counter.deltaShares != null &&
      delta != null &&
      shares != null &&
      residual != null &&
      move.at &&
      Date.parse(move.at) === Date.parse(at ?? "")
        ? residual -
          Math.max(0, shares - delta - (opposite - counter.deltaShares))
        : null;
    return {
      evidenceId: ids.find((r) => r.sourceId === buildHolderEvidenceId(h))
        ?.promptId,
      freshBuy:
        !!move &&
        move.action === "BUY" &&
        newDiscoveryMove(move, move.lastSeen, now),
      shares: valid ? shares : null,
      at: valid ? at : null,
      oppositeShares: opposite,
      unmatchedShares: residual,
      unmatchedUsd,
      deltaShares: delta,
      deltaAt: move?.at ?? null,
      deltaUsdAbs: move?.usd ?? null,
      // Attach the mover's own stats, not the side leader's. The identity
      // of the evidence baseline must not rotate when the BUY becomes seen.
      ...(move?.action === "BUY" &&
      (delta ?? 0) > 0 &&
      (move.usd ?? 0) >= policy.minMeaningfulHolderUsdDelta &&
      newDiscoveryMove(move, move.lastSeen, now) &&
      isRecentHolderResearchTimestamp(
        move.at,
        policy.activityLookbackHours,
        now,
      )
        ? {
            mover: {
              positionUsd: h.positionUsd,
              edge30d: h.resolvedWinRateEdge30d,
              samples30d: h.resolvedEdgeSampleCount30d,
            },
          }
        : {}),
      unmatchedDelta:
        pairedChange ??
        (opposite != null && Date.parse(move?.at ?? "") === Date.parse(at ?? "")
          ? (move?.unmatchedDelta ?? null)
          : null),
    };
  });
  const total = side ? candidate.market.sides[side].sharpHolders : 0;
  const below = rows.filter(
    (r) =>
      (r.unmatchedShares != null &&
        r.unmatchedShares < policy.minHolderPositionUsd) ||
      r.unmatchedUsd === 0 ||
      (r.unmatchedUsd != null && r.unmatchedUsd < policy.minHolderPositionUsd),
  ).length;
  return {
    rows,
    below,
    unsupported:
      candidate.lostDirectionalSupport === true ||
      (total > 0 && total === rows.length && below === total),
  };
}

export function holderChangeBrief(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
) {
  const prev = candidate.priorCheck;
  const side = candidate.side;
  const recent = candidate.discovery ?? null;
  const holders = holderDirectionalEvidence(candidate, policy).rows;
  if (!prev || !side) return { recent, holders, sinceLastCheck: null };
  const current = holderResearchPublicPositions(candidate, policy);
  const before = prev.snapshot.publicComparisonPositions ?? [];
  const quantities = compareHolderPositionQuantities({
    previous: before,
    current,
    after: prev.checkedAt,
    minUsd: policy.minMeaningfulHolderUsdDelta,
    minPct: policy.minMeaningfulHolderPctDelta,
  });
  const priorPrice = prev.snapshot.yesProbability;
  const nowPrice = candidate.market.yesProbability;
  const strong = (rows: HolderPublicPosition[]) =>
    rows.filter((p) => p.strong && p.side === side);
  const previousStrong = strong(before);
  const newlyObserved = previousStrong.length
    ? strong(current).filter(
        (p) =>
          !previousStrong.some((b) => b.walletId === p.walletId) &&
          p.observedAt &&
          Date.parse(p.observedAt) > Date.parse(prev.checkedAt) &&
          Date.parse(p.observedAt) <= Date.now(),
      ).length
    : null;
  return {
    recent,
    holders,
    sinceLastCheck: {
      checkedAt: prev.checkedAt,
      verdict: prev.status,
      priorReason: prev.rationale?.slice(0, 220),
      priorQuestion: prev.researchQuestion,
      priorSummary: prev.researchSummary,
      duplicate: prev.editorialDuplicate === true,
      sideProbabilityChangePp:
        priorPrice != null && nowPrice != null
          ? Number(
              ((nowPrice - priorPrice) * (side === "YES" ? 100 : -100)).toFixed(
                2,
              ),
            )
          : null,
      sideValueChangeUsd:
        prev.snapshot.exposureBasis !== "directional_v1"
          ? null
          : Math.round(
              candidate.market.sides[side].usd - prev.snapshot.sides[side].usd,
            ),
      newlyObservedStrongHolders: newlyObserved,
      materialQuantityChanges: quantities.slice(0, 8).map((change) => ({
        side: change.side,
        beforeShares: change.beforeShares,
        afterShares: change.afterShares,
        asOf: change.observedAt,
      })),
    },
  };
}

export function buildHolderResearchPublicContext(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
) {
  return holderPublicationPromptContext({
    singleGame:
      classifyHolderResearchMarketType(candidate.market) ===
      "single_game_sports",
    history: candidate.publicationHistory ?? {
      status: "unavailable",
      items: [],
    },
    positions: holderResearchPublicPositions(candidate, policy),
    minUsd: policy.minMeaningfulHolderUsdDelta,
    minPct: policy.minMeaningfulHolderPctDelta,
  });
}

export function latestHolderResearchDeliveredAsk(
  candidate: HolderResearchCandidate,
): number | null {
  const latest = candidate.publicationHistory?.items[0];
  if (!latest) return null;
  return readFrozenPublicationEntry({
    snapshot: latest.priceSnapshot,
    legacyPrice: null,
    marketId: candidate.market.marketId,
    venue: candidate.market.venue,
    side: latest.side,
    sentAt: latest.quoteSentAt ?? latest.publishedAt,
  }).price;
}

export function holderResearchCurrentAsk(
  candidate: HolderResearchCandidate,
  now: Date = new Date(),
) {
  if (!candidate.side) return null;
  const top = candidate.market.livePriceCheck?.tops?.[candidate.side];
  if (
    !top ||
    top.ask == null ||
    publicationQuoteQuality(
      { ask: top.ask, bid: top.bid, quoteAsOf: top.asOf },
      now,
    ) !== "quoted_ask"
  )
    return null;
  return { ask: top.ask, asOf: top.asOf };
}

export function assessHolderCandidateSideChange(
  candidate: HolderResearchCandidate,
  output: HolderResearchAgentOutputV1,
  policy: HolderResearchPolicy,
  externalResearch: unknown,
) {
  return assessHolderSideChange({
    enabled: policy.sideChangeRequiresEvidence,
    singleGame:
      classifyHolderResearchMarketType(candidate.market) ===
      "single_game_sports",
    side: candidate.side ?? "YES",
    history: candidate.publicationHistory ?? {
      status: "unavailable",
      items: [],
    },
    comparison: output.publicationComparison,
    positions: holderResearchPublicPositions(candidate, policy),
    externalResearch,
    externalFactEvidence: output.updateEvidence,
    minUsd: policy.minMeaningfulHolderUsdDelta,
    minPct: policy.minMeaningfulHolderPctDelta,
  });
}

function holderContractKey({ market: m }: HolderResearchCandidate) {
  return shortHash(
    JSON.stringify([
      m.marketId,
      m.eventId,
      m.marketTitle,
      m.eventTitle,
      m.outcomes,
      m.marketDescription,
      m.eventDescription,
      m.resolutionSource,
      m.closeTime,
      m.expirationTime,
    ]),
  );
}

export function buildHolderResearchDecisionSnapshot(
  candidate: HolderResearchCandidate,
  policy?: HolderResearchPolicy,
): HolderResearchDecisionSnapshot {
  const sideSnapshot = (side: HolderResearchSide) => ({
    usd: roundDecisionUsd(side.usd) ?? 0,
    wallets: side.wallets,
    sharpHolders: side.sharpHolders,
    sharpUsd: roundDecisionUsd(side.sharpUsd) ?? 0,
    openPnlUsd: roundDecisionUsd(side.openPnlUsd),
  });
  return {
    version: 1,
    exposureBasis: "directional_v1",
    contractKey: holderContractKey(candidate),
    publicComparisonPositions: policy
      ? holderResearchPublicPositions(candidate, policy)
      : undefined,
    publicBaselineNoteId:
      candidate.publicationHistory?.status === "ok"
        ? (candidate.publicationHistory.items[0]?.noteId ?? null)
        : undefined,
    priceMovementVersion: HOLDER_RESEARCH_PRICE_MOVEMENT_VERSION,
    key: candidate.thesisKey,
    bucket: candidate.bucket,
    side: candidate.side,
    marketId: candidate.market.marketId,
    eventId: candidate.market.eventId,
    yesProbability: roundDecisionNumber(candidate.market.yesProbability, 4),
    sides: {
      YES: sideSnapshot(candidate.market.sides.YES),
      NO: sideSnapshot(candidate.market.sides.NO),
    },
    evidenceHolders: selectedEvidenceHolders(candidate)
      .map((holder) => ({
        walletId: holder.walletId,
        side: holder.side,
        positionUsd: roundDecisionUsd(holder.positionUsd) ?? 0,
        openPnlUsd: roundDecisionUsd(holder.openPnlUsd),
        relatedOpenPositions: holder.relatedOpenPositions
          .map((position) => ({
            marketId: position.marketId,
            side: position.side,
            positionUsd: roundDecisionUsd(position.positionUsd) ?? 0,
          }))
          .sort((a, b) =>
            `${a.marketId}:${a.side}`.localeCompare(`${b.marketId}:${b.side}`),
          ),
      }))
      .sort((a, b) =>
        `${a.walletId}:${a.side}`.localeCompare(`${b.walletId}:${b.side}`),
      ),
    recentActivityUsd:
      roundDecisionUsd(candidate.market.recentActivityUsd) ?? 0,
    recentActivityAt: toIso(candidate.market.recentActivityAt),
    crossMarketWalletCount: candidate.market.crossMarketWalletCount,
  };
}

export function buildHolderResearchDecisionDigest(
  snapshot: HolderResearchDecisionSnapshot,
): string {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

export function buildHolderResearchDecisionCacheKey(thesisKey: string): string {
  return `ai:holder_research:v2:decision:${shortHash(thesisKey)}`;
}

function parseDateMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function addHoursIso(date: Date, hours: number): string {
  return new Date(date.getTime() + hours * 3_600_000).toISOString();
}

function diffThreshold(
  previous: number,
  policy: Pick<
    HolderResearchPolicy,
    "minMeaningfulSideUsdDelta" | "minMeaningfulSidePctDelta"
  >,
): number {
  return Math.max(
    policy.minMeaningfulSideUsdDelta,
    Math.abs(previous) * policy.minMeaningfulSidePctDelta,
  );
}

function holderDiffThreshold(
  previous: number,
  policy: Pick<
    HolderResearchPolicy,
    "minMeaningfulHolderUsdDelta" | "minMeaningfulHolderPctDelta"
  >,
): number {
  return Math.max(
    policy.minMeaningfulHolderUsdDelta,
    Math.abs(previous) * policy.minMeaningfulHolderPctDelta,
  );
}

function materialRelatedPositions(
  snapshot: HolderResearchDecisionSnapshot,
  policy: Pick<HolderResearchPolicy, "minHolderPositionUsd">,
): Map<string, number> {
  const positions = new Map<string, number>();
  for (const holder of snapshot.evidenceHolders) {
    for (const position of holder.relatedOpenPositions) {
      if (position.positionUsd < policy.minHolderPositionUsd) continue;
      positions.set(
        `${holder.walletId}:${position.marketId}:${position.side}`,
        position.positionUsd,
      );
    }
  }
  return positions;
}

export function diffHolderResearchDecisionSnapshots(
  previous: HolderResearchDecisionSnapshot,
  current: HolderResearchDecisionSnapshot,
  policy: Pick<
    HolderResearchPolicy,
    | "minHolderPositionUsd"
    | "minMeaningfulHolderPctDelta"
    | "minMeaningfulHolderUsdDelta"
    | "minMeaningfulOddsDelta"
    | "minMeaningfulSidePctDelta"
    | "minMeaningfulSideUsdDelta"
    | "minRecentActivityUsd"
  >,
  previousCheckedAt: string | null = null,
): string[] {
  const reasons: string[] = [];
  if (
    current.publicBaselineNoteId !== undefined &&
    previous.publicBaselineNoteId !== undefined &&
    current.publicBaselineNoteId !== previous.publicBaselineNoteId
  )
    reasons.push("public_baseline_changed");
  if (previousCheckedAt) {
    for (const change of compareHolderPositionQuantities({
      previous: previous.publicComparisonPositions ?? [],
      current: current.publicComparisonPositions ?? [],
      minUsd: policy.minMeaningfulHolderUsdDelta,
      minPct: policy.minMeaningfulHolderPctDelta,
    })) {
      reasons.push(`holder_quantity_changed:${change.side}`);
    }
  }
  if (
    previous.yesProbability != null &&
    current.yesProbability != null &&
    Math.abs(current.yesProbability - previous.yesProbability) >=
      policy.minMeaningfulOddsDelta - DECISION_DELTA_EPSILON
  ) {
    reasons.push("odds_move");
  }

  // Never describe the gross → directional transition as wallet activity.
  if (previous.exposureBasis !== current.exposureBasis) return reasons;
  for (const side of SIDE_KEYS) {
    const previousSide = previous.sides[side];
    const currentSide = current.sides[side];
    if (
      Math.abs(currentSide.usd - previousSide.usd) >=
      diffThreshold(previousSide.usd, policy) - DECISION_DELTA_EPSILON
    ) {
      reasons.push(`side_exposure_move:${side}`);
    }
    if (currentSide.sharpHolders !== previousSide.sharpHolders) {
      reasons.push(`sharp_holder_count_changed:${side}`);
    }
  }

  const previousHolders = new Map(
    previous.evidenceHolders.map((holder) => [
      `${holder.walletId}:${holder.side}`,
      holder,
    ]),
  );
  const currentHolders = new Map(
    current.evidenceHolders.map((holder) => [
      `${holder.walletId}:${holder.side}`,
      holder,
    ]),
  );
  const previousHolderKeys = [...previousHolders.keys()].sort();
  const currentHolderKeys = [...currentHolders.keys()].sort();
  if (previousHolderKeys.join("|") !== currentHolderKeys.join("|")) {
    reasons.push("holder_set_changed");
  }
  for (const [key, currentHolder] of currentHolders) {
    const previousHolder = previousHolders.get(key);
    if (!previousHolder) continue;
    if (
      Math.abs(currentHolder.positionUsd - previousHolder.positionUsd) >=
      holderDiffThreshold(previousHolder.positionUsd, policy) -
        DECISION_DELTA_EPSILON
    ) {
      reasons.push(`holder_position_move:${currentHolder.side}`);
    }
  }

  const previousCheckedMs = parseDateMs(previousCheckedAt);
  const currentActivityMs = parseDateMs(current.recentActivityAt);
  if (
    previousCheckedMs != null &&
    currentActivityMs != null &&
    currentActivityMs > previousCheckedMs &&
    current.recentActivityUsd >= policy.minRecentActivityUsd
  ) {
    reasons.push("fresh_flow");
  }

  const previousRelated = materialRelatedPositions(previous, policy);
  const currentRelated = materialRelatedPositions(current, policy);
  const relatedKeys = new Set([
    ...previousRelated.keys(),
    ...currentRelated.keys(),
  ]);
  for (const key of relatedKeys) {
    const previousUsd = previousRelated.get(key) ?? 0;
    const currentUsd = currentRelated.get(key) ?? 0;
    if (
      Math.abs(currentUsd - previousUsd) >=
      holderDiffThreshold(previousUsd, policy) - DECISION_DELTA_EPSILON
    ) {
      reasons.push("related_position_changed");
      break;
    }
  }

  return [...new Set(reasons)];
}

function researchUpdateDeltaReasons(reasons: string[]): string[] {
  // Market-wide flow and positions in other markets inform context, but
  // neither alone can produce a same-market holder-research update.
  return reasons.filter(
    (reason) =>
      reason !== "fresh_flow" && reason !== "related_position_changed",
  );
}

function isHolderResearchStatus(value: unknown): value is HolderResearchStatus {
  return value === "PUBLISH" || value === "CONTEXT" || value === "SKIP";
}

function parseDecisionSnapshot(
  value: unknown,
): HolderResearchDecisionSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const snapshot = value as HolderResearchDecisionSnapshot;
  if (
    snapshot.version !== 1 ||
    typeof snapshot.key !== "string" ||
    typeof snapshot.marketId !== "string" ||
    !snapshot.sides?.YES ||
    !snapshot.sides.NO ||
    !Array.isArray(snapshot.evidenceHolders)
  ) {
    return null;
  }
  return snapshot;
}

export function parseHolderResearchCachedDecision(
  raw: string | null,
): HolderResearchCachedDecision | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const snapshot = parseDecisionSnapshot(record.snapshot);
    if (
      record.version !== 1 ||
      typeof record.candidateKey !== "string" ||
      !isHolderResearchStatus(record.status) ||
      typeof record.model !== "string" ||
      typeof record.checkedAt !== "string" ||
      typeof record.digest !== "string" ||
      !snapshot
    ) {
      return null;
    }
    return {
      version: 1,
      candidateKey: record.candidateKey,
      observedBuyKeys:
        Array.isArray(record.observedBuyKeys) &&
        record.observedBuyKeys.every((key) => typeof key === "string")
          ? record.observedBuyKeys
          : undefined,
      researchQuestion:
        safeText(record.researchQuestion)?.slice(0, 180) ?? undefined,
      researchSummary:
        safeText(record.researchSummary)?.slice(0, 320) ?? undefined,
      reviewedAsk:
        typeof record.reviewedAsk === "number" &&
        record.reviewedAsk > 0 &&
        record.reviewedAsk < 1
          ? record.reviewedAsk
          : undefined,
      confirmedExactDuplicateOfNoteId:
        typeof record.confirmedExactDuplicateOfNoteId === "string"
          ? record.confirmedExactDuplicateOfNoteId
          : undefined,
      editorialDuplicate: record.editorialDuplicate === true,
      status: record.status,
      model: record.model,
      modelConfigSignature:
        typeof record.modelConfigSignature === "string"
          ? record.modelConfigSignature
          : undefined,
      checkedAt: record.checkedAt,
      nextEligibleAt:
        typeof record.nextEligibleAt === "string"
          ? record.nextEligibleAt
          : null,
      forceEligibleAt:
        typeof record.forceEligibleAt === "string"
          ? record.forceEligibleAt
          : null,
      snapshot,
      digest: record.digest,
      rationale: typeof record.rationale === "string" ? record.rationale : null,
    };
  } catch {
    return null;
  }
}

function holderResearchModelConfigSignature(
  policy: HolderResearchPolicy,
): string {
  return JSON.stringify([
    "holder_decision_contract_v10",
    INTEL_ACTIVITY_COPY_VERSION,
    policy.singleGameSportsClusterOnly,
    policy.sideChangeRequiresEvidence,
    policy.selectionClusterBonus,
    policy.eventPublicationHistoryEnabled,
    policy.model,
    policy.reasoningEffort ?? null,
    policy.triageModel,
    policy.triageReasoningEffort ?? null,
    policy.maxPublishHorizonHours,
    Object.entries(policy.maxPublishHorizonHoursByCategory ?? {}).sort(
      ([a], [b]) => a.localeCompare(b),
    ),
  ]);
}

// A scan can finish minutes after a BUY has been written. Cache the exact
// evidence we actually saw, not a watermark taken when the model finished.
function holderBuyKey(holder: HolderResearchHolder) {
  const change = holder.discoveryActivity;
  return shortHash(
    JSON.stringify([
      holder.walletId,
      holder.side,
      change?.at,
      change?.availableAt,
      change?.usd,
    ]),
  );
}

// Only rotate a known BUY out of the first quote slots. A new leg, a
// different size or a late arrival must still compete immediately.
export function alreadyReviewedBuy(
  c: HolderResearchCandidate,
  cached: HolderResearchCachedDecision | null,
) {
  if (
    !cached?.observedBuyKeys ||
    cached.candidateKey !== c.thesisKey ||
    !c.side
  )
    return false;
  const buys = c.market.holders.filter(
    (h) => h.side === c.side && h.discoveryActivity?.action === "BUY",
  );
  return (
    buys.length > 0 &&
    buys.every((h) => cached.observedBuyKeys?.includes(holderBuyKey(h)))
  );
}

export function evaluateHolderResearchDecisionCache(input: {
  /** Recheck a missing initial comparison only after the final live read. */
  afterLiveCheck?: boolean;
  /** Only the post-enrichment path can confirm the background lookup ran. */
  checkedBackground?: boolean;
  candidate: HolderResearchCandidate;
  cachedDecision: HolderResearchCachedDecision | null;
  policy: HolderResearchPolicy;
  now?: Date;
}): HolderResearchDecisionCacheEvaluation {
  const now = input.now ?? new Date();
  const snapshot = buildHolderResearchDecisionSnapshot(
    input.candidate,
    input.policy,
  );
  const digest = buildHolderResearchDecisionDigest(snapshot);
  const cached = input.cachedDecision;
  // A model's PUBLISH is not a publication. Only a committed note in Postgres
  // can establish publication cooldown or a prior price baseline.
  if (!cached || cached.status === "PUBLISH") {
    return {
      action: "analyze",
      reason: "no_cache",
      snapshot,
      digest,
      cachedDecision: null,
      cachedStatus: null,
      lastCheckedAt: null,
      nextEligibleAt: null,
      meaningfulDeltaReasons: [],
    };
  }
  if (cached.candidateKey !== input.candidate.thesisKey) {
    return {
      action: "analyze",
      reason: "cache_key_mismatch",
      snapshot,
      digest,
      cachedDecision: cached,
      cachedStatus: cached.status,
      lastCheckedAt: cached.checkedAt,
      nextEligibleAt: cached.nextEligibleAt,
      meaningfulDeltaReasons: [],
    };
  }
  const meaningfulDeltaReasons = researchUpdateDeltaReasons(
    diffHolderResearchDecisionSnapshots(
      cached.snapshot,
      snapshot,
      input.policy,
      cached.checkedAt,
    ),
  );
  const modelConfigChanged =
    cached.modelConfigSignature != null
      ? cached.modelConfigSignature !==
        holderResearchModelConfigSignature(input.policy)
      : cached.model !== input.policy.model ||
        input.policy.triageModel !== "openai/gpt-5.4-mini" ||
        input.policy.reasoningEffort != null ||
        input.policy.triageReasoningEffort != null;
  // Model changes and schema fixes are not new trading developments and must
  // never bypass the publication cooldown.
  if (
    modelConfigChanged ||
    cached.snapshot.exposureBasis !== snapshot.exposureBasis ||
    cached.snapshot.priceMovementVersion !==
      HOLDER_RESEARCH_PRICE_MOVEMENT_VERSION
  ) {
    return {
      action: "analyze",
      reason: "force_recheck",
      snapshot,
      digest,
      cachedDecision: cached,
      cachedStatus: cached.status,
      lastCheckedAt: cached.checkedAt,
      nextEligibleAt: cached.nextEligibleAt,
      meaningfulDeltaReasons: [],
    };
  }
  // Only a confirmed duplicate gets this short pause. A new exact-side
  // increase, different holder set, real quantity change or new public
  // baseline outranks price/mark noise. Dated news can reopen in the runner.
  const checkedAtMs = parseDateMs(cached.checkedAt);
  const forceAtMs =
    parseDateMs(cached.forceEligibleAt) ??
    (checkedAtMs == null
      ? null
      : checkedAtMs + input.policy.forceRecheckAfterHours * 3_600_000);
  const lastAdd = parseDateMs(input.candidate.discovery?.latestIncreaseAt);
  // Only an exact, delivered repeat with checked news can disregard churn
  // outside the thesis. Retain both sides, including any formerly strong
  // wallet that shrank/exited or lost its rating and all evidence holders.
  const sameDelivery =
    input.checkedBackground &&
    (cached.status === "SKIP" || cached.status === "CONTEXT") &&
    !!cached.confirmedExactDuplicateOfNoteId &&
    cached.confirmedExactDuplicateOfNoteId ===
      cached.snapshot.publicBaselineNoteId &&
    snapshot.publicBaselineNoteId === cached.snapshot.publicBaselineNoteId &&
    input.candidate.publicationHistory?.items[0]?.side === input.candidate.side;
  const verifiedRepeat =
    (cached.status === "CONTEXT" ||
      (cached.status === "SKIP" && !cached.editorialDuplicate)) &&
    cached.confirmedExactDuplicateOfNoteId != null;
  const tracked = new Set<string>();
  if (sameDelivery) {
    const delivered =
      input.candidate.publicationHistory?.items[0]?.decisionSnapshot;
    for (const record of [delivered, cached.snapshot, snapshot]) {
      for (const row of publicSnapshotPositions(record))
        if (row.strong) tracked.add(row.walletId);
    }
    for (const record of [cached.snapshot, snapshot])
      for (const row of record.evidenceHolders) tracked.add(row.walletId);
  }
  const relevant = (p: HolderPublicPosition) =>
    !sameDelivery || tracked.has(p.walletId);
  const comparison =
    cached.editorialDuplicate || verifiedRepeat
      ? compareObservedQuantities(
          cached.snapshot,
          snapshot,
          input.policy,
          relevant,
          verifiedRepeat,
        )
      : null;
  const unchangedQuantities = comparison === "same";
  const currentAsk = input.candidate.market.livePriceCheck?.fresh
    ? holderResearchCurrentAsk(input.candidate, now)?.ask
    : null;
  if (
    cached.snapshot.contractKey &&
    cached.snapshot.contractKey !== snapshot.contractKey
  )
    meaningfulDeltaReasons.push("contract_changed");
  if (
    currentAsk != null &&
    cached.reviewedAsk != null &&
    Math.abs(currentAsk - cached.reviewedAsk) >=
      input.policy.minMeaningfulOddsDelta - DECISION_DELTA_EPSILON
  )
    meaningfulDeltaReasons.push("executable_ask_changed");
  if (
    (input.candidate.discovery?.freshSupport ||
      input.candidate.discovery?.freshFlow) &&
    (cached.observedBuyKeys
      ? input.candidate.market.holders.some((holder) => {
          const move = holder.discoveryActivity;
          return (
            holder.side === input.candidate.side &&
            move?.action === "BUY" &&
            move.usd != null &&
            (move.usd >= input.policy.minMeaningfulHolderUsdDelta ||
              move.flowLead === true) &&
            newDiscoveryMove(move, move.lastSeen, now.getTime()) &&
            !cached.observedBuyKeys?.includes(holderBuyKey(holder))
          );
        })
      : holderDiscovery(
          input.candidate,
          input.policy,
          cached.checkedAt,
          now.getTime(),
        )?.freshSupport) &&
    checkedAtMs != null &&
    lastAdd != null &&
    lastAdd <= now.getTime()
  )
    meaningfulDeltaReasons.push("fresh_sharp_increase");
  if (comparison === "changed")
    meaningfulDeltaReasons.push("tracked_position_changed");
  if (comparison === "new_leg")
    meaningfulDeltaReasons.push("newly_observed_leg");
  const baseline = input.candidate.publicationHistory?.items[0];
  if (sameDelivery && baseline && checkedAtMs != null) {
    // The last review can have a hole where the original delivery did not.
    // Check recovered observations (including exits to zero) against it.
    const observed = holderPublicPositionChanges({
      baseline,
      current: snapshot.publicComparisonPositions ?? [],
      minUsd: input.policy.minMeaningfulHolderUsdDelta,
      minPct: input.policy.minMeaningfulHolderPctDelta,
      now,
    });
    if (
      observed.some(
        (change) =>
          !cached.snapshot.publicComparisonPositions?.some(
            (p) =>
              p.walletId === change.walletId &&
              p.side === change.side &&
              p.positionShares != null,
          ),
      )
    )
      meaningfulDeltaReasons.push("recovered_delivery_change");
  }
  // Missing coverage is a reason for a bounded live lookup, NOT a new fact.
  // Keep the original deadline and allow independent changes through.
  if (
    comparison === "unknown" &&
    ((cached.snapshot.publicComparisonPositions?.length ?? 0) > 0 ||
      (snapshot.publicComparisonPositions?.length ?? 0) > 0) &&
    (forceAtMs == null || now.getTime() < forceAtMs) &&
    meaningfulDeltaReasons.every(
      (reason) =>
        reason.startsWith("side_exposure_move:") ||
        reason.startsWith("holder_position_move:"),
    )
  ) {
    const deferMissing =
      sameDelivery &&
      input.candidate.publicationHistory?.status === "ok" &&
      !input.candidate.comparisonPositionsUnavailable &&
      meaningfulDeltaReasons.length === 0 &&
      checkedAtMs != null &&
      now.getTime() >= checkedAtMs &&
      now.getTime() < (parseDateMs(cached.nextEligibleAt) ?? 0) &&
      cached.reviewedAsk != null &&
      currentAsk != null &&
      Math.abs(cached.reviewedAsk - currentAsk) <
        input.policy.minMeaningfulOddsDelta - DECISION_DELTA_EPSILON;
    return {
      action: deferMissing ? "skip" : "analyze",
      reason: "quantity_unavailable",
      snapshot,
      digest,
      cachedDecision: cached,
      cachedStatus: cached.status,
      lastCheckedAt: cached.checkedAt,
      nextEligibleAt: cached.nextEligibleAt,
      meaningfulDeltaReasons,
    };
  }
  if (
    ((cached.editorialDuplicate && cached.status === "SKIP") ||
      (verifiedRepeat &&
        checkedAtMs != null &&
        now.getTime() >= checkedAtMs &&
        now.getTime() < (parseDateMs(cached.nextEligibleAt) ?? 0) &&
        SIDE_KEYS.every(
          (s) =>
            snapshot.sides[s].sharpHolders ===
              cached.snapshot.sides[s].sharpHolders &&
            (snapshot.publicComparisonPositions ?? []).filter(
              (p) => p.side === s && p.strong,
            ).length === snapshot.sides[s].sharpHolders,
        ))) &&
    input.checkedBackground &&
    cached.snapshot.publicBaselineNoteId != null &&
    input.candidate.side != null &&
    input.candidate.publicationHistory?.items[0]?.side ===
      input.candidate.side &&
    cached.confirmedExactDuplicateOfNoteId ===
      cached.snapshot.publicBaselineNoteId &&
    cached.reviewedAsk != null &&
    currentAsk != null &&
    Math.abs(currentAsk - cached.reviewedAsk) <
      input.policy.minMeaningfulOddsDelta - DECISION_DELTA_EPSILON &&
    snapshot.publicBaselineNoteId === cached.snapshot.publicBaselineNoteId &&
    input.candidate.publicationHistory?.status === "ok" &&
    !input.candidate.comparisonPositionsUnavailable &&
    unchangedQuantities &&
    checkedAtMs != null &&
    forceAtMs != null &&
    now.getTime() >=
      checkedAtMs +
        (verifiedRepeat || input.afterLiveCheck ? 0 : 6 * 3_600_000) &&
    now.getTime() < forceAtMs &&
    snapshot.publicComparisonPositions
      ?.filter(relevant)
      .every(
        (p) =>
          isRecentHolderResearchTimestamp(
            p.observedAt,
            input.policy.candidateLookbackHours,
            now.getTime(),
          ) && Date.parse(p.observedAt ?? "") >= checkedAtMs,
      ) &&
    meaningfulDeltaReasons.every(
      (reason) =>
        reason.startsWith("side_exposure_move:") ||
        reason.startsWith("holder_position_move:"),
    )
  ) {
    return {
      action: "skip",
      reason: "confirmed_editorial_repeat",
      snapshot,
      digest,
      cachedDecision: cached,
      cachedStatus: cached.status,
      lastCheckedAt: cached.checkedAt,
      nextEligibleAt: verifiedRepeat
        ? cached.nextEligibleAt
        : new Date(forceAtMs).toISOString(),
      meaningfulDeltaReasons,
    };
  }
  if (
    cached.editorialDuplicate &&
    checkedAtMs != null &&
    now.getTime() >= checkedAtMs &&
    now.getTime() < checkedAtMs + 6 * 3_600_000 &&
    (forceAtMs == null || now.getTime() < forceAtMs) &&
    input.candidate.publicationHistory?.status === "ok" &&
    !input.candidate.comparisonPositionsUnavailable &&
    meaningfulDeltaReasons.length > 0 &&
    meaningfulDeltaReasons.every(
      (reason) =>
        reason === "odds_move" ||
        reason.startsWith("side_exposure_move:") ||
        reason.startsWith("holder_position_move:"),
    ) &&
    unchangedQuantities
  ) {
    return {
      action: "skip",
      reason: "editorial_cooldown",
      snapshot,
      digest,
      cachedDecision: cached,
      cachedStatus: cached.status,
      lastCheckedAt: cached.checkedAt,
      nextEligibleAt: addHoursIso(new Date(checkedAtMs), 6),
      meaningfulDeltaReasons,
    };
  }
  if (meaningfulDeltaReasons.length > 0) {
    return {
      action: "analyze",
      reason: "meaningful_delta",
      snapshot,
      digest,
      cachedDecision: cached,
      cachedStatus: cached.status,
      lastCheckedAt: cached.checkedAt,
      nextEligibleAt: cached.nextEligibleAt,
      meaningfulDeltaReasons,
    };
  }

  if (forceAtMs != null && now.getTime() >= forceAtMs) {
    return {
      action: "analyze",
      reason: "force_recheck",
      snapshot,
      digest,
      cachedDecision: cached,
      cachedStatus: cached.status,
      lastCheckedAt: cached.checkedAt,
      nextEligibleAt: cached.nextEligibleAt,
      meaningfulDeltaReasons: ["force_recheck"],
    };
  }

  const nextEligibleAtMs = parseDateMs(cached.nextEligibleAt);
  if (nextEligibleAtMs != null && now.getTime() >= nextEligibleAtMs) {
    return {
      action: "analyze",
      reason: "cooldown_expired",
      snapshot,
      digest,
      cachedDecision: cached,
      cachedStatus: cached.status,
      lastCheckedAt: cached.checkedAt,
      nextEligibleAt: cached.nextEligibleAt,
      meaningfulDeltaReasons: [],
    };
  }

  return {
    action: "skip",
    reason: "decision_cache",
    snapshot,
    digest,
    cachedDecision: cached,
    cachedStatus: cached.status,
    lastCheckedAt: cached.checkedAt,
    nextEligibleAt: cached.nextEligibleAt,
    meaningfulDeltaReasons: [],
  };
}

export function compareObservedQuantities(
  previous: HolderResearchDecisionSnapshot,
  current: HolderResearchDecisionSnapshot,
  policy: Pick<
    HolderResearchPolicy,
    "minMeaningfulHolderUsdDelta" | "minMeaningfulHolderPctDelta"
  >,
  relevant: (position: HolderPublicPosition) => boolean = () => true,
  exact = false,
) {
  const before = publicSnapshotPositions(previous).filter(relevant);
  const after = publicSnapshotPositions(current).filter(relevant);
  const incomplete = (
    s: HolderResearchDecisionSnapshot,
    positions: HolderPublicPosition[],
  ) =>
    !positions.some((p) => p.strong && (p.positionShares ?? 0) > 0) ||
    positions.some(
      (p) => p.positionShares == null || parseDateMs(p.observedAt) == null,
    ) ||
    s.evidenceHolders.some(
      (h) =>
        !positions.some(
          (p) =>
            p.walletId === h.walletId &&
            p.side === h.side &&
            (p.positionShares ?? 0) > 0,
        ),
    );
  // One missing leg must not mask a known change to another leg. A newly
  // observed positive balance is not a proven BUY but needs a hedge check.
  let unknown =
    before.length !== after.length ||
    incomplete(previous, before) ||
    incomplete(current, after);
  const newLeg = after.some(
    (n) =>
      (n.positionShares ?? 0) > 0 &&
      !before.some(
        (p) =>
          p.walletId === n.walletId &&
          p.side === n.side &&
          p.positionShares != null,
      ),
  );
  const same = before.every((p) => {
    const n = after.find((q) => q.walletId === p.walletId && q.side === p.side);
    if (!n || n.positionShares == null || p.positionShares == null) {
      unknown = true;
      return true;
    }
    if (p.strong !== n.strong || p.positionShares > 0 !== n.positionShares > 0)
      return false;
    const delta = Math.abs(n.positionShares - p.positionShares);
    if (
      exact ||
      !p.strong ||
      before.some((q) => q.walletId === p.walletId && q.side !== p.side)
    )
      return delta === 0;
    // At most $1/share. Even without a price, dust cannot be material;
    // if its value might be material we let the candidate through.
    const price =
      p.currentPrice != null && p.currentPrice > 0 && p.currentPrice < 1
        ? p.currentPrice
        : 1;
    return (
      delta === 0 ||
      delta < Math.abs(p.positionShares) * policy.minMeaningfulHolderPctDelta ||
      delta * price < policy.minMeaningfulHolderUsdDelta
    );
  });
  return !same ? "changed" : newLeg ? "new_leg" : unknown ? "unknown" : "same";
}

export function applyHolderResearchPreviousDecisionContext(
  candidate: HolderResearchCandidate,
  evaluation: HolderResearchDecisionCacheEvaluation | null,
): HolderResearchCandidate {
  const cached = evaluation?.cachedDecision;
  if (!cached) return candidate;
  const previousYes = cached.snapshot.yesProbability;
  const currentYes = candidate.market.yesProbability;
  const yesChangeSincePreviousDecision =
    previousYes != null && currentYes != null ? currentYes - previousYes : null;
  return {
    ...candidate,
    priorCheck: {
      checkedAt: cached.checkedAt,
      status: cached.status,
      rationale: cached.rationale,
      researchQuestion: cached.researchQuestion,
      researchSummary: cached.researchSummary,
      editorialDuplicate: cached.editorialDuplicate,
      snapshot: cached.snapshot,
    },
    market: {
      ...candidate.market,
      marketMovementContext: {
        ...candidate.market.marketMovementContext,
        previousDecisionYesProbability: previousYes,
        yesChangeSincePreviousDecision,
        previousDecisionCheckedAt: cached.checkedAt,
      },
    },
  };
}

export function buildHolderResearchDecisionCacheRecord(input: {
  researchQuestion?: string | null;
  researchSummary?: string | null;
  confirmedExactDuplicateOfNoteId?: string;
  editorialDuplicate?: boolean;
  candidate: HolderResearchCandidate;
  output: Pick<HolderResearchAgentOutputV1, "rationale" | "status">;
  model: string;
  policy: HolderResearchPolicy;
  now?: Date;
}): HolderResearchCachedDecision {
  const now = input.now ?? new Date();
  const snapshot = buildHolderResearchDecisionSnapshot(
    input.candidate,
    input.policy,
  );
  const cooldownHours = input.editorialDuplicate
    ? 6
    : input.output.status === "SKIP"
      ? input.policy.skipCooldownHours
      : input.output.status === "CONTEXT"
        ? input.policy.contextCooldownHours
        : input.policy.noteCooldownHours;
  return {
    version: 1,
    candidateKey: input.candidate.thesisKey,
    observedBuyKeys: input.candidate.market.holders
      .filter(
        (h) =>
          h.side === input.candidate.side &&
          h.discoveryActivity?.action === "BUY",
      )
      .map(holderBuyKey),
    researchQuestion: input.researchQuestion?.slice(0, 180),
    researchSummary: input.researchSummary?.slice(0, 320),
    confirmedExactDuplicateOfNoteId: input.confirmedExactDuplicateOfNoteId,
    reviewedAsk: input.candidate.market.livePriceCheck?.fresh
      ? holderResearchCurrentAsk(input.candidate, now)?.ask
      : undefined,
    editorialDuplicate: input.editorialDuplicate === true,
    status: input.output.status,
    model: input.model,
    modelConfigSignature: holderResearchModelConfigSignature(input.policy),
    checkedAt: now.toISOString(),
    nextEligibleAt: cooldownHours > 0 ? addHoursIso(now, cooldownHours) : null,
    forceEligibleAt:
      input.output.status === "PUBLISH"
        ? null
        : addHoursIso(now, input.policy.forceRecheckAfterHours),
    snapshot,
    digest: buildHolderResearchDecisionDigest(snapshot),
    rationale: input.output.rationale,
  };
}

// Only after checking news: a repricing alone is not a new thesis after
// an exact repeat verdict. Never restart the original forced review clock.
// A deferral never refreshes its TTL. Periodic rediscovery still works at
// forceEligibleAt; uncertain coverage falls back to normal verification.
export function reviewedThesisUnchanged(
  c: HolderResearchCandidate,
  previous: HolderResearchDecisionCacheEvaluation,
  p: HolderResearchPolicy,
  now = new Date(),
) {
  const prior = previous.cachedDecision;
  // A move in total side value can come from unrelated accounts. For a
  // previous paid SKIP, defer only pure mark/aggregate noise after checking
  // every relevant quantity, the contract, current ask and the news below.
  const aggregateOnly =
    prior?.status === "SKIP" &&
    !!prior.researchSummary &&
    previous.reason === "meaningful_delta" &&
    previous.meaningfulDeltaReasons.length > 0 &&
    previous.meaningfulDeltaReasons.every(
      (reason) =>
        reason.startsWith("side_exposure_move:") ||
        reason.startsWith("holder_position_move:"),
    );
  if (
    !prior ||
    (prior.status !== "CONTEXT" &&
      !aggregateOnly &&
      !prior.editorialDuplicate &&
      !(prior.status === "SKIP" && prior.confirmedExactDuplicateOfNoteId)) ||
    !["cooldown_expired", "meaningful_delta"].includes(previous.reason) ||
    prior.candidateKey !== c.thesisKey ||
    !prior.reviewedAsk ||
    !(Date.parse(prior.checkedAt) <= +now) ||
    !(Date.parse(prior.forceEligibleAt ?? "") > +now) ||
    c.comparisonPositionsUnavailable ||
    c.publicationHistory?.status !== "ok" ||
    c.market.livePriceCheck?.fresh !== true ||
    !c.side ||
    prior.snapshot.publicBaselineNoteId !==
      (c.publicationHistory.items[0]?.noteId ?? null) ||
    prior.snapshot.contractKey !== holderContractKey(c) ||
    previous.meaningfulDeltaReasons.some(
      (r) =>
        !r.startsWith("side_exposure_move:") &&
        !r.startsWith("holder_position_move:") &&
        r !== "odds_move" &&
        r !== "executable_ask_changed",
    )
  )
    return false;
  const ask = holderResearchCurrentAsk(c, now)?.ask;
  if (ask == null) return false;
  const threshold = p.minMeaningfulOddsDelta - DECISION_DELTA_EPSILON;
  if (Math.abs(ask - prior.reviewedAsk) >= threshold) {
    if (aggregateOnly && !prior.confirmedExactDuplicateOfNoteId) return false;
    const sent = c.publicationHistory.items[0];
    const activity = holderDiscovery(c, p, prior.checkedAt, +now);
    if (
      !sent ||
      sent.side !== c.side ||
      sent.marketId !== c.market.marketId ||
      prior.confirmedExactDuplicateOfNoteId !== sent.noteId ||
      !(Date.parse(sent.publishedAt) <= Date.parse(prior.checkedAt)) ||
      latestHolderResearchDeliveredAsk(c) == null ||
      activity?.increased ||
      activity?.reduced
    )
      return false;
  } else if (previous.meaningfulDeltaReasons.includes("executable_ask_changed"))
    return false;
  const current = buildHolderResearchDecisionSnapshot(c, p);
  if (
    aggregateOnly &&
    [prior.snapshot, current].some((snapshot) =>
      SIDE_KEYS.some(
        (side) =>
          publicSnapshotPositions(snapshot).filter(
            (leg) =>
              leg.side === side && leg.strong && (leg.positionShares ?? 0) > 0,
          ).length !== snapshot.sides[side].sharpHolders,
      ),
    )
  )
    return false;
  const ids = new Set(
    [...prior.snapshot.evidenceHolders, ...current.evidenceHolders].map(
      (h) => h.walletId,
    ),
  );
  for (const leg of [
    ...publicSnapshotPositions(prior.snapshot),
    ...publicSnapshotPositions(current),
    ...publicSnapshotPositions(c.publicationHistory.items[0]?.decisionSnapshot),
  ])
    if (leg.strong) ids.add(leg.walletId);
  const positions = publicSnapshotPositions(current);
  for (const id of ids) {
    if (!positions.some((row) => row.walletId === id)) return false;
    for (const row of positions.filter((row) => row.walletId === id)) {
      // snapshot_zero is written once on exit. Ignore its clock only if the
      // identical historical zero was already known at the previous review.
      if (
        row.positionShares === 0 &&
        publicSnapshotPositions(prior.snapshot).some(
          (old) =>
            old.walletId === id &&
            old.side === row.side &&
            old.positionShares === 0 &&
            old.observedAt === row.observedAt,
        )
      )
        continue;
      if (
        !isRecentHolderResearchTimestamp(
          row.observedAt,
          p.candidateLookbackHours,
          +now,
        ) ||
        Date.parse(row.observedAt ?? "") < Date.parse(prior.checkedAt)
      )
        return false;
    }
  }
  return (
    compareObservedQuantities(
      prior.snapshot,
      current,
      p,
      (leg) => ids.has(leg.walletId),
      true,
    ) === "same"
  );
}

export function buildHolderResearchThesisKey(
  sourceMarketId: string,
  side: HolderResearchSideKey | null,
): string {
  return `holder_research:v2:${sourceMarketId}:${side ?? "MIXED"}`;
}

function buildCandidate(
  input: Omit<
    HolderResearchCandidate,
    "inputDigest" | "key" | "meaningfulDeltaReasons" | "thesisKey"
  >,
): HolderResearchCandidate {
  const keyParts = [
    "holder_research",
    "v1",
    input.bucket,
    input.market.marketId,
    input.side ?? "mixed",
  ];
  const withoutDigest = {
    ...input,
    key: keyParts.join(":"),
    thesisKey: buildHolderResearchThesisKey(input.market.marketId, input.side),
    meaningfulDeltaReasons: [],
  } as Omit<HolderResearchCandidate, "inputDigest">;
  const inputDigest = buildHolderResearchInputDigest(withoutDigest);
  return {
    ...withoutDigest,
    inputDigest,
  };
}

function sharpScore(
  side: HolderResearchSide,
  policy: HolderResearchPolicy,
  minorityShareBoost: number,
): number {
  const edge = Math.max(
    0,
    (side.bestEdge ?? 0) - policy.minResolvedWinRateEdge30d,
  );
  const edgeSpan = Math.max(
    0.01,
    policy.strongResolvedWinRateEdge30d - policy.minResolvedWinRateEdge30d,
  );
  const z = Math.max(
    0,
    (side.bestZScore ?? 0) - policy.minResolvedEdgeZScore30d,
  );
  const zSpan = Math.max(
    0.1,
    policy.strongResolvedEdgeZScore30d - policy.minResolvedEdgeZScore30d,
  );
  const samples = Math.max(
    0,
    (side.bestSampleCount ?? 0) - policy.minResolvedEdgeSampleCount30d,
  );
  const sampleSpan = Math.max(
    1,
    policy.strongResolvedEdgeSampleCount30d -
      policy.minResolvedEdgeSampleCount30d,
  );

  return clamp01(
    0.5 +
      clamp01(edge / edgeSpan) * 0.16 +
      clamp01(z / zSpan) * 0.12 +
      clamp01(samples / sampleSpan) * 0.1 +
      scoreLog(side.usd, policy.minSidePositionUsd) * 0.08 +
      Math.min(0.08, side.sharpHolders * 0.03) +
      minorityShareBoost,
  );
}

export function buildHolderResearchCandidatesFromMarket(
  market: HolderResearchMarketInput,
  policy: HolderResearchPolicy,
  now: Date = new Date(),
): HolderResearchCandidate[] {
  if (isExtremeOdds(market.yesProbability, policy)) return [];

  const yes = market.sides.YES;
  const no = market.sides.NO;
  const totalUsd = yes.usd + no.usd;
  const watchOnly: HolderResearchCandidate[] = [];
  if (
    policy.triageEnabled &&
    policy.jevPreTriageEnabled &&
    market.venue === "polymarket"
  ) {
    for (const side of SIDE_KEYS) {
      const watch = market.secondaryPositions?.[side]?.watch;
      if (
        !watch ||
        market.sides[side].sharpHolders ||
        watch.positionUsd >= policy.minHolderPositionUsd ||
        !(
          watch.positionUsd >= watch.meanStake &&
          watch.meanStake > 0 &&
          watch.usd >= 2500 &&
          watch.shares > 0
        ) ||
        !isRecentHolderResearchTimestamp(
          watch.at,
          policy.activityLookbackHours,
          +now,
        )
      )
        continue;
      watchOnly.push(
        buildCandidate({
          bucket: "sharp_side",
          researchOnly: "watch_move",
          side,
          direction: sideDirection(side),
          market,
          signalType: "update",
          cooldownUntil: null,
          reasons: ["below_floor_watch"],
          score: sharpScore(market.sides[side], policy, 0),
          evidence: buildBaseEvidence(market),
        }),
      );
    }
  }
  if (totalUsd <= 0) return watchOnly.filter((c) => c.score >= policy.minScore);

  const largestHolderUsd = Math.max(
    0,
    ...market.holders.map((holder) => holder.positionUsd),
  );
  const largestHolderPct = totalUsd > 0 ? largestHolderUsd / totalUsd : 0;
  const sidesByUsd = [...SIDE_KEYS].sort(
    (a, b) => market.sides[a].usd - market.sides[b].usd,
  );
  const minoritySideKey = sidesByUsd[0];
  const minority = market.sides[minoritySideKey];
  const majority = market.sides[sidesByUsd[1]];
  const minorityShare = totalUsd > 0 ? minority.usd / totalUsd : 0;
  const baseEvidence = buildBaseEvidence(market);
  const candidates: HolderResearchCandidate[] = watchOnly;

  const sharpSides = SIDE_KEYS.filter((side) => {
    const sideData = market.sides[side];
    return (
      sideData.sharpHolders > 0 &&
      sideData.usd >= policy.minSidePositionUsd &&
      (sideData.bestTrades30d ?? -Infinity) >= policy.minTrades30d
    );
  });

  if (
    sharpSides.length === 2 &&
    SIDE_KEYS.every((side) =>
      sideHasStrongSharpEvidence(market.sides[side], policy),
    )
  ) {
    const yesHolder = bestHolderForSide(market, "YES", policy);
    const noHolder = bestHolderForSide(market, "NO", policy);
    candidates.push(
      buildCandidate({
        bucket: "sharp_split",
        score: clamp01(
          0.66 +
            Math.min(0.14, (yes.sharpHolders + no.sharpHolders) * 0.03) +
            scoreLog(totalUsd, policy.minSidePositionUsd * 2) * 0.12,
        ),
        side: null,
        direction: "mixed",
        signalType: "update",
        reasons: ["sharp_yes", "sharp_no", "two_sided_sharp_evidence"],
        market,
        evidence: [
          ...baseEvidence,
          ...(yesHolder ? [holderEvidence(yesHolder, market)] : []),
          ...(noHolder ? [holderEvidence(noHolder, market)] : []),
        ],
        cooldownUntil: null,
      }),
    );
  }

  if (
    minority.usd >= policy.minMinorityUsd &&
    minorityShare >= policy.minMinorityShare &&
    minority.sharpHolders > 0 &&
    minority.usd >= policy.minSidePositionUsd &&
    minority.wallets >= 1 &&
    majority.wallets >= policy.minSideWallets
  ) {
    const holder = bestHolderForSide(market, minoritySideKey, policy);
    candidates.push(
      buildCandidate({
        bucket: "sharp_minority",
        score: sharpScore(minority, policy, 0.08 + minorityShare * 0.1),
        side: minoritySideKey,
        direction: sideDirection(minoritySideKey),
        signalType: "update",
        reasons: ["sharp_minority", "material_minority_exposure"],
        market,
        evidence: [
          ...baseEvidence,
          ...(holder ? [holderEvidence(holder, market)] : []),
        ],
        cooldownUntil: null,
      }),
    );
  }

  for (const side of SIDE_KEYS) {
    const sideData = market.sides[side];
    const small = !sharpSides.includes(side);
    let holder: HolderResearchHolder | null = null;
    if (small) {
      if (
        !policy.jevPreTriageEnabled ||
        !policy.triageEnabled ||
        sideData.usd <= 0 ||
        sideData.usd >= policy.minSidePositionUsd ||
        !sideData.sharpHolders
      )
        continue;
      const minimum = Math.max(
        policy.minMeaningfulHolderUsdDelta,
        sideData.usd * policy.minMeaningfulHolderPctDelta,
      );
      const movers = market.holders.filter((h) => {
        const change = h.discoveryActivity;
        return (
          h.side === side &&
          isSharpHolder(h, policy) &&
          change?.action === "BUY" &&
          isRecentHolderResearchTimestamp(
            change.at,
            policy.activityLookbackHours,
            now.getTime(),
          ) &&
          newDiscoveryMove(change, change.lastSeen, now.getTime()) &&
          change.usd != null &&
          change.usd > 0 &&
          (change.usd >= minimum || change.flowLead === true)
        );
      });
      // Cite the actual mover, not a higher-scoring holder who stayed put.
      holder =
        movers.sort(
          (a, b) =>
            (b.discoveryActivity?.usd ?? 0) - (a.discoveryActivity?.usd ?? 0) ||
            a.walletId.localeCompare(b.walletId),
        )[0] ?? null;
      if (!holder) continue;
    } else holder = bestHolderForSide(market, side, policy);
    candidates.push(
      buildCandidate({
        bucket: "sharp_side",
        ...(small ? { researchOnly: "fresh_small_side" as const } : {}),
        score: sharpScore(sideData, policy, 0),
        side,
        direction: sideDirection(side),
        signalType: "update",
        reasons: [`sharp_${side.toLowerCase()}`, "holder_edge_quality"],
        market,
        evidence: [
          ...baseEvidence,
          ...(holder ? [holderEvidence(holder, market)] : []),
        ],
        cooldownUntil: null,
      }),
    );
  }

  if (
    minority.usd >= policy.minMinorityUsd &&
    minorityShare >= policy.minMinorityShare &&
    yes.wallets >= policy.minSideWallets &&
    no.wallets >= policy.minSideWallets &&
    largestHolderPct < policy.twoSidedLargestHolderMaxPct
  ) {
    candidates.push(
      buildCandidate({
        bucket: "clean_disagreement",
        score: clamp01(
          0.5 +
            minorityShare * 0.35 +
            scoreLog(minority.usd, policy.minMinorityUsd) * 0.1 +
            Math.min(0.06, (yes.wallets + no.wallets) * 0.01),
        ),
        side: minoritySideKey,
        direction: "mixed",
        signalType: "update",
        reasons: ["two_sided_material_exposure", "not_whale_dominated"],
        market,
        evidence: baseEvidence,
        cooldownUntil: null,
      }),
    );
  }

  if (market.recentActivityUsd >= policy.minRecentActivityUsd) {
    candidates.push(
      buildCandidate({
        bucket: "recent_flow",
        score: clamp01(
          0.48 +
            scoreLog(market.recentActivityUsd, policy.minRecentActivityUsd) *
              0.22 +
            scoreLog(totalUsd, policy.minSidePositionUsd) * 0.08,
        ),
        side: null,
        direction: "mixed",
        signalType: "update",
        reasons: ["recent_meaningful_wallet_activity"],
        market,
        evidence: [
          ...baseEvidence,
          {
            id: `activity:${market.marketId}:recent`,
            kind: "activity",
            title: "Recent tracked flow",
            summary: `${formatUsd(market.recentActivityUsd)} recent wallet activity while exposure remains open.`,
            relevance: 0.75,
          },
        ],
        cooldownUntil: null,
      }),
    );
  }

  if (market.crossMarketWalletCount >= policy.eventBridgeMinWallets) {
    candidates.push(
      buildCandidate({
        bucket: "event_bridge",
        score: clamp01(
          0.5 +
            Math.min(0.2, market.crossMarketWalletCount * 0.025) +
            scoreLog(totalUsd, policy.minSidePositionUsd) * 0.08,
        ),
        side: null,
        direction: "mixed",
        signalType: "update",
        reasons: ["cross_market_wallet_overlap"],
        market,
        evidence: [
          ...baseEvidence,
          {
            id: `event:${market.eventId ?? market.marketId}:bridge`,
            kind: "event",
            title: "Cross-market holders",
            summary: `${market.crossMarketWalletCount} wallets hold more than one market in this event.`,
            relevance: 0.7,
          },
        ],
        cooldownUntil: null,
      }),
    );
  }

  if (
    totalUsd >= policy.concentrationMinTotalUsd &&
    largestHolderPct >= policy.concentrationLargestHolderPct
  ) {
    candidates.push(
      buildCandidate({
        bucket: "concentration_risk",
        score: clamp01(0.45 + largestHolderPct * 0.35),
        side: null,
        direction: "mixed",
        signalType: "risk",
        reasons: ["holder_concentration"],
        market,
        evidence: baseEvidence,
        cooldownUntil: null,
      }),
    );
  }

  if (market.previousNote && !market.previousNote.cooldownUntil) {
    candidates.push(
      buildCandidate({
        bucket: "followup_existing",
        score: clamp01(
          0.5 +
            scoreLog(market.recentActivityUsd, policy.minRecentActivityUsd) *
              0.2 +
            Math.max(...candidates.map((candidate) => candidate.score), 0) *
              0.2,
        ),
        side: null,
        direction: "mixed",
        signalType: "update",
        reasons: ["existing_holder_research_note", "market_still_active"],
        market,
        evidence: [
          ...baseEvidence,
          {
            id: `note:${market.previousNote.noteId}`,
            kind: "note",
            title: market.previousNote.title,
            summary: `Previous holder research note was created at ${market.previousNote.createdAt}.`,
            relevance: 0.7,
          },
        ],
        cooldownUntil: null,
      }),
    );
  }

  return candidates.filter(
    (candidate) =>
      candidate.score >= policy.minScore &&
      (!market.smallExposureDiscoveryOnly || !!candidate.researchOnly),
  );
}

function quotaForBucket(
  bucket: HolderResearchBucket,
  policy: HolderResearchPolicy,
): number {
  switch (bucket) {
    case "followup_existing":
      return policy.quotaFollowupExisting;
    case "sharp_minority":
      return policy.quotaSharpMinority;
    case "sharp_side":
      return policy.quotaSharpSide;
    case "sharp_split":
      return policy.quotaSharpSplit;
    case "clean_disagreement":
      return policy.quotaCleanDisagreement;
    case "recent_flow":
      return policy.quotaRecentFlow;
    case "event_bridge":
      return policy.quotaEventBridge;
    case "concentration_risk":
      return policy.quotaConcentrationRisk;
  }
}

function bucketPriority(bucket: HolderResearchBucket): number {
  switch (bucket) {
    case "followup_existing":
      return 0;
    case "sharp_side":
      return 1;
    case "sharp_minority":
      return 2;
    case "sharp_split":
      return 3;
    case "clean_disagreement":
      return 4;
    case "recent_flow":
      return 5;
    case "event_bridge":
      return 6;
    case "concentration_risk":
      return 7;
  }
}

export function adjustedHolderResearchSelectionScore(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
): number {
  let score = candidate.score;
  const quality = buildHolderResearchQualityAssessment(candidate, policy);
  const actionability = buildHolderResearchCandidateActionability(
    candidate,
    policy,
  );
  if (quality.actorStrength === "cluster")
    score += policy.selectionClusterBonus;
  if (quality.actorStrength === "exceptional_single") score += 0.08;
  if (candidate.bucket === "sharp_side") score += 0.06;
  if (candidate.bucket === "sharp_minority") score -= 0.08;
  score += actionability.expiryBoost;
  if (
    policy.preTriageActionabilityEnabled &&
    !actionability.isPrimaryResearchCandidate
  ) {
    score -= 0.3;
  }
  if (quality.marketType !== "single_game_sports") score += 0.03;
  if (
    quality.marketType === "single_game_sports" &&
    quality.actorStrength !== "cluster" &&
    quality.actorStrength !== "exceptional_single"
  ) {
    score -= 0.18;
  }
  if (
    quality.marketType === "single_game_sports" &&
    candidate.bucket === "sharp_minority" &&
    quality.actorStrength !== "cluster"
  ) {
    score -= 0.12;
  }
  if (quality.credentialStrength === "contradicted") score -= 0.2;
  if (quality.priceContext === "against_signal") score -= 0.12;
  if (quality.priceContext === "already_priced") score -= 0.06;
  if (quality.flowProfile === "mixed") score -= 0.06;
  if (quality.flowProfile === "raw_opposed") score -= 0.1;
  if (quality.flowProfile === "sharp_opposed") score -= 0.14;
  if (quality.repeatProfile === "same_wallet_side") score -= 0.08;
  if (quality.repeatProfile === "same_market_side") score -= 0.05;
  if (quality.repeatProfile === "independent_persistence") score += 0.03;
  if (quality.riskTags.includes("sports_single_6_24h")) score -= 0.08;
  if (quality.riskTags.includes("public_priced_high_entry")) score -= 0.04;
  if (quality.riskTags.includes("uncertain_holder_entry")) score -= 0.03;
  return score;
}

export function isUnchangedHolderResearchPublication(
  candidate: HolderResearchCandidate,
): boolean {
  return (
    candidate.market.previousNote?.decisionSnapshot != null &&
    !candidate.discovery?.freshSupport &&
    !candidate.discovery?.freshFlow &&
    !candidate.hasMaterialActivitySincePublication &&
    candidate.meaningfulDeltaReasons.every(
      (reason) =>
        reason === "odds_move" ||
        (candidate.unchangedPublicationQuantities === true &&
          !candidate.discovery?.reduced &&
          (reason.startsWith("side_exposure_move:") ||
            reason.startsWith("holder_position_move:"))),
    )
  );
}

function compareHolderResearchCandidates(
  policy: HolderResearchPolicy,
): (a: HolderResearchCandidate, b: HolderResearchCandidate) => number {
  return (a, b) => {
    const priority = holderDiscoveryPriority(b) - holderDiscoveryPriority(a);
    if (priority) return priority;
    const scoreDelta =
      adjustedHolderResearchSelectionScore(b, policy) -
      adjustedHolderResearchSelectionScore(a, policy);
    if (Math.abs(scoreDelta) > 0.0001) return scoreDelta;
    const priorityDelta = bucketPriority(a.bucket) - bucketPriority(b.bucket);
    if (priorityDelta !== 0) return priorityDelta;
    return b.score - a.score;
  };
}

export function holderDiscoveryPriority(candidate: HolderResearchCandidate) {
  return (
    Number(candidate.discovery?.unseen24h === true) +
    2 * Number(candidate.discovery?.freshSupport === true) +
    2 * Number(candidate.discovery?.freshFlow === true)
  );
}

export function buildHolderResearchObservationPool(input: {
  candidates: HolderResearchCandidate[];
  requiredCandidates: HolderResearchCandidate[];
  policy: HolderResearchPolicy;
  limit: number;
  // Only for the pre-price pass: each book returns BOTH sides. The replay
  // and final observation pools still retain individual side identities.
  bookRotationAt?: Date;
}): HolderResearchObservationCandidate[] {
  const rankedByThesis = new Map<string, HolderResearchCandidate>();
  const rankedCandidates = [...input.candidates]
    .filter(
      (candidate) =>
        candidate.side != null &&
        !buildHolderResearchCandidateActionability(candidate, input.policy)
          .supportOnly,
    )
    .sort(compareHolderResearchCandidates(input.policy));
  for (const candidate of rankedCandidates) {
    if (!rankedByThesis.has(candidate.thesisKey)) {
      rankedByThesis.set(candidate.thesisKey, candidate);
    }
  }

  const ranked = Array.from(rankedByThesis.values());
  const rankByThesis = new Map(
    ranked.map((candidate, index) => [candidate.thesisKey, index + 1]),
  );
  const baselinePolicy = { ...input.policy, selectionClusterBonus: 0.18 };
  const baselineRanks = new Map(
    [...ranked]
      .sort(compareHolderResearchCandidates(baselinePolicy))
      .map((candidate, index) => [candidate.thesisKey, index + 1]),
  );
  const requiredByThesis = new Map<string, HolderResearchCandidate>();
  for (const candidate of input.requiredCandidates) {
    if (
      candidate.side == null ||
      buildHolderResearchCandidateActionability(candidate, input.policy)
        .supportOnly ||
      !rankByThesis.has(candidate.thesisKey)
    ) {
      continue;
    }
    requiredByThesis.set(candidate.thesisKey, candidate);
  }

  const limit = Math.max(0, Math.trunc(input.limit));
  if (limit === 0) return [];
  const selected = new Map<string, HolderResearchCandidate>(requiredByThesis);
  let fill = ranked;
  if (input.bookRotationAt && selected.size < limit) {
    const markets = new Set(
      [...selected.values()].map((c) => c.market.marketId),
    );
    const events = [...selected.values()].flatMap((c) =>
      c.market.eventId ? [c.market.eventId] : [],
    );
    const at = input.bookRotationAt.getTime();
    const directional = (c: HolderResearchCandidate) =>
      c.side != null &&
      c.direction !== "mixed" &&
      c.score >= input.policy.minScore &&
      !(Date.parse(c.cooldownUntil ?? "") > at);
    const extraBooks = [
      ...ranked.filter(directional),
      ...ranked.filter((c) => !directional(c)),
    ].filter((c) => {
      if (markets.has(c.market.marketId)) return false;
      markets.add(c.market.marketId);
      return true;
    });
    const hour = Math.floor(at / 3600000);
    const rotate = (books: HolderResearchCandidate[]) => {
      const start = books.length ? hour % books.length : 0;
      return diverseFirst(
        books.slice(start).concat(books.slice(0, start)),
        input.policy.selectionEventDiversityEnabled,
        events,
      );
    };
    fill = [
      ...rotate(extraBooks.filter(directional)),
      ...rotate(extraBooks.filter((c) => !directional(c))),
    ];
  }
  for (const candidate of fill) {
    if (selected.size >= limit) break;
    if (!selected.has(candidate.thesisKey)) {
      selected.set(candidate.thesisKey, candidate);
    }
  }

  return Array.from(selected.values())
    .map((candidate) => ({
      candidate,
      candidateRank: rankByThesis.get(candidate.thesisKey) ?? ranked.length + 1,
      selectionTelemetry: {
        version: 2 as const,
        clusterBonus: input.policy.selectionClusterBonus,
        baselineClusterBonus: 0.18 as const,
        liveRank: rankByThesis.get(candidate.thesisKey) ?? ranked.length + 1,
        baselineRank:
          baselineRanks.get(candidate.thesisKey) ?? ranked.length + 1,
        liveScore: adjustedHolderResearchSelectionScore(
          rankedByThesis.get(candidate.thesisKey) ?? candidate,
          input.policy,
        ),
        baselineScore: adjustedHolderResearchSelectionScore(
          rankedByThesis.get(candidate.thesisKey) ?? candidate,
          baselinePolicy,
        ),
        rankSnapshot: "initial_scan" as const,
        outcomeCoverage: "observed_pool_only" as const,
      },
    }))
    .sort((left, right) => left.candidateRank - right.candidateRank)
    .slice(0, limit);
}

function buildSupportOnlyEvidence(
  candidate: HolderResearchCandidate,
): HolderResearchEvidence {
  const titleByBucket: Record<HolderResearchBucket, string> = {
    followup_existing: "Previous signal context",
    sharp_minority: "Strong minority context",
    sharp_side: "Strong side context",
    sharp_split: "Split holder context",
    clean_disagreement: "Market disagreement context",
    recent_flow: "Recent flow context",
    event_bridge: "Cross-market holder context",
    concentration_risk: "Holder concentration context",
  };
  const summary =
    candidate.evidence
      .filter((evidence) => evidence.kind !== "market")
      .slice(0, 2)
      .map((evidence) => evidence.summary)
      .join(" ") ||
    `${candidate.bucket.replace(/_/g, " ")} was detected on this market/event.`;
  return {
    id: `support:${candidate.bucket}:${candidate.key}`,
    kind: candidate.bucket === "event_bridge" ? "event" : "market",
    title: titleByBucket[candidate.bucket],
    summary,
    relevance: 0.45,
  };
}

function attachSupportEvidenceToSelected(
  selected: HolderResearchCandidate[],
  candidates: HolderResearchCandidate[],
  policy: HolderResearchPolicy,
): HolderResearchCandidate[] {
  const supportCandidates = candidates
    .filter(
      (candidate) =>
        buildHolderResearchCandidateActionability(candidate, policy)
          .supportOnly,
    )
    .sort(compareHolderResearchCandidates(policy));
  if (supportCandidates.length === 0) return selected;

  return selected.map((candidate) => {
    const supportEvidence = supportCandidates
      .filter((support) => {
        if (support.key === candidate.key) return false;
        if (support.market.marketId === candidate.market.marketId) return true;
        return (
          candidate.market.eventId != null &&
          support.market.eventId === candidate.market.eventId
        );
      })
      .slice(0, 3)
      .map(buildSupportOnlyEvidence);
    if (supportEvidence.length === 0) return candidate;
    const existingIds = new Set(
      candidate.evidence.map((evidence) => evidence.id),
    );
    const appended = supportEvidence.filter(
      (evidence) => !existingIds.has(evidence.id),
    );
    if (appended.length === 0) return candidate;
    return {
      ...candidate,
      evidence: [...candidate.evidence, ...appended],
    };
  });
}

function holderResearchCandidateEventKey(
  candidate: HolderResearchCandidate,
): string | null {
  return candidate.market.eventId ?? null;
}

function canSelectWithinEventSoftCap(
  candidate: HolderResearchCandidate,
  selectedEventCounts: Map<string, number>,
  policy: HolderResearchPolicy,
): boolean {
  if (!policy.selectionEventDiversityEnabled) return true;
  const eventKey = holderResearchCandidateEventKey(candidate);
  if (!eventKey) return true;
  return (
    (selectedEventCounts.get(eventKey) ?? 0) <
    policy.selectionEventSoftCapPerEvent
  );
}

function markSelectedEvent(
  candidate: HolderResearchCandidate,
  selectedEventCounts: Map<string, number>,
): void {
  const eventKey = holderResearchCandidateEventKey(candidate);
  if (!eventKey) return;
  selectedEventCounts.set(
    eventKey,
    (selectedEventCounts.get(eventKey) ?? 0) + 1,
  );
}

export function freshHolderLead(
  c: HolderResearchCandidate,
  recent?: ReadonlySet<string>,
  cacheReads?: ReadonlyMap<string, string | null>,
) {
  if (c.hasMaterialActivitySincePublication) return true;
  if (!c.discovery?.freshSupport && !c.discovery?.freshFlow) return false;
  if (!recent?.has(c.thesisKey) || !cacheReads) return true;
  return !alreadyReviewedBuy(
    c,
    parseHolderResearchCachedDecision(cacheReads.get(c.thesisKey) ?? null),
  );
}

export function selectHolderResearchCandidates(
  candidates: HolderResearchCandidate[],
  policy: HolderResearchPolicy,
  now: Date = new Date(),
  recent?: ReadonlySet<string>,
  cacheReads?: ReadonlyMap<string, string | null>,
): HolderResearchSelectionResult {
  const maxSelected = Math.min(
    policy.maxAgentCallsPerRun,
    policy.maxCandidatesPerRun,
  );
  const selected: HolderResearchCandidate[] = [];
  const skipped: HolderResearchSelectionResult["skipped"] = [];
  const usedMarkets = new Set<string>();
  const usedKeys = new Set<string>();
  const quotaUsed = new Map<HolderResearchBucket, number>();
  const selectedEventCounts = new Map<string, number>();
  const featuresByKey = new Map(
    candidates.map((candidate) => [
      candidate.key,
      buildHolderResearchDecisionFeaturesV2(candidate, policy, now),
    ]),
  );
  const sorted = [...candidates]
    .filter((candidate) => {
      const features = featuresByKey.get(candidate.key);
      return features?.gates.publishEligible === true;
    })
    .sort(compareHolderResearchCandidates(policy));

  const isEligible = (candidate: HolderResearchCandidate): boolean => {
    if (candidate.score < policy.minScore) {
      skipped.push({ candidate, reason: "below_score" });
      return false;
    }
    if (
      candidate.cooldownUntil &&
      new Date(candidate.cooldownUntil).getTime() > now.getTime()
    ) {
      skipped.push({ candidate, reason: "cooldown" });
      return false;
    }
    // A cooled published thesis may have new outside facts before positions
    // change. Research is bounded by ordinary candidate/cache/call budgets;
    // only a verified material update can pass the commit-time contract.
    if (usedMarkets.has(candidate.market.marketId)) {
      skipped.push({ candidate, reason: "duplicate_market" });
      return false;
    }
    return true;
  };

  // Exhaust quota and diversity refill for new/materially changed candidates
  // before a cooled unchanged thesis may consume otherwise unused capacity.
  // After quotes the score sort can put the same just-reviewed side back
  // ahead of a new one. Keep it as a refill, not a veto: only the full
  // cache comparison (including news and live quantities) can skip it.
  const pending = sorted.filter(
    (c) => !isUnchangedHolderResearchPublication(c),
  );
  const defer = (c: HolderResearchCandidate) =>
    recent?.has(c.thesisKey) && !freshHolderLead(c, recent, cacheReads);
  const selectionPhases = [
    pending.filter((c) => !defer(c)),
    pending.filter(defer),
    sorted.filter(isUnchangedHolderResearchPublication),
  ];
  for (const cohort of selectionPhases) {
    const phase = diverseFirst(cohort, policy.selectionEventDiversityEnabled);
    for (const candidate of phase) {
      if (selected.length >= maxSelected) break;
      if (!isEligible(candidate)) continue;
      const quota = quotaForBucket(candidate.bucket, policy);
      const used = quotaUsed.get(candidate.bucket) ?? 0;
      if (quota <= 0 || used >= quota) {
        skipped.push({ candidate, reason: "quota" });
        continue;
      }
      if (
        !canSelectWithinEventSoftCap(candidate, selectedEventCounts, policy)
      ) {
        continue;
      }
      selected.push(candidate);
      usedKeys.add(candidate.key);
      usedMarkets.add(candidate.market.marketId);
      markSelectedEvent(candidate, selectedEventCounts);
      quotaUsed.set(candidate.bucket, used + 1);
    }

    const refillWithinEventCap = phase;
    for (const candidate of refillWithinEventCap) {
      if (selected.length >= maxSelected) break;
      if (usedKeys.has(candidate.key)) continue;
      if (quotaForBucket(candidate.bucket, policy) <= 0) {
        skipped.push({ candidate, reason: "quota" });
        continue;
      }
      if (!isEligible(candidate)) continue;
      if (
        !canSelectWithinEventSoftCap(candidate, selectedEventCounts, policy)
      ) {
        continue;
      }
      selected.push(candidate);
      usedKeys.add(candidate.key);
      usedMarkets.add(candidate.market.marketId);
      markSelectedEvent(candidate, selectedEventCounts);
    }

    const unrestrictedRefill = phase;
    for (const candidate of unrestrictedRefill) {
      if (selected.length >= maxSelected) break;
      if (usedKeys.has(candidate.key)) continue;
      if (quotaForBucket(candidate.bucket, policy) <= 0) {
        skipped.push({ candidate, reason: "quota" });
        continue;
      }
      if (!isEligible(candidate)) continue;
      selected.push(candidate);
      usedKeys.add(candidate.key);
      usedMarkets.add(candidate.market.marketId);
      markSelectedEvent(candidate, selectedEventCounts);
    }
  }

  for (const candidate of candidates) {
    if (usedKeys.has(candidate.key)) continue;
    const features = featuresByKey.get(candidate.key);
    if (features?.gates.supportOnly) {
      skipped.push({ candidate, reason: "support_only" });
      continue;
    }
    if (features && !features.gates.publishEligible) {
      skipped.push({ candidate, reason: "actionability" });
      continue;
    }
    if (candidate.score >= policy.minScore) {
      skipped.push({ candidate, reason: "quota" });
    }
  }

  return {
    selected: attachSupportEvidenceToSelected(selected, candidates, policy),
    skipped,
  };
}

export function buildHolderResearchSelectionDiagnostics(
  candidates: HolderResearchCandidate[],
  selected: HolderResearchCandidate[],
  policy: HolderResearchPolicy,
): HolderResearchSelectionDiagnostics {
  const blockedByReason: Record<string, number> = {};
  let primaryEligible = 0;
  let supportOnly = 0;
  for (const candidate of candidates) {
    const features = buildHolderResearchDecisionFeaturesV2(candidate, policy);
    if (features.gates.publishEligible) primaryEligible += 1;
    if (features.gates.supportOnly) supportOnly += 1;
    for (const blocker of features.gates.blockers) {
      blockedByReason[blocker] = (blockedByReason[blocker] ?? 0) + 1;
    }
  }

  const selectedByBucket: Record<string, number> = {};
  let expiryBoosted = 0;
  for (const candidate of selected) {
    selectedByBucket[candidate.bucket] =
      (selectedByBucket[candidate.bucket] ?? 0) + 1;
    if (
      buildHolderResearchCandidateActionability(candidate, policy).expiryBoost >
      0
    ) {
      expiryBoosted += 1;
    }
  }

  return {
    loaded: candidates.length,
    primaryEligible,
    supportOnly,
    selectedForTriage: selected.length,
    blockedByReason,
    selectedByBucket,
    expiryBoosted,
  };
}

function buildSideFromRow(
  side: HolderResearchSideKey,
  row: HolderResearchMarketRow,
): HolderResearchSide {
  const prefix = side.toLowerCase() as "yes" | "no";
  return {
    side,
    usd: toNumber(row[`${prefix}_usd`]) ?? 0,
    wallets: toInt(row[`${prefix}_wallets`]),
    openPnlUsd: null,
    sharpHolders: toInt(row[`${prefix}_sharp_holders`]),
    sharpUsd: toNumber(row[`${prefix}_sharp_usd`]) ?? 0,
    bestEdge: toNumber(row[`${prefix}_best_edge`]),
    bestZScore: toNumber(row[`${prefix}_best_z_score`]),
    bestSampleCount: toNumber(row[`${prefix}_best_sample_count`]),
    bestResolvedStakeUsd: toNumber(row[`${prefix}_best_resolved_stake_usd`]),
    bestTrades30d: toNumber(row[`${prefix}_best_trades_30d`]),
  };
}

function parseHolderRows(row: HolderResearchMarketRow): HolderResearchHolder[] {
  return parseJsonArray(row.top_holders)
    .map<HolderResearchHolder | null>((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return null;
      }
      const record = entry as Record<string, unknown>;
      const side = normalizeSide(record.side);
      const walletId = safeText(record.walletId);
      const address = safeText(record.address);
      const chain = safeText(record.chain);
      const positionUsd = toNumber(record.positionUsd);
      if (!side || !walletId || !address || !chain || positionUsd == null) {
        return null;
      }
      return {
        walletId,
        address,
        chain,
        label: safeText(record.label),
        discoveryActivity:
          record.qualifiedForDiscovery === true
            ? {
                flowLead: record.flowLead === true,
                lastSeen: toIso(safeText(record.lastSeen)),
                availableAt: toIso(safeText(record.moveAvailableAt)),
                at: toIso(safeText(record.moveAt)),
                action:
                  record.moveAction === "BUY" || record.moveAction === "SELL"
                    ? record.moveAction
                    : null,
                usd: toNumber(record.moveUsd),
                deltaShares: toNumber(record.moveShares),
                unmatchedDelta: toNumber(record.netMoveShares),
              }
            : undefined,
        identityDisplayName: safeText(record.identityDisplayName),
        identityDisplayNameSource: safeText(record.identityDisplayNameSource),
        identityProfileUrl: safeText(record.identityProfileUrl),
        side,
        positionUsd,
        positionShares: null,
        openPnlUsd: null,
        realizedPnlUsd: null,
        totalPnlUsd: null,
        avgEntryPrice: null,
        currentPrice: null,
        entryToCurrentDelta: null,
        approxReliable: null,
        approxPnlSource: null,
        positionSnapshotAt: null,
        pnl30dUsd: toNumber(record.pnl30dUsd),
        resolvedWinRateEdge30d: toNumber(record.resolvedWinRateEdge30d),
        resolvedEdgeZScore30d: toNumber(record.resolvedEdgeZScore30d),
        resolvedEdgeSampleCount30d: toNumber(record.resolvedEdgeSampleCount30d),
        resolvedStakeUsd30d: toNumber(record.resolvedStakeUsd30d),
        trades30d: toNumber(record.trades30d),
        winRate30d: toNumber(record.winRate30d),
        volume30dUsd: toNumber(record.volume30dUsd),
        walletKind: safeText(record.walletKind),
        ownerAddress: safeText(record.ownerAddress),
        walletUsdLikeBalance: toNumber(record.walletUsdLikeBalance),
        ownerUsdLikeBalance: toNumber(record.ownerUsdLikeBalance),
        mmSuspected: record.mmSuspected === true,
        marketTypeMetrics30d: null,
        marketSegmentMetrics30d: null,
        relatedOpenPositions: [],
      };
    })
    .filter((holder): holder is HolderResearchHolder => holder != null);
}

function holderMarketVolume(row: HolderResearchMarketRow) {
  const value = toNumber(row.volume_24h);
  return value == null ? null : catalogValue(row.venue, value);
}

function buildMarketMovementContext(
  row: HolderResearchMarketRow,
  yesProbability: number | null,
): HolderResearchMarketMovementContext {
  return {
    yesProbabilityNow: yesProbability,
    // Global market_change_24h is a relative return, never a probability delta.
    yesDeltaProbability24h: null,
    volume24h: holderMarketVolume(row),
    volumeChange24h: toNumber(row.volume_last_24h_change),
    volumeChangePct24h: toNumber(row.volume_last_24h_change_pct),
    liquidity: toNumber(row.liquidity),
    liquidityChange24h: toNumber(row.liquidity_change_24h),
    liquidityChangePct24h: toNumber(row.liquidity_change_pct_24h),
    openInterestChange24h: toNumber(row.open_interest_change_24h),
    openInterestChangePct24h: toNumber(row.open_interest_change_pct_24h),
    updatedAt: toIso(row.market_activity_metrics_updated_at),
    previousDecisionYesProbability: null,
    yesChangeSincePreviousDecision: null,
    previousDecisionCheckedAt: null,
  };
}

function rowToMarket(row: HolderResearchMarketRow): HolderResearchMarketInput {
  const yesProbability = calculateYesProbability(row);
  return {
    marketId: row.market_id,
    eventId: row.event_id,
    venue: row.venue,
    ...(row.secondary_positions
      ? { secondaryPositions: row.secondary_positions }
      : {}),
    ...(row.small_exposure_discovery_only === true
      ? { smallExposureDiscoveryOnly: true }
      : {}),
    marketTitle: row.market_title ?? row.market_id,
    marketSlug: safeText(row.market_slug),
    marketDescription: safeText(row.market_description),
    metadata: row.market_metadata,
    outcomes: parseMarketOutcomes(row.outcomes),
    eventTitle: row.event_title,
    eventSlug: safeText(row.event_slug),
    eventDescription: safeText(row.event_description),
    seriesKey: safeText(row.series_key),
    seriesTitle: safeText(row.series_title),
    resolutionSource: safeText(row.resolution_source),
    category: row.category,
    closeTime: toIso(row.close_time),
    expirationTime: toIso(row.expiration_time),
    yesProbability,
    volume24h: holderMarketVolume(row),
    liquidity: toNumber(row.liquidity),
    marketMovementContext: buildMarketMovementContext(row, yesProbability),
    livePriceCheck: null,
    sides: {
      YES: buildSideFromRow("YES", row),
      NO: buildSideFromRow("NO", row),
    },
    holders: parseHolderRows(row),
    recentActivityUsd: toNumber(row.recent_activity_usd) ?? 0,
    recentActivityAt: toIso(row.recent_activity_at),
    crossMarketWalletCount: toInt(row.cross_market_wallet_count),
    previousNote: null,
  };
}

type HolderResearchPositionReadSource = "legacy" | "rollup";

function buildHolderResearchPositionSourceCtes(
  source: HolderResearchPositionReadSource,
  lookbackParamSql = "$1::numeric",
): string {
  const legacyWalletSetSql =
    source === "legacy"
      ? "select wallet_id from candidate_wallets"
      : `
          select cw.wallet_id
          from candidate_wallets cw
          where not exists (
            select 1
            from wallet_position_exposure wpe
            where wpe.wallet_id = cw.wallet_id
              and wpe.open_positions_version = 1
              and wpe.as_of >= now() - (${lookbackParamSql} * interval '1 hour')
              and not exists (
                select 1
                from wallet_position_snapshots newer
                where newer.wallet_id = cw.wallet_id
                  and newer.snapshot_at > wpe.as_of
                  and newer.snapshot_at >= now() - (${lookbackParamSql} * interval '1 hour')
              )
          )
        `;
  const rollupRowsSql =
    source === "rollup"
      ? `
          select
            cw.wallet_id,
            position.venue,
            position."marketId" as market_id,
            upper(coalesce(position."outcomeSide", '')) as side,
            abs(coalesce(position."sizeUsd", 0))::numeric as position_usd,
            position.shares as position_shares,
            position."snapshotAt" as snapshot_at
            , 'rollup'::text as position_source
          from candidate_wallets cw
          join wallet_position_exposure wpe on wpe.wallet_id = cw.wallet_id
          cross join lateral jsonb_to_recordset(wpe.open_positions) as position(
            venue text,
            "marketId" text,
            "outcomeSide" text,
            shares numeric,
            "sizeUsd" numeric,
            price numeric,
            "snapshotAt" timestamptz
          )
          where wpe.open_positions_version = 1
            and wpe.as_of >= now() - (${lookbackParamSql} * interval '1 hour')
            and position."snapshotAt" >= now() - (${lookbackParamSql} * interval '1 hour')
            and not exists (
              select 1
              from wallet_position_snapshots newer
              where newer.wallet_id = cw.wallet_id
                and newer.snapshot_at > wpe.as_of
                and newer.snapshot_at >= now() - (${lookbackParamSql} * interval '1 hour')
            )
        `
      : `
          select
            null::uuid as wallet_id,
            null::text as venue,
            null::text as market_id,
            null::text as side,
            null::numeric as position_usd,
            null::numeric as position_shares,
            null::timestamptz as snapshot_at,
            null::text as position_source
          where false
        `;

  return `
      legacy_candidate_wallets as materialized (
        ${legacyWalletSetSql}
      ),
      latest_wallet_snapshots as materialized (
        select
          legacy.wallet_id,
          latest.venue,
          latest.snapshot_at
        from legacy_candidate_wallets legacy
        join lateral (
          select distinct on (ws.venue)
            ws.venue,
            ws.snapshot_at
          from wallet_position_snapshots ws
          where ws.wallet_id = legacy.wallet_id
            and ws.snapshot_at >= now() - (${lookbackParamSql} * interval '1 hour')
          order by ws.venue, ws.snapshot_at desc
        ) latest on true
      ),
      legacy_position_rows as materialized (
        select
          latest.wallet_id,
          latest.venue,
          ws.market_id,
          upper(coalesce(ws.outcome_side, '')) as side,
          abs(coalesce(ws.size_usd, 0))::numeric as position_usd,
          ws.shares as position_shares,
          ws.snapshot_at,
          'legacy'::text as position_source
        from latest_wallet_snapshots latest
        join wallet_position_snapshots ws
          on ws.wallet_id = latest.wallet_id
         and ws.venue = latest.venue
         and ws.snapshot_at = latest.snapshot_at
      ),
      rollup_position_rows as materialized (
        ${rollupRowsSql}
      ),
      source_position_rows as materialized (
        select * from legacy_position_rows
        union all
        select * from rollup_position_rows
      )
  `;
}

async function loadHolderResearchCandidateMarketsFromPositionSource(
  client: Queryable,
  policy: HolderResearchPolicy,
  positionSource: HolderResearchPositionReadSource,
  mmThresholds?: HolderResearchMmThresholds,
): Promise<HolderResearchMarketInput[]> {
  const trackableSql = buildWalletIntelTrackableMarketSql({
    marketAlias: "um",
    eventAlias: "ue",
  });
  const maxWallets = 5_000;
  const candidateWalletLimit = Math.min(
    maxWallets,
    Math.max(1_000, policy.maxCandidatePool * 25),
  );
  const mmWhaleUsd = Math.max(
    0,
    mmThresholds?.whaleUsd ?? policy.minSidePositionUsd,
  );
  const mmWhaleUsdSolana = Math.max(
    0,
    mmThresholds?.whaleUsdSolana ?? mmWhaleUsd,
  );
  const ordinaryExposureSql =
    "(coalesce(yes.usd, 0) + coalesce(no.usd, 0)) >= $9::numeric";

  const { rows } = await client.query<HolderResearchMarketRow>(
    `
      with scored_wallets as not materialized (
        select sel.wallet_id, sel.metrics_resolved_win_rate_edge_30d, sel.metrics_resolved_edge_z_score_30d,
          sel.metrics_resolved_edge_sample_count_30d, sel.metrics_resolved_stake_usd_30d, sel.metrics_trades_30d,
          sel.exposure_usd, sel.last_activity_at, sel.metrics_volume_30d, sel.metrics_pnl_30d, sel.metrics_win_rate_30d,
          sel.hedged_notional_usd, sel.hedge_ratio, sel.two_sided_markets, (
            coalesce(sel.metrics_resolved_win_rate_edge_30d, -1000) >= $3::numeric
            and coalesce(sel.metrics_resolved_edge_z_score_30d, -1000) >= $4::numeric
            and coalesce(sel.metrics_resolved_edge_sample_count_30d, -1) >= $5::integer
            and coalesce(sel.metrics_resolved_stake_usd_30d, 0) >= $6::numeric
            and coalesce(sel.metrics_trades_30d, -1) >= $7::integer
          ) as qualified_holder
        from wallet_intel_selector_snapshot sel
      ), move_hints as materialized (
        -- Look up deltas only for qualified wallets, once before the cut.
        -- This is a ranking hint: latest leg, hedge and position are checked below.
        select sel.wallet_id, (
          select recent.occurred_at from wallet_activity_events recent
          where recent.wallet_id=sel.wallet_id and recent.activity_type='delta'
            and recent.occurred_at between now()-($8::numeric * interval '1 hour') and now()
            and recent.created_at<=now() and recent.action='BUY' and recent.delta_shares>0
            and abs(recent.size_usd)>=least(2500,$2::numeric)
            and not exists (select 1 from holder_research_candidate_observations prior_scan
              where prior_scan.source_market_id=recent.market_id and prior_scan.side=recent.outcome_side
                and prior_scan.observed_at>=greatest(recent.occurred_at,recent.created_at))
          order by recent.occurred_at desc limit 1
        ) as move_at
        from scored_wallets sel where $15::boolean and sel.qualified_holder
      ), ranked_wallets as materialized (
        -- Show the planner the real ceiling even for a generic prepared
        -- plan. The outer limit keeps the configured, smaller wallet pool.
        select * from (
        select sel.* from scored_wallets sel
        left join move_hints mh on mh.wallet_id=sel.wallet_id
        where
          coalesce(sel.exposure_usd, 0) >= $2::numeric
          or coalesce(sel.metrics_volume_30d, 0) >= $2::numeric
          or coalesce(sel.metrics_pnl_30d, 0) > 0
          or coalesce(sel.metrics_trades_30d, 0) >= $7::integer
          or sel.last_activity_at >= now() - ($1::numeric * interval '1 hour')
          or sel.qualified_holder
        order by
          sel.qualified_holder desc,
          mh.move_at desc nulls last,
          case when sel.qualified_holder and sel.last_activity_at between
            now()-($8::numeric * interval '1 hour') and now()
            then sel.last_activity_at end desc nulls last,
          coalesce(sel.exposure_usd, 0) desc,
          coalesce(sel.metrics_pnl_30d, 0) desc,
          coalesce(sel.metrics_volume_30d, 0) desc,
          sel.last_activity_at desc nulls last,
          sel.wallet_id asc
        limit ${maxWallets}
        ) bounded_wallets limit $11::integer
      ),
      candidate_wallets as materialized (
        select
          w.id as wallet_id,
          w.address,
          w.chain,
          w.label,
          nullif(w.metadata #>> '{identityNames,primary,name}', '') as identity_display_name,
          nullif(w.metadata #>> '{identityNames,primary,source}', '') as identity_display_name_source,
          nullif(w.metadata #>> '{identityNames,primary,profileUrl}', '') as identity_profile_url,
          sel.metrics_volume_30d,
          sel.metrics_pnl_30d,
          sel.metrics_trades_30d,
          sel.metrics_win_rate_30d,
          sel.metrics_resolved_win_rate_edge_30d,
          sel.metrics_resolved_edge_z_score_30d,
          sel.metrics_resolved_edge_sample_count_30d,
          sel.metrics_resolved_stake_usd_30d,
          sel.exposure_usd,
          sel.hedged_notional_usd,
          sel.hedge_ratio,
          sel.two_sided_markets,
          ${buildWalletMmSuspectedSql({
            exposureUsdSql: "sel.exposure_usd",
            hedgedNotionalUsdSql: "sel.hedged_notional_usd",
            hedgeRatioSql: "sel.hedge_ratio",
            twoSidedMarketsSql: "sel.two_sided_markets",
            exposureThresholdSql: `case
              when w.chain = 'solana' then $13::numeric
              else $12::numeric
            end`,
          })} as mm_suspected
        from ranked_wallets sel
        join wallets w on w.id = sel.wallet_id
      ),
      ${buildHolderResearchPositionSourceCtes(positionSource)},
      -- Net before the floor, credential ranking and top-eight cut. Only
      -- simultaneous opposite shares of this wallet and contract offset.
      wallet_legs as (
        select src.*,
          case src.side when 'YES' then max(src.position_shares) filter(where src.side='NO') over same_snapshot
          else max(src.position_shares) filter(where src.side='YES') over same_snapshot end as opposite_shares
        from source_position_rows src
        where src.side in ('YES','NO')
        window same_snapshot as (partition by src.wallet_id, src.venue, src.market_id, src.snapshot_at)
      ),
      directional_positions as (
        select legs.*,
          case when legs.position_shares>0 and legs.opposite_shares>0
            then legs.position_usd*greatest(legs.position_shares-legs.opposite_shares,0)/legs.position_shares
            else legs.position_usd end as directional_usd
        from wallet_legs legs
      ),
      screened_positions as materialized (
        select
          position.wallet_id,
          position.venue,
          position.market_id,
          position.side,
          position.directional_usd as position_usd,
          position.position_shares,position.opposite_shares,
          position.snapshot_at,
          cw.address,
          cw.chain,
          cw.label,
          cw.identity_display_name,
          cw.identity_display_name_source,
          cw.identity_profile_url,
          cw.metrics_volume_30d,
          cw.metrics_pnl_30d,
          cw.metrics_trades_30d,
          cw.metrics_win_rate_30d,
          cw.metrics_resolved_win_rate_edge_30d,
          cw.metrics_resolved_edge_z_score_30d,
          cw.metrics_resolved_edge_sample_count_30d,
          cw.metrics_resolved_stake_usd_30d,
          cw.exposure_usd,
          cw.hedged_notional_usd,
          cw.hedge_ratio,
          cw.two_sided_markets,
          cw.mm_suspected,
          ons.wallet_kind,
          ons.owner_address,
          ons.wallet_usd_like_balance,
          ons.owner_usd_like_balance
        from directional_positions position
        join candidate_wallets cw on cw.wallet_id = position.wallet_id
        left join wallet_onchain_state ons on ons.wallet_id=cw.wallet_id
        join unified_markets um on um.id = position.market_id
        left join unified_events ue on ue.id = um.event_id
        where ${trackableSql}
          and position.side in ('YES', 'NO')
          and position.directional_usd > 0 and position.directional_usd >= least(2500, $2::numeric)
      ),
      -- Keep the original floor for every discovery, ranking and publication path.
      open_positions as materialized (
        select * from screened_positions where position_usd >= $2::numeric
      ),
      secondary_qualified as materialized (
        select * from screened_positions
        where position_usd < $2::numeric and position_shares > 0
          and coalesce(opposite_shares,0) = 0
          and snapshot_at between now() - ($1::numeric * interval '1 hour') and now()
          and not coalesce(mm_suspected,false)
          and metrics_resolved_win_rate_edge_30d >= $3::numeric
          and metrics_resolved_edge_z_score_30d >= $4::numeric
          and metrics_resolved_edge_sample_count_30d >= $5::integer
          and coalesce(metrics_resolved_stake_usd_30d,0) >= $6::numeric
          and metrics_trades_30d >= $7::integer
      ),
      watch_moves as (
        select distinct on (sq.market_id,sq.side) sq.market_id,sq.side,
          jsonb_build_object('at',leg.occurred_at,'usd',abs(leg.size_usd),
            'shares',leg.delta_shares,'positionUsd',sq.position_usd,
            'meanStake',sq.metrics_resolved_stake_usd_30d/nullif(sq.metrics_resolved_edge_sample_count_30d,0),
            'edge',sq.metrics_resolved_win_rate_edge_30d,'samples',sq.metrics_resolved_edge_sample_count_30d,
            'zScore',sq.metrics_resolved_edge_z_score_30d,'pnl30dUsd',sq.metrics_pnl_30d,
            'positionShares',sq.position_shares) as watch_move
        from secondary_qualified sq
        join wallet_activity_events leg on leg.wallet_id=sq.wallet_id and leg.venue=sq.venue
          and leg.market_id=sq.market_id and leg.outcome_side=sq.side
          and leg.activity_type='delta' and leg.occurred_at=sq.snapshot_at
        where $15::boolean and $18::boolean and sq.venue='polymarket' and leg.action='BUY'
          and leg.occurred_at>=now()-($8::numeric * interval '1 hour') and leg.created_at<=now()
          and leg.delta_shares>0 and leg.delta_shares<=sq.position_shares
          and abs(leg.size_usd)>=greatest(2500,sq.position_usd*$16::numeric)
          and sq.metrics_pnl_30d>0 and sq.metrics_resolved_stake_usd_30d>0
          and sq.position_usd*sq.metrics_resolved_edge_sample_count_30d>=sq.metrics_resolved_stake_usd_30d
          and not exists (select 1 from holder_research_candidate_observations seen
            where seen.source_market_id=sq.market_id and seen.side=sq.side
              and seen.observed_at>=greatest(leg.occurred_at,leg.created_at))
        order by sq.market_id,sq.side,leg.occurred_at desc,abs(leg.size_usd) desc,sq.wallet_id
      ),
      secondary_sides as (
        select market_id, side, count(distinct wallet_id) as wallet_count,
          sum(position_usd) as directional_value, sum(position_shares) as share_count,
          min(snapshot_at) as oldest_at
        from secondary_qualified
        group by market_id, side
      ),
      secondary_totals as (
        select market_id, bool_or(watch_move is not null) as has_watch,
          jsonb_object_agg(side, jsonb_strip_nulls(jsonb_build_object(
          'wallets',wallet_count,'usd',directional_value,'shares',share_count,'oldestAt',oldest_at,'watch',watch_move
        ))) as secondary_positions
        from secondary_sides left join watch_moves using(market_id,side) group by market_id
      ),
      candidate_markets as materialized (
        select distinct market_id, venue
        from open_positions
      ),
      side_agg as (
        select
          market_id,
          side,
          sum(position_usd) as usd,
          count(distinct wallet_id) as wallets,
          count(*) filter (
            where position_usd >= $2::numeric
              and not coalesce(mm_suspected, false)
              and coalesce(metrics_resolved_win_rate_edge_30d, -1000) >= $3::numeric
              and coalesce(metrics_resolved_edge_z_score_30d, -1000) >= $4::numeric
              and coalesce(metrics_resolved_edge_sample_count_30d, -1) >= $5::integer
              and coalesce(metrics_resolved_stake_usd_30d, 0) >= $6::numeric
              and coalesce(metrics_trades_30d, -1) >= $7::integer
          ) as sharp_holders,
          sum(position_usd) filter (
            where position_usd >= $2::numeric
              and not coalesce(mm_suspected, false)
              and coalesce(metrics_resolved_win_rate_edge_30d, -1000) >= $3::numeric
              and coalesce(metrics_resolved_edge_z_score_30d, -1000) >= $4::numeric
              and coalesce(metrics_resolved_edge_sample_count_30d, -1) >= $5::integer
              and coalesce(metrics_resolved_stake_usd_30d, 0) >= $6::numeric
              and coalesce(metrics_trades_30d, -1) >= $7::integer
          ) as sharp_usd
        from open_positions
        group by market_id, side
      ),
      ranked_side_credentials as (
        select
          op.wallet_id, op.venue, op.position_shares,op.opposite_shares,op.snapshot_at,op.position_usd,
          op.market_id,
          op.side,
          op.metrics_resolved_win_rate_edge_30d as best_edge,
          op.metrics_resolved_edge_z_score_30d as best_z_score,
          op.metrics_resolved_edge_sample_count_30d as best_sample_count,
          op.metrics_resolved_stake_usd_30d as best_resolved_stake_usd,
          op.metrics_trades_30d as best_trades_30d,
          row_number() over (
            partition by op.market_id, op.side
            order by
              op.metrics_resolved_win_rate_edge_30d desc,
              op.metrics_resolved_edge_z_score_30d desc,
              op.metrics_resolved_edge_sample_count_30d desc,
              op.position_usd desc,
              op.wallet_id asc
          ) as credential_rank
        from open_positions op
        where op.position_usd >= $2::numeric
          and not coalesce(op.mm_suspected, false)
          and coalesce(op.metrics_resolved_win_rate_edge_30d, -1000) >= $3::numeric
          and coalesce(op.metrics_resolved_edge_z_score_30d, -1000) >= $4::numeric
          and coalesce(op.metrics_resolved_edge_sample_count_30d, -1) >= $5::integer
          and coalesce(op.metrics_resolved_stake_usd_30d, 0) >= $6::numeric
          and coalesce(op.metrics_trades_30d, -1) >= $7::integer
      ),
      side_credentials as (
        select *
        from ranked_side_credentials
        where credential_rank = 1
      ),
      recent_activity as materialized (
        select
          wa.market_id,
          sum(abs(coalesce(wa.size_usd, 0))) as recent_activity_usd,
          max(wa.occurred_at) as recent_activity_at
        from candidate_markets cm
        join wallet_activity_events wa
          on wa.market_id = cm.market_id
         and wa.venue = cm.venue
        where wa.occurred_at >= now() - ($8::numeric * interval '1 hour')
          and wa.activity_type in ('delta', 'trade')
        group by wa.market_id
      ),
      event_wallet_market_counts as (
        select
          um.event_id,
          op.wallet_id,
          count(distinct op.market_id) as market_count
        from open_positions op
        join unified_markets um on um.id = op.market_id
        group by um.event_id, op.wallet_id
      ),
      event_bridge as materialized (
        select
          event_id,
          count(*) filter (where market_count >= 2) as cross_market_wallet_count
        from event_wallet_market_counts
        group by event_id
      ),
      -- Only indexed probes for already qualified open positions. A later
      -- reduction or neutral observation cancels an earlier increase.
      sharp_activity as materialized (
        select distinct on (sc.market_id, sc.side, sc.wallet_id)
          sc.market_id, sc.side, sc.wallet_id, sc.venue, seen.observed_at as last_seen,
          sc.position_usd, sc.position_shares, sc.snapshot_at, sc.opposite_shares,
          sc.best_sample_count, sc.best_resolved_stake_usd,
          movement.occurred_at as move_at, movement.created_at as move_available_at,
          movement.move_action, movement.move_usd,movement.move_shares,movement.net_move_shares,
          coalesce(movement.move_action = 'BUY' and movement.move_usd >= $14::numeric
            and (seen.observed_at is null or greatest(movement.occurred_at, movement.created_at) > seen.observed_at), false) as fresh_support
        from ranked_side_credentials sc
        left join lateral (
          select o.observed_at from holder_research_candidate_observations o
          where o.source_market_id = sc.market_id and o.side = sc.side
            and o.observed_at >= now() - interval '24 hours' and o.observed_at < now()
          order by o.observed_at desc limit 1
        ) seen on true
        left join lateral (
          select wa.occurred_at, wa.created_at, abs(wa.size_usd) as gross_move_usd,
            case when wa.action='BUY' then abs(wa.delta_shares) when wa.action='SELL' then -abs(wa.delta_shares) end as move_shares,
            case when wa.action = 'BUY' and wa.delta_shares > 0 then 'BUY'
                 when wa.action = 'SELL' then 'SELL' end as move_action
          from wallet_activity_events wa
          where wa.wallet_id = sc.wallet_id and wa.market_id = sc.market_id
            and wa.outcome_side = sc.side and wa.venue = sc.venue
            and wa.activity_type = 'delta'
            and wa.occurred_at >= now() - ($8::numeric * interval '1 hour')
            and wa.occurred_at <= now() and wa.created_at <= now()
          order by wa.occurred_at desc, wa.created_at desc, wa.id desc limit 1
        ) leg on true
        left join lateral (
          select case when wa.action='BUY' then abs(wa.delta_shares) when wa.action='SELL' then -abs(wa.delta_shares) end as counter_shares
          from wallet_activity_events wa
          where sc.opposite_shares>0 and sc.snapshot_at=leg.occurred_at
            and wa.wallet_id=sc.wallet_id and wa.market_id=sc.market_id and wa.venue=sc.venue
            and wa.outcome_side=case when sc.side='YES' then 'NO' else 'YES' end
            and wa.activity_type='delta' and wa.occurred_at=leg.occurred_at and wa.created_at<=now()
          order by wa.created_at desc, wa.id desc limit 1
        ) counter_leg on true
        cross join lateral (
          select case when counter_leg.counter_shares is not null and leg.move_shares is not null
            then sc.position_shares-sc.opposite_shares-greatest(0,sc.position_shares-leg.move_shares-(sc.opposite_shares-counter_leg.counter_shares))
          end as net_move_shares
        ) movement_delta
        cross join lateral (
          select leg.*, movement_delta.net_move_shares, case
            when sc.opposite_shares>0 and leg.move_action='BUY' then
              case when movement_delta.net_move_shares>0 then
                leg.gross_move_usd*least(leg.move_shares,movement_delta.net_move_shares)/nullif(leg.move_shares,0) end
            else leg.gross_move_usd end as move_usd
        ) movement
      ),
      -- Second discovery path, BEFORE the exposure cut. Reuse the indexed
      -- latest delta per qualified wallet; do not scan the activity table
      -- again or count both legs, old observations, or mark-only changes.
      flow_movers as materialized (
        select sa.market_id,sa.side,sa.wallet_id,
          (sa.best_resolved_stake_usd > 0 and sa.best_sample_count > 0
            and least(sa.position_usd,origin_row.entry_mark) * sa.best_sample_count >= 2 * sa.best_resolved_stake_usd)
          or (count(*) over side_flow >= 2 and sum(sa.move_usd) over side_flow >= $14::numeric)
          as flow_lead
        from sharp_activity sa
        left join lateral (
          select abs(original_leg.size_usd) as entry_mark
          from wallet_position_snapshots original_leg
          where sa.move_at<sa.snapshot_at and original_leg.wallet_id=sa.wallet_id
            and original_leg.venue=sa.venue and original_leg.market_id=sa.market_id
            and original_leg.outcome_side=sa.side and original_leg.snapshot_at=sa.move_at
            and original_leg.shares=sa.position_shares
          limit 1
        ) origin_row on true
        where $15::boolean and sa.move_action='BUY' and sa.move_shares>0
          and sa.move_shares<=sa.position_shares and sa.move_usd>0
          and sa.move_usd>=sa.position_usd*$16::numeric
          and coalesce(sa.opposite_shares,0)=0
          -- If a refreshed mark arrives before the ballot, the most recent
          -- delta can still be new. Require the exact original quantity and
          -- no offset at BOTH clocks; never revive a sold or resized leg.
          and sa.snapshot_at<=now() and (sa.move_at=sa.snapshot_at or (
            sa.move_at<sa.snapshot_at
            and sa.move_at>=now()-least($8::numeric, $17::numeric)*interval '1 hour'
            and origin_row.entry_mark >= $2::numeric
            and sa.move_usd>=origin_row.entry_mark*$16::numeric
            and not exists (select 1 from wallet_position_snapshots opposite_leg
              where opposite_leg.wallet_id=sa.wallet_id and opposite_leg.venue=sa.venue
                and opposite_leg.market_id=sa.market_id
                and opposite_leg.outcome_side=case sa.side when 'YES' then 'NO' else 'YES' end
                and opposite_leg.snapshot_at=sa.move_at and opposite_leg.shares>0)
          ))
          and (sa.last_seen is null or greatest(sa.move_at,sa.move_available_at)>sa.last_seen)
        window side_flow as (partition by sa.market_id,sa.side,sa.move_at)
      ),
      ranked_holders as (
        select
          op.*,
          fm.flow_lead,
          sa.wallet_id is not null as qualified_for_discovery,
          sa.last_seen, sa.move_at, sa.move_available_at, sa.move_action, sa.move_usd, sa.move_shares,sa.net_move_shares, sa.fresh_support,
          row_number() over (
            partition by op.market_id
            order by
              sa.fresh_support desc nulls last, coalesce(fm.flow_lead,false) desc,
              (
                op.position_usd >= $2::numeric
                and not coalesce(op.mm_suspected, false)
                and coalesce(op.metrics_resolved_win_rate_edge_30d, -1000) >= $3::numeric
                and coalesce(op.metrics_resolved_edge_z_score_30d, -1000) >= $4::numeric
                and coalesce(op.metrics_resolved_edge_sample_count_30d, -1) >= $5::integer
                and coalesce(op.metrics_resolved_stake_usd_30d, 0) >= $6::numeric
                and coalesce(op.metrics_trades_30d, -1) >= $7::integer
              ) desc,
              op.position_usd desc
          ) as holder_rank
        from open_positions op
        left join sharp_activity sa on sa.market_id=op.market_id and sa.side=op.side and sa.wallet_id=op.wallet_id
        left join flow_movers fm on fm.market_id=op.market_id and fm.side=op.side and fm.wallet_id=op.wallet_id
      ),
      top_holders as (
        select
          market_id,
          bool_or(coalesce(fresh_support,false)) as has_fresh_support,
          bool_or(qualified_for_discovery and last_seen is null) as has_unseen_side,
          bool_or(coalesce(flow_lead,false)) filter(where holder_rank<=8) as has_flow_lead,
          max(move_usd) filter(where fresh_support and side='YES') as fresh_yes_usd,
          max(move_usd) filter(where fresh_support and side='NO') as fresh_no_usd,
          jsonb_agg(
            jsonb_build_object(
              'qualifiedForDiscovery', qualified_for_discovery,
              'flowLead', flow_lead,
              'moveAvailableAt', move_available_at,
              'lastSeen', last_seen, 'moveAt', move_at, 'moveAction', move_action, 'moveUsd', move_usd,'moveShares',move_shares,'netMoveShares',net_move_shares,
              'walletId', wallet_id,
              'address', address,
              'chain', chain,
              'label', label,
              'identityDisplayName', identity_display_name,
              'identityDisplayNameSource', identity_display_name_source,
              'identityProfileUrl', identity_profile_url,
              'side', side,
              'positionUsd', position_usd,
              'volume30dUsd', metrics_volume_30d,
              'pnl30dUsd', metrics_pnl_30d,
              'trades30d', metrics_trades_30d,
              'winRate30d', metrics_win_rate_30d,
              'resolvedWinRateEdge30d', metrics_resolved_win_rate_edge_30d,
              'resolvedEdgeZScore30d', metrics_resolved_edge_z_score_30d,
              'resolvedEdgeSampleCount30d', metrics_resolved_edge_sample_count_30d,
              'resolvedStakeUsd30d', metrics_resolved_stake_usd_30d,
              'walletKind', wallet_kind,
              'ownerAddress', owner_address,
              'walletUsdLikeBalance', wallet_usd_like_balance,
              'ownerUsdLikeBalance', owner_usd_like_balance,
              'mmSuspected', mm_suspected
            )
            order by holder_rank asc
          ) filter (where holder_rank <= 8) as top_holders,
          max(position_usd) as largest_holder_usd
        from ranked_holders
        group by market_id
      )
      select
        um.id as market_id,
        not (${ordinaryExposureSql}) as small_exposure_discovery_only,
        um.event_id,
        um.venue,
        um.title as market_title,
        um.slug as market_slug,
        um.description as market_description,
        um.metadata as market_metadata,
        um.outcomes,
        ue.title as event_title,
        ue.slug as event_slug,
        ue.description as event_description,
        ue.series_key,
        ue.series_title,
        nullif(
          coalesce(
            nullif(um.metadata->>'resolutionSource', ''),
            nullif(ue.metadata->>'resolutionSource', '')
          ),
          ''
        ) as resolution_source,
        coalesce(um.category, ue.category) as category,
        um.close_time,
        um.expiration_time,
        um.best_bid,
        um.best_ask,
        um.last_price,
        um.volume_24h,
        um.liquidity,
        mc.change_24h as market_change_24h,
        mam.volume_last_24h_change,
        mam.volume_last_24h_change_pct,
        mam.liquidity_change_24h,
        mam.liquidity_change_pct_24h,
        mam.open_interest_change_24h,
        mam.open_interest_change_pct_24h,
        mam.updated_at as market_activity_metrics_updated_at,
        coalesce(yes.usd, 0) as yes_usd,
        coalesce(no.usd, 0) as no_usd,
        coalesce(yes.wallets, 0) as yes_wallets,
        coalesce(no.wallets, 0) as no_wallets,
        coalesce(yes.sharp_holders, 0) as yes_sharp_holders,
        coalesce(no.sharp_holders, 0) as no_sharp_holders,
        coalesce(yes.sharp_usd, 0) as yes_sharp_usd,
        coalesce(no.sharp_usd, 0) as no_sharp_usd,
        yes_credential.best_edge as yes_best_edge,
        no_credential.best_edge as no_best_edge,
        yes_credential.best_z_score as yes_best_z_score,
        no_credential.best_z_score as no_best_z_score,
        yes_credential.best_sample_count as yes_best_sample_count,
        no_credential.best_sample_count as no_best_sample_count,
        yes_credential.best_resolved_stake_usd as yes_best_resolved_stake_usd,
        no_credential.best_resolved_stake_usd as no_best_resolved_stake_usd,
        yes_credential.best_trades_30d as yes_best_trades_30d,
        no_credential.best_trades_30d as no_best_trades_30d,
        th.largest_holder_usd,
        coalesce(ra.recent_activity_usd, 0) as recent_activity_usd,
        ra.recent_activity_at,
        coalesce(eb.cross_market_wallet_count, 0) as cross_market_wallet_count,
        st.secondary_positions,
        coalesce(th.top_holders, '[]'::jsonb) as top_holders
      from unified_markets um
      left join unified_events ue on ue.id = um.event_id
      join (top_holders th full join secondary_totals st on st.market_id=th.market_id)
        on coalesce(th.market_id,st.market_id)=um.id
      left join side_agg yes on yes.market_id = um.id and yes.side = 'YES'
      left join side_agg no on no.market_id = um.id and no.side = 'NO'
      left join side_credentials yes_credential
        on yes_credential.market_id = um.id and yes_credential.side = 'YES'
      left join side_credentials no_credential
        on no_credential.market_id = um.id and no_credential.side = 'NO'
      left join recent_activity ra on ra.market_id = um.id
      left join event_bridge eb on eb.event_id = um.event_id
      left join unified_market_change_24h mc
        on mc.market_id = um.id
       and (
         mc.calculation_version = 2
         or (
           mc.calculation_version = 1
           and not exists (
             select 1
             from unified_market_change_24h v2_cache
             where v2_cache.calculation_version = 2
               and v2_cache.change_24h is not null
           )
         )
       )
      left join unified_market_activity_metrics_24h mam on mam.market_id = um.id
      where ${trackableSql}
        and ((${ordinaryExposureSql}) or ($15::boolean and (
          st.has_watch or th.has_flow_lead or
          th.fresh_yes_usd >= greatest($14::numeric, coalesce(yes.usd,0)*$16::numeric) or
          th.fresh_no_usd >= greatest($14::numeric, coalesce(no.usd,0)*$16::numeric)
        )))
      order by
        -- Prioritize credible leads before LIMIT, not just gross exposure.
        -- This is a coarse ranking hint only: the exact category/side gates
        -- and the final post-quote comparison remain authoritative.
        (coalesce(yes.sharp_holders,0)+coalesce(no.sharp_holders,0)>0 or coalesce(st.has_watch,false)) desc,
        coalesce(th.has_fresh_support,false) desc,
        coalesce(th.has_flow_lead,false) desc,
        coalesce(st.has_watch,false) desc,
        coalesce(coalesce(um.close_time,um.expiration_time) between now() and now()+($19::numeric * interval '1 hour'),false) desc,
        coalesce(th.has_unseen_side,false) desc,
        greatest(th.fresh_yes_usd,th.fresh_no_usd) desc nulls last,
        (coalesce(yes.sharp_holders, 0) + coalesce(no.sharp_holders, 0)) desc,
        (coalesce(yes.usd, 0) + coalesce(no.usd, 0)) desc, um.id
      limit $10::integer
    `,
    [
      policy.candidateLookbackHours,
      policy.minHolderPositionUsd,
      policy.minResolvedWinRateEdge30d,
      policy.minResolvedEdgeZScore30d,
      policy.minResolvedEdgeSampleCount30d,
      policy.minResolvedStakeUsd30d,
      policy.minTrades30d,
      policy.activityLookbackHours,
      Math.min(policy.minSidePositionUsd, policy.minMinorityUsd),
      policy.maxCandidatePool,
      candidateWalletLimit,
      mmWhaleUsd,
      mmWhaleUsdSolana,
      policy.minMeaningfulHolderUsdDelta,
      policy.jevPreTriageEnabled && policy.triageEnabled,
      policy.minMeaningfulHolderPctDelta,
      Math.max(1, policy.contextCooldownHours),
      policy.pipelineV2Mode !== "off" && !policy.dryRun,
      Math.max(
        policy.maxPublishHorizonHours,
        ...Object.values(policy.maxPublishHorizonHoursByCategory ?? {}),
      ),
    ],
  );

  const baselines = await loadHolderResearchPriceBaselines(
    client,
    rows.map((row) => row.market_id),
  );
  const now = new Date();
  return rows.map((row) =>
    applyMarketPriceMovement(
      rowToMarket(row),
      baselines.get(row.market_id) ?? null,
      now,
    ),
  );
}

function applyMarketPriceMovement(
  market: HolderResearchMarketInput,
  baseline: HolderResearchPriceBaseline | null,
  now: Date,
): HolderResearchMarketInput {
  const priceMovement = buildHolderResearchPriceMovement({
    baseline,
    yesProbabilityNow: market.yesProbability,
    now,
  });
  const previousYes =
    market.marketMovementContext.previousDecisionYesProbability;
  return {
    ...market,
    marketMovementContext: {
      ...market.marketMovementContext,
      priceBaseline: baseline,
      priceMovement,
      yesProbabilityNow: market.yesProbability,
      yesDeltaProbability24h: priceMovement.yesDeltaProbability24h,
      yesChangeSincePreviousDecision:
        previousYes != null && market.yesProbability != null
          ? market.yesProbability - previousYes
          : null,
    },
  };
}

function holderResearchMarketResultIdentity(
  market: HolderResearchMarketInput,
): string {
  return `${market.marketId}:${market.holders
    .map((holder) => `${holder.walletId}:${holder.side}:${holder.positionUsd}`)
    .join("|")}`;
}

export async function loadHolderResearchCandidateMarkets(
  client: Queryable,
  policy: HolderResearchPolicy,
  mmThresholds?: HolderResearchMmThresholds,
): Promise<HolderResearchMarketInput[]> {
  if (policy.holderResearchPositionSource === "rollup") {
    return loadHolderResearchCandidateMarketsFromPositionSource(
      client,
      policy,
      "rollup",
      mmThresholds,
    );
  }

  const legacy = await loadHolderResearchCandidateMarketsFromPositionSource(
    client,
    policy,
    "legacy",
    mmThresholds,
  );
  if (policy.holderResearchPositionSource !== "shadow") return legacy;

  try {
    const rollup = await loadHolderResearchCandidateMarketsFromPositionSource(
      client,
      policy,
      "rollup",
      mmThresholds,
    );
    const legacyIdentities = legacy.map(holderResearchMarketResultIdentity);
    const rollupIdentities = rollup.map(holderResearchMarketResultIdentity);
    const membershipMatches =
      legacy.length === rollup.length &&
      legacy.every((market, index) =>
        holderResearchMarketResultIdentity(market).startsWith(
          `${rollup[index]?.marketId ?? "__missing__"}:`,
        ),
      );
    console.info("[holder-research] position rollup shadow comparison", {
      legacyMarkets: legacy.length,
      rollupMarkets: rollup.length,
      membershipMatches,
      exactMatches:
        JSON.stringify(legacyIdentities) === JSON.stringify(rollupIdentities),
    });
  } catch (error) {
    console.warn("[holder-research] position rollup shadow skipped", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return legacy;
}

export async function attachHolderResearchCandidateHistory(
  client: Queryable,
  candidates: HolderResearchCandidate[],
  policy: HolderResearchPolicy,
  now: Date = new Date(),
): Promise<HolderResearchCandidate[]> {
  const marketIds = Array.from(
    new Set(candidates.map((candidate) => candidate.market.marketId)),
  );
  if (marketIds.length === 0) return candidates;

  const { rows } = await client.query<{
    market_id: string;
    side: HolderResearchSideKey;
    note_id: string;
    title: string;
    description: string | null;
    external_research: unknown;
    created_at: Date | string;
    input_digest: string | null;
    decision_snapshot: unknown;
    wallet_targets: unknown;
  }>(
    `
      select distinct on (
        t.target_id,
        upper(coalesce(n.lineage->>'side', t.target_meta->>'side'))
      )
        t.target_id as market_id,
        upper(coalesce(n.lineage->>'side', t.target_meta->>'side')) as side,
        n.id as note_id,
        n.title,
        n.description,
        n.model_meta->'external_research' as external_research,
        n.created_at,
        n.lineage->>'input_digest' as input_digest,
        n.lineage->'decision_snapshot' as decision_snapshot,
        coalesce(wallet_targets.targets, '[]'::jsonb) as wallet_targets
      from ai_note_targets t
      join ai_notes n on n.id = t.note_id
      left join lateral (
        select jsonb_agg(
          jsonb_build_object(
            'walletId', wt.target_id,
            'side', wt.target_meta->>'side'
          )
          order by wt.target_rank asc, wt.target_id asc
        ) as targets
        from ai_note_targets wt
        where wt.note_id = n.id
          and wt.target_kind = 'wallet'
      ) wallet_targets on true
      where t.target_kind = 'market'
        and t.target_id = any($1::text[])
        and n.note_type = 'signal'
        and n.producer_type = 'holder_research'
        and n.status in ('active', 'superseded')
        and upper(coalesce(n.lineage->>'side', t.target_meta->>'side')) in ('YES', 'NO')
      order by
        t.target_id,
        upper(coalesce(n.lineage->>'side', t.target_meta->>'side')),
        n.created_at desc
    `,
    [marketIds],
  );

  const byThesis = new Map(
    rows.map((row) => [
      buildHolderResearchThesisKey(row.market_id, row.side),
      {
        noteId: row.note_id,
        title: row.title,
        summary: row.description ?? null,
        externalResearch: parseHolderResearchExternalResearchV2(
          row.external_research,
        ),
        createdAt: toIso(row.created_at) ?? now.toISOString(),
        inputDigest: row.input_digest,
        cooldownUntil: null,
        decisionSnapshot: parseDecisionSnapshot(row.decision_snapshot),
        walletTargets: parsePreviousNoteWalletTargets(row.wallet_targets),
      } satisfies HolderResearchPreviousNote,
    ]),
  );

  return candidates.map((candidate) => {
    const previousNote = byThesis.get(candidate.thesisKey) ?? null;
    if (!previousNote) return candidate;
    const previousAt = new Date(previousNote.createdAt).getTime();
    const cooldownUntil =
      Number.isFinite(previousAt) &&
      now.getTime() - previousAt < policy.noteCooldownHours * 60 * 60 * 1_000
        ? new Date(
            previousAt + policy.noteCooldownHours * 60 * 60 * 1_000,
          ).toISOString()
        : null;
    return {
      ...candidate,
      market: {
        ...candidate.market,
        previousNote: {
          ...previousNote,
          cooldownUntil,
        },
      },
    };
  });
}

export function applyHolderResearchCooldowns(
  candidates: HolderResearchCandidate[],
  policy: HolderResearchPolicy,
): HolderResearchCandidate[] {
  return candidates.map((candidate) => {
    const previous = candidate.market.previousNote;
    if (!previous) return candidate;
    const snapshot = buildHolderResearchDecisionSnapshot(candidate, policy);
    const meaningfulDeltaReasons = previous.decisionSnapshot
      ? researchUpdateDeltaReasons(
          diffHolderResearchDecisionSnapshots(
            previous.decisionSnapshot,
            snapshot,
            policy,
            previous.createdAt,
          ),
        )
      : ["legacy_note_without_snapshot"];
    return {
      ...candidate,
      cooldownUntil: previous.cooldownUntil,
      meaningfulDeltaReasons,
      unchangedPublicationQuantities:
        previous.decisionSnapshot != null &&
        compareObservedQuantities(
          previous.decisionSnapshot,
          snapshot,
          policy,
        ) === "same",
      hasMaterialActivitySincePublication: candidate.market.holders.some(
        (h) => {
          const activity = h.discoveryActivity;
          return (
            h.side === candidate.side &&
            !!activity?.action &&
            activity.usd != null &&
            activity.usd >= policy.minMeaningfulHolderUsdDelta &&
            Date.parse(activity.at ?? "") > Date.parse(previous.createdAt)
          );
        },
      ),
    };
  });
}

export async function loadHolderResearchCandidates(
  client: Queryable,
  policy: HolderResearchPolicy,
  mmThresholds?: HolderResearchMmThresholds,
): Promise<HolderResearchCandidate[]> {
  const markets = await loadHolderResearchCandidateMarkets(
    client,
    policy,
    mmThresholds,
  );
  const candidates = markets.flatMap((market) =>
    buildHolderResearchCandidatesFromMarket(market, policy).map(
      (candidate) => ({
        ...candidate,
        discovery: holderDiscovery(candidate, policy),
      }),
    ),
  );
  return applyHolderResearchCooldowns(
    await attachHolderResearchCandidateHistory(client, candidates, policy),
    policy,
  );
}

type HolderResearchFirstObservedActivityRow = {
  wallet_id: string;
  market_id: string;
  outcome_side: HolderResearchSideKey;
  first_activity_at: Date | string | null;
  latest_activity_at: Date | string | null;
};

export async function enrichHolderResearchFirstObservedActivity(
  client: Queryable,
  candidates: HolderResearchCandidate[],
  policy: HolderResearchPolicy,
  observedAt: Date = new Date(),
): Promise<HolderResearchCandidate[]> {
  if (candidates.length === 0) return candidates;

  const pairByKey = new Map<
    string,
    { marketId: string; outcomeSide: HolderResearchSideKey; walletId: string }
  >();
  for (const candidate of candidates) {
    if (!candidate.side) continue;
    for (const holder of candidate.market.holders) {
      if (
        holder.side !== candidate.side ||
        !isSharpHolder(holder, policy) ||
        holder.positionUsd <= 0
      ) {
        continue;
      }
      const key = `${holder.walletId}:${candidate.market.marketId}:${holder.side}`;
      pairByKey.set(key, {
        walletId: holder.walletId,
        marketId: candidate.market.marketId,
        outcomeSide: holder.side,
      });
    }
  }
  const pairs = Array.from(pairByKey.values());
  if (pairs.length === 0) return candidates;

  const { rows } = await client.query<HolderResearchFirstObservedActivityRow>(
    `
      with requested_pairs as materialized (
        select wallet_id, market_id, outcome_side
        from unnest($1::uuid[], $2::text[], $3::text[])
          as requested(wallet_id, market_id, outcome_side)
      )
      select
        requested.wallet_id::text as wallet_id,
        requested.market_id,
        requested.outcome_side,
        min(coalesce(activity.last_occurred_at, activity.hour_bucket))
          as first_activity_at,
        case
          when max(coalesce(activity.last_occurred_at, activity.hour_bucket))
            filter (where activity.last_change_action in ('OPENED', 'INCREASED'))
            > coalesce(
              max(coalesce(activity.last_occurred_at, activity.hour_bucket))
                filter (where activity.last_change_action is null
                  or activity.last_change_action not in ('OPENED', 'INCREASED')),
              '-infinity'::timestamptz
            )
          then max(coalesce(activity.last_occurred_at, activity.hour_bucket))
            filter (where activity.last_change_action in ('OPENED', 'INCREASED'))
          else null
        end as latest_activity_at
      from requested_pairs requested
      join wallet_activity_hourly activity
        on activity.wallet_id = requested.wallet_id
       and activity.market_id = requested.market_id
       and activity.outcome_side = requested.outcome_side
      where activity.activity_type in ('delta', 'trade')
        and activity.hour_bucket >= $4::timestamptz - interval '30 days'
        and activity.hour_bucket <= $4::timestamptz
      group by
        requested.wallet_id,
        requested.market_id,
        requested.outcome_side
    `,
    [
      pairs.map((pair) => pair.walletId),
      pairs.map((pair) => pair.marketId),
      pairs.map((pair) => pair.outcomeSide),
      observedAt.toISOString(),
    ],
  );
  const activityByPair = new Map(
    rows.map(
      (row) =>
        [
          `${row.wallet_id}:${row.market_id}:${row.outcome_side}`,
          {
            first: toIso(row.first_activity_at),
            latest: toIso(row.latest_activity_at),
          },
        ] as const,
    ),
  );

  return candidates.map((candidate) => {
    if (!candidate.side) return candidate;
    const holders = candidate.market.holders.map((holder) => {
      const activity = activityByPair.get(
        `${holder.walletId}:${candidate.market.marketId}:${holder.side}`,
      );
      return {
        ...holder,
        firstObservedActivityAt: activity?.first ?? null,
        latestSupportingActivityAt: activity?.latest ?? null,
      };
    });
    const sideActivity = holders
      .filter(
        (holder) =>
          holder.side === candidate.side &&
          holder.positionUsd > 0 &&
          isSharpHolder(holder, policy),
      )
      .map((holder) => ({
        first: holder.firstObservedActivityAt,
        latest: holder.latestSupportingActivityAt,
      }));
    const firstObservedActivityAt = sideActivity
      .map((value) => value.first)
      .filter((value): value is string => value != null)
      .sort()[0];
    const latestSharpSideActivityAt = sideActivity
      .map((value) => value.latest)
      .filter((value): value is string => value != null)
      .sort()
      .at(-1);
    return {
      ...candidate,
      market: {
        ...candidate.market,
        holders,
        firstObservedActivityAt,
        latestSharpSideActivityAt,
      },
    };
  });
}

function reconcileHolderResearchLiveSide(
  previous: HolderResearchSide,
  previousHolders: HolderResearchHolder[],
  currentHolders: HolderResearchHolder[],
  policy: HolderResearchPolicy,
): HolderResearchSide {
  const before = previousHolders.filter(
    (holder) => holder.side === previous.side && holder.positionUsd > 0,
  );
  const after = currentHolders.filter(
    (holder) => holder.side === previous.side && holder.positionUsd > 0,
  );
  const beforeSharp = before.filter((holder) => isSharpHolder(holder, policy));
  const afterSharp = after.filter((holder) => isSharpHolder(holder, policy));
  const sum = (holders: HolderResearchHolder[]) =>
    holders.reduce((total, holder) => total + holder.positionUsd, 0);
  // The scan retains only eight holders, while side aggregates cover every
  // qualifying tracked holder. Replace the retained contributions, not the
  // aggregate itself, so an unretained tail is not silently discarded.
  const side: HolderResearchSide = {
    ...previous,
    usd: Math.max(0, previous.usd - sum(before)) + sum(after),
    wallets: Math.max(0, previous.wallets - before.length) + after.length,
    sharpUsd:
      Math.max(0, previous.sharpUsd - sum(beforeSharp)) + sum(afterSharp),
    sharpHolders:
      Math.max(0, previous.sharpHolders - beforeSharp.length) +
      afterSharp.length,
    openPnlUsd: null,
  };
  if (
    side.wallets > 0 &&
    after.length === side.wallets &&
    after.every((holder) => holder.openPnlUsd != null)
  ) {
    side.openPnlUsd = after.reduce(
      (total, holder) => total + (holder.openPnlUsd ?? 0),
      0,
    );
  }
  const matchesPreviousBest = (holder: HolderResearchHolder) =>
    holder.resolvedWinRateEdge30d === previous.bestEdge &&
    holder.resolvedEdgeZScore30d === previous.bestZScore &&
    holder.resolvedEdgeSampleCount30d === previous.bestSampleCount &&
    holder.resolvedStakeUsd30d === previous.bestResolvedStakeUsd &&
    holder.trades30d === previous.bestTrades30d;
  const completeSharpCoverage = beforeSharp.length >= previous.sharpHolders;
  const previousBestRemoved =
    beforeSharp.some(matchesPreviousBest) &&
    !afterSharp.some(matchesPreviousBest);
  if (completeSharpCoverage || previousBestRemoved || side.sharpHolders === 0) {
    // If the former best holder left but the unretained tail remains, its
    // replacement credentials are unknown. Do not keep the departed record.
    const best = completeSharpCoverage
      ? [...afterSharp].sort(
          (left, right) =>
            (right.resolvedWinRateEdge30d ?? 0) -
              (left.resolvedWinRateEdge30d ?? 0) ||
            (right.resolvedEdgeZScore30d ?? 0) -
              (left.resolvedEdgeZScore30d ?? 0) ||
            (right.resolvedEdgeSampleCount30d ?? 0) -
              (left.resolvedEdgeSampleCount30d ?? 0) ||
            right.positionUsd - left.positionUsd,
        )[0]
      : null;
    side.bestEdge = best?.resolvedWinRateEdge30d ?? null;
    side.bestZScore = best?.resolvedEdgeZScore30d ?? null;
    side.bestSampleCount = best?.resolvedEdgeSampleCount30d ?? null;
    side.bestResolvedStakeUsd = best?.resolvedStakeUsd30d ?? null;
    side.bestTrades30d = best?.trades30d ?? null;
  }
  return side;
}

export async function enrichHolderResearchLivePositions(
  client: Queryable,
  candidates: HolderResearchCandidate[],
  policy: HolderResearchPolicy,
): Promise<HolderResearchCandidate[]> {
  if (policy.maxLiveChecksPerRun <= 0 || candidates.length === 0) {
    return candidates;
  }

  const holderInputs = Array.from(
    new Map(
      candidates.flatMap((candidate) =>
        candidate.market.holders.map(
          (holder) =>
            [
              `${holder.walletId}:${candidate.market.venue}:${candidate.market.marketId}:${holder.side}`,
              {
                walletId: holder.walletId,
                venue: candidate.market.venue,
                marketId: candidate.market.marketId,
                outcomeSide: holder.side,
              },
            ] as const,
        ),
      ),
    ).values(),
  ).slice(0, policy.maxLiveChecksPerRun);

  const liveByKey = await loadLatestWalletPositionNowMap(client, holderInputs);
  // The comparison may already include a sale that landed after discovery.
  // Compare the finalist to the original BUY, not just to that moving baseline.
  const confirmedBuys = new Map<HolderResearchHolder, string>();
  for (const candidate of candidates) {
    // Collect evidence for a nominated lead without promoting it. Only
    // recheckSportsSpecialist may lift the restriction after live validation.
    const holder =
      candidate.researchOnly === "sports_lead" && candidate.jevPreTriage
        ? candidate.market.holders.find(
            (h) =>
              h.side === candidate.side &&
              isSharpHolder(h, policy) &&
              h.discoveryActivity?.action === "BUY" &&
              (h.discoveryActivity.deltaShares ?? 0) > 0,
          )
        : sportsPositionLead(candidate, policy)?.holder;
    const activityAt = holder?.discoveryActivity?.at;
    if (
      !holder ||
      !activityAt ||
      !isRecentHolderResearchTimestamp(
        activityAt,
        policy.activityLookbackHours,
        Date.now(),
      )
    )
      continue;
    const { marketId, venue } = candidate.market;
    const { walletId, side } = holder;
    const live = liveByKey.get(
      makeWalletPositionLedgerKey(walletId, marketId, side),
    );
    const liveAt = toIso(live?.snapshotAt);
    if (
      !liveAt ||
      live?.positionShares == null ||
      Date.parse(liveAt) < Date.parse(activityAt)
    )
      continue;
    if (Date.parse(liveAt) > Date.parse(activityAt)) {
      const original = await loadHolderComparisonPositions(
        client,
        [{ walletId, marketId, venue, side }],
        new Date(activityAt),
      );
      const row = original.get([walletId, venue, marketId, side].join(":"));
      if (
        !row?.observedAt ||
        Date.parse(row.observedAt) !== Date.parse(activityAt) ||
        row.positionShares !== live.positionShares
      )
        continue;
    }
    confirmedBuys.set(holder, activityAt);
  }
  // A new scan may have landed during triage. Refresh just the cheap legs
  // whose counterpart changed snapshot, without another portfolio/PNL read.
  const newerOpposites = await loadHolderComparisonPositions(
    client,
    candidates.flatMap((c) =>
      c.market.holders.flatMap((h) => {
        const live = liveByKey.get(
          makeWalletPositionLedgerKey(h.walletId, c.market.marketId, h.side),
        );
        const prior = c.comparisonPositions?.find(
          (p) => p.walletId === h.walletId && p.side === h.side,
        );
        const at = toIso(live?.snapshotAt);
        if (
          !at ||
          live?.positionShares == null ||
          (prior?.observedAt && Date.parse(prior.observedAt) === Date.parse(at))
        )
          return [];
        return [
          {
            walletId: h.walletId,
            marketId: c.market.marketId,
            venue: c.market.venue,
            side: oppositeSideKey(h.side),
          },
        ];
      }),
    ),
  );

  return candidates.map((candidate) => {
    const selectedSide = candidate.side;
    const earlierPositions = latestHolderComparisonPositions([
      ...holderResearchPublicPositions(candidate, policy),
      ...candidate.market.holders.flatMap((h) => {
        const opposite = newerOpposites.get(
          [
            h.walletId,
            candidate.market.venue,
            candidate.market.marketId,
            oppositeSideKey(h.side),
          ].join(":"),
        );
        return opposite ? [opposite] : [];
      }),
    ]);
    let liveQuantitiesComplete = candidate.market.holders.length > 0;
    const pairedBelowFloor = new Set<string>();
    const refreshedHolders = candidate.market.holders.map((holder) => {
      const key = makeWalletPositionLedgerKey(
        holder.walletId,
        candidate.market.marketId,
        holder.side,
      );
      const live = liveByKey.get(key);
      let discoveryActivity = holder.discoveryActivity;
      const prior = earlierPositions.find(
        (p) => p.walletId === holder.walletId && p.side === holder.side,
      );
      const liveAt = toIso(live?.snapshotAt);
      if (
        !liveAt ||
        live?.positionShares == null ||
        live.positionSizeUsd == null ||
        (prior?.observedAt && Date.parse(liveAt) < Date.parse(prior.observedAt))
      )
        liveQuantitiesComplete = false;
      if (
        discoveryActivity?.at &&
        prior?.observedAt &&
        liveAt &&
        prior.positionShares != null &&
        live?.positionShares != null &&
        Date.parse(liveAt) > Date.parse(prior.observedAt) &&
        Date.parse(prior.observedAt) >= Date.parse(discoveryActivity.at) &&
        live.positionShares !== prior.positionShares
      ) {
        discoveryActivity = {
          ...discoveryActivity,
          flowLead: false,
          action: live.positionShares > prior.positionShares ? "BUY" : "SELL",
          at: liveAt,
          deltaShares: live.positionShares - prior.positionShares,
          unmatchedDelta: null,
          usd: null,
        };
      }
      // An actual zero-share snapshot proves closure even when valuation is
      // absent or stale. A missing row or null shares does not prove closure.
      const counter = earlierPositions.find(
        (q) =>
          q.walletId === holder.walletId &&
          q.side !== holder.side &&
          liveAt &&
          q.observedAt &&
          Date.parse(q.observedAt) === Date.parse(liveAt),
      );
      const remaining =
        counter?.positionShares != null &&
        counter.positionShares > 0 &&
        live?.positionShares != null &&
        live.positionShares > 0
          ? Math.max(0, live.positionShares - counter.positionShares)
          : null;
      const paired = remaining != null;
      // Even at a $1 payout, fewer residual shares than the USD floor
      // cannot qualify. No price is needed to prove an exact offset.
      const rawPrice = live?.observedPrice;
      const matchedValue =
        paired && live?.positionShares
          ? live.positionSizeUsd != null
            ? (live.positionSizeUsd * remaining) / live.positionShares
            : rawPrice != null && rawPrice > 0 && rawPrice <= 1
              ? rawPrice * remaining
              : null
          : null;
      // Do not carry yesterday's gross dollars onto today's unpriced pair.
      // Keep shares in the audit snapshot but no unsupported credentials.
      const positionUsd =
        live?.positionShares === 0 || remaining === 0
          ? 0
          : paired
            ? (matchedValue ?? 0)
            : (live?.positionSizeUsd ?? holder.positionUsd);
      if (
        paired &&
        (remaining < policy.minHolderPositionUsd ||
          positionUsd === 0 ||
          positionUsd < policy.minHolderPositionUsd)
      )
        pairedBelowFloor.add(buildHolderEvidenceId(holder));
      return {
        ...holder,
        discoveryActivity,
        confirmedSportsBuyAt: confirmedBuys.get(holder) ?? null,
        openPnlUsd: paired ? null : (live?.openPnlUsd ?? holder.openPnlUsd),
        realizedPnlUsd: live?.realizedPnlUsd ?? holder.realizedPnlUsd,
        totalPnlUsd: live?.totalPnlUsd ?? holder.totalPnlUsd,
        positionUsd,
        positionShares: live?.positionShares ?? holder.positionShares,
        avgEntryPrice: live?.approxEntryPrice ?? holder.avgEntryPrice,
        currentPrice: paired
          ? (rawPrice ?? null)
          : (live?.currentPrice ?? holder.currentPrice),
        entryToCurrentDelta:
          live?.approxEntryPrice != null && live.currentPrice != null
            ? live.currentPrice - live.approxEntryPrice
            : holder.entryToCurrentDelta,
        approxReliable: live ? live.approxReliable : holder.approxReliable,
        approxPnlSource: live?.approxPnlSource ?? holder.approxPnlSource,
        // Quantity and its observation time must come from the same row.
        // A newer USD-only row cannot re-date old shares into fresh proof.
        positionSnapshotAt:
          live?.positionShares != null
            ? toIso(live.snapshotAt)
            : holder.positionSnapshotAt,
        livePositionConfirmedAt:
          live?.positionSizeUsd != null && positionUsd > 0
            ? toIso(live.snapshotAt)
            : null,
      };
    });
    // A closed position must not remain an eligible target merely because its
    // old holder evidence ID still appears in the selected candidate.
    const holders = refreshedHolders.filter(
      (holder) =>
        holder.positionUsd > 0 &&
        !pairedBelowFloor.has(buildHolderEvidenceId(holder)),
    );

    const sides: HolderResearchMarketInput["sides"] = {
      YES: reconcileHolderResearchLiveSide(
        candidate.market.sides.YES,
        candidate.market.holders,
        holders,
        policy,
      ),
      NO: reconcileHolderResearchLiveSide(
        candidate.market.sides.NO,
        candidate.market.holders,
        holders,
        policy,
      ),
    };

    const market = {
      ...candidate.market,
      holders,
      sides,
      firstObservedActivityAt: selectedSide
        ? holders
            .filter(
              (holder) =>
                holder.side === selectedSide && isSharpHolder(holder, policy),
            )
            .map((holder) => holder.firstObservedActivityAt)
            .filter(
              (at): at is string =>
                at != null && Number.isFinite(Date.parse(at)),
            )
            .sort((a, b) => Date.parse(a) - Date.parse(b))[0]
        : candidate.market.firstObservedActivityAt,
      latestSharpSideActivityAt: selectedSide
        ? latestIso(
            holders
              .filter(
                (holder) =>
                  holder.side === selectedSide && isSharpHolder(holder, policy),
              )
              .map((holder) => holder.latestSupportingActivityAt ?? null),
          )
        : candidate.market.latestSharpSideActivityAt,
      ...(candidate.jevPreTriage && selectedSide
        ? {
            latestSharpSideActivityAt: latestIso(
              holders
                .filter(
                  (holder) =>
                    isConfirmedSharpSideHolder(
                      holder,
                      selectedSide,
                      policy,
                      Date.now(),
                    ) &&
                    hasConfirmedSupportingActivity(holder, policy, Date.now()),
                )
                .map((holder) => holder.latestSupportingActivityAt ?? null),
            ),
          }
        : {}),
    };
    const currentSupportEvidence = buildHolderResearchCandidatesFromMarket(
      market,
      policy,
    )
      .filter((entry) => policy.supportOnlyBuckets.includes(entry.bucket))
      .map(buildSupportOnlyEvidence);
    const localSupportIds = new Set(
      policy.supportOnlyBuckets.flatMap((bucket) =>
        ["YES", "NO", "mixed"].map(
          (side) =>
            `support:${bucket}:holder_research:v1:${bucket}:${market.marketId}:${side}`,
        ),
      ),
    );
    const refreshedEvidence = new Map(
      [
        ...buildBaseEvidence(market),
        ...holders.map((holder) => holderEvidence(holder, market)),
        ...currentSupportEvidence,
      ].map((evidence) => [evidence.id, evidence]),
    );
    const withoutDigest = {
      ...candidate,
      liveQuantitiesComplete,
      lostDirectionalSupport:
        !!selectedSide &&
        sides[selectedSide].sharpHolders === 0 &&
        candidate.market.holders.some(
          (h) =>
            h.side === selectedSide &&
            isSharpHolder(h, policy) &&
            pairedBelowFloor.has(buildHolderEvidenceId(h)),
        ),
      discovery: holderDiscovery(
        {
          side: candidate.side,
          market: {
            ...market,
            holders: holders.filter((h) => isSharpHolder(h, policy)),
          },
        },
        policy,
      ),
      comparisonPositions: latestHolderComparisonPositions([
        ...earlierPositions,
        ...refreshedHolders.map((holder) => ({
          walletId: holder.walletId,
          side: holder.side,
          positionShares: holder.positionShares,
          observedAt: holder.positionSnapshotAt,
          currentPrice: holder.currentPrice,
          strong:
            !pairedBelowFloor.has(buildHolderEvidenceId(holder)) &&
            isSharpHolder(holder, policy),
        })),
      ]),
      market,
      evidence: candidate.evidence.flatMap((evidence) => {
        const refreshed = refreshedEvidence.get(evidence.id);
        if (refreshed) return [{ ...evidence, ...refreshed }];
        return evidence.kind === "holder" || localSupportIds.has(evidence.id)
          ? []
          : [evidence];
      }),
    };
    return {
      ...withoutDigest,
      inputDigest: buildHolderResearchInputDigest(withoutDigest),
    };
  });
}

function relatedPositionFromRow(
  row: HolderResearchRelatedPositionRow,
): HolderResearchRelatedPosition | null {
  const side = normalizeSide(row.side);
  const positionUsd = toNumber(row.position_usd);
  if (!side || positionUsd == null) return null;
  return {
    marketId: row.market_id,
    marketTitle: row.market_title ?? row.market_id,
    eventTitle: row.event_title,
    eventId: row.event_id ?? null,
    side,
    positionUsd,
    yesProbability: calculateYesProbability(row),
    snapshotAt: toIso(row.snapshot_at),
  };
}

async function loadHolderResearchRelatedPositionRowsFromSource(
  client: Queryable,
  inputs: {
    holderIds: string[];
    selectedMarketIds: string[];
    policy: HolderResearchPolicy;
  },
  positionSource: HolderResearchPositionReadSource,
): Promise<HolderResearchRelatedPositionRow[]> {
  const { rows } = await client.query<HolderResearchRelatedPositionRow>(
    `
      with candidate_wallets as (
        select unnest($1::uuid[]) as wallet_id
      ),
      ${buildHolderResearchPositionSourceCtes(positionSource, "$2::numeric")},
      ranked_positions as (
        select
          position.wallet_id::text as wallet_id,
          position.market_id,
          um.event_id,
          um.title as market_title,
          ue.title as event_title,
          position.side,
          position.position_usd,
          position.snapshot_at,
          position.position_source,
          um.best_bid,
          um.best_ask,
          um.last_price,
          row_number() over (
            partition by position.wallet_id, case when um.event_id in (
              select candidate_market.event_id from unified_markets candidate_market
              where candidate_market.id = any($4::text[])
            ) then um.event_id end
            order by position.position_usd desc, position.market_id
          ) as position_rank
        from source_position_rows position
        join unified_markets um on um.id = position.market_id
        left join unified_events ue on ue.id = um.event_id
        where position.side in ('YES', 'NO')
          and position.position_usd >= $3::numeric
          and not (position.market_id = any($4::text[]))
      )
      select
        wallet_id,
        market_id,
        market_title,
        event_id,
        event_title,
        side,
        position_usd,
        snapshot_at,
        position_source,
        best_bid,
        best_ask,
        last_price
      from ranked_positions
      where position_rank <= $5::integer
      order by wallet_id, position_rank
    `,
    [
      inputs.holderIds,
      inputs.policy.candidateLookbackHours,
      inputs.policy.minHolderPositionUsd,
      inputs.selectedMarketIds,
      inputs.policy.maxHolderContextPositionsPerHolder,
    ],
  );
  return rows;
}

function relatedPositionIdentity(row: HolderResearchRelatedPositionRow) {
  return `${row.wallet_id}:${row.market_id}:${row.side}:${String(
    row.position_usd,
  )}`;
}

export async function enrichHolderResearchHolderContext(
  client: Queryable,
  candidates: HolderResearchCandidate[],
  policy: HolderResearchPolicy,
): Promise<HolderResearchCandidate[]> {
  if (
    candidates.length === 0 ||
    policy.maxHolderContextHoldersPerCandidate <= 0 ||
    policy.maxHolderContextPositionsPerHolder <= 0
  ) {
    return candidates;
  }

  const holderIds = Array.from(
    new Set(
      candidates.flatMap((candidate) =>
        candidate.market.holders
          .slice(0, policy.maxHolderContextHoldersPerCandidate)
          .map((holder) => holder.walletId),
      ),
    ),
  );
  if (holderIds.length === 0) return candidates;

  const selectedMarketIds = Array.from(
    new Set(candidates.map((candidate) => candidate.market.marketId)),
  );
  const inputs = { holderIds, selectedMarketIds, policy };
  const startedAt = performance.now();
  const source =
    policy.holderResearchPositionSource === "rollup" ? "rollup" : "legacy";
  const rows = await loadHolderResearchRelatedPositionRowsFromSource(
    client,
    inputs,
    source,
  );
  console.info("[holder-research] related positions loaded", {
    source,
    rows: rows.length,
    fallbackRows: rows.filter((row) => row.position_source === "legacy").length,
    durationMs: Math.round(performance.now() - startedAt),
  });

  if (policy.holderResearchPositionSource === "shadow") {
    try {
      const rollupRows = await loadHolderResearchRelatedPositionRowsFromSource(
        client,
        inputs,
        "rollup",
      );
      console.info("[holder-research] related position shadow comparison", {
        legacyRows: rows.length,
        rollupRows: rollupRows.length,
        exactMatches:
          JSON.stringify(rows.map(relatedPositionIdentity)) ===
          JSON.stringify(rollupRows.map(relatedPositionIdentity)),
        fallbackRows: rollupRows.filter(
          (row) => row.position_source === "legacy",
        ).length,
      });
    } catch (error) {
      console.warn("[holder-research] related position shadow skipped", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const byWalletId = new Map<string, HolderResearchRelatedPosition[]>();
  for (const row of rows) {
    const related = relatedPositionFromRow(row);
    if (!related) continue;
    const list = byWalletId.get(row.wallet_id) ?? [];
    list.push(related);
    byWalletId.set(row.wallet_id, list);
  }

  // The SQL excludes all shortlisted markets. Restore already-loaded other
  // legs without another query; these are observed exposures, not proven hedges.
  for (const candidate of candidates) {
    for (const holder of candidate.market.holders) {
      if (!holderIds.includes(holder.walletId) || holder.positionUsd <= 0)
        continue;
      const list = byWalletId.get(holder.walletId) ?? [];
      const existingIndex = list.findIndex(
        (position) =>
          position.marketId === candidate.market.marketId &&
          position.side === holder.side,
      );
      const position: HolderResearchRelatedPosition = {
        marketId: candidate.market.marketId,
        marketTitle: candidate.market.marketTitle,
        eventTitle: candidate.market.eventTitle,
        eventId: candidate.market.eventId,
        side: holder.side,
        positionUsd: holder.positionUsd,
        yesProbability: candidate.market.yesProbability,
        snapshotAt: holder.positionSnapshotAt,
      };
      if (existingIndex < 0) list.push(position);
      else if (
        Date.parse(position.snapshotAt ?? "") >
        Date.parse(list[existingIndex]?.snapshotAt ?? "")
      )
        list[existingIndex] = position;
      byWalletId.set(holder.walletId, list);
    }
  }

  return candidates.map((candidate) => {
    const holders = candidate.market.holders.map((holder) => ({
      ...holder,
      relatedOpenPositions: (byWalletId.get(holder.walletId) ?? [])
        .filter((position) => position.marketId !== candidate.market.marketId)
        .sort(
          (a, b) =>
            Number(!!b.eventId && b.eventId === candidate.market.eventId) -
              Number(!!a.eventId && a.eventId === candidate.market.eventId) ||
            b.positionUsd - a.positionUsd ||
            a.marketId.localeCompare(b.marketId) ||
            a.side.localeCompare(b.side),
        )
        .slice(0, policy.maxHolderContextPositionsPerHolder),
    }));
    const market = { ...candidate.market, holders };
    const withoutDigest = { ...candidate, market };
    return {
      ...withoutDigest,
      inputDigest: buildHolderResearchInputDigest(withoutDigest),
    };
  });
}

export async function enrichHolderResearchMarketTypeMetrics(
  client: Queryable,
  candidates: HolderResearchCandidate[],
): Promise<HolderResearchCandidate[]> {
  if (candidates.length === 0) return candidates;

  const walletIds = Array.from(
    new Set(
      candidates.flatMap((candidate) =>
        candidate.market.holders.map((holder) => holder.walletId),
      ),
    ),
  );
  if (walletIds.length === 0) return candidates;

  const requirements = Array.from(
    new Map(
      candidates.flatMap((candidate) => {
        const marketType = classifyHolderResearchMarketType(candidate.market);
        const marketSegment = classifyHolderResearchMarketSegment(
          candidate.market,
        );
        return candidate.market.holders.map(
          (holder) =>
            [
              `${holder.walletId}:${marketType}:${marketSegment}`,
              {
                walletId: holder.walletId,
                marketType,
                marketSegment,
              },
            ] as const,
        );
      }),
    ).values(),
  );

  let metricsByKey: Awaited<
    ReturnType<typeof loadWalletMarketTaxonomyMetricsMaps>
  >["marketTypeMetricsByKey"];
  let segmentMetricsByKey: Awaited<
    ReturnType<typeof loadWalletMarketTaxonomyMetricsMaps>
  >["marketSegmentMetricsByKey"];
  try {
    const taxonomyMetrics = await loadWalletMarketTaxonomyMetricsMaps(client, {
      walletIds,
      requirements,
    });
    console.info("[holder-research] taxonomy metrics loaded", {
      ...taxonomyMetrics.diagnostics,
      sqlDurationMs: Math.round(taxonomyMetrics.diagnostics.sqlDurationMs),
      totalEnrichmentDurationMs: Math.round(
        taxonomyMetrics.diagnostics.totalEnrichmentDurationMs,
      ),
    });
    metricsByKey = taxonomyMetrics.marketTypeMetricsByKey;
    segmentMetricsByKey = taxonomyMetrics.marketSegmentMetricsByKey;
  } catch (error) {
    console.warn("[holder-research] market-type metrics skipped", {
      walletCount: walletIds.length,
      error: error instanceof Error ? error.message : String(error),
    });
    return candidates;
  }
  if (metricsByKey.size === 0) return candidates;

  return candidates.map((candidate) => {
    const marketType = classifyHolderResearchMarketType(candidate.market);
    const marketSegment = classifyHolderResearchMarketSegment(candidate.market);
    const holders = candidate.market.holders.map((holder) => ({
      ...holder,
      marketTypeMetrics30d:
        metricsByKey.get(
          makeWalletMarketTypeMetricKey(holder.walletId, marketType),
        ) ?? null,
      marketSegmentMetrics30d:
        segmentMetricsByKey.get(
          makeWalletMarketSegmentMetricKey(holder.walletId, marketSegment),
        ) ?? null,
    }));
    const market = { ...candidate.market, holders };
    const withoutDigest = { ...candidate, market };
    return {
      ...withoutDigest,
      inputDigest: buildHolderResearchInputDigest(withoutDigest),
    };
  });
}

export function applyHolderResearchLivePriceChecks(
  candidates: HolderResearchCandidate[],
  input: {
    checkedAt?: Date;
    marketStates: Map<
      string,
      {
        fresh: boolean;
        priceState: MarketPriceState;
        tops?: NonNullable<HolderResearchLivePriceCheck["tops"]>;
        tokenIds: string[];
      }
    >;
  },
): HolderResearchCandidate[] {
  const checkedAt = (input.checkedAt ?? new Date()).toISOString();
  return candidates.map((candidate) => {
    const state = input.marketStates.get(candidate.market.marketId);
    if (!state) return candidate;
    const yes = getMarketPriceSideState(state.priceState, "YES");
    const no = getMarketPriceSideState(state.priceState, "NO");
    const staleBlockers: MarketPriceBlocker[] = state.fresh
      ? []
      : ["live_price_stale"];
    const livePriceCheck: HolderResearchLivePriceCheck = {
      blockersBySide: {
        YES: [...yes.blockers, ...staleBlockers],
        NO: [...no.blockers, ...staleBlockers],
      },
      checkedAt,
      fresh: state.fresh,
      sideBuyPrices: {
        YES: yes.buyPrice,
        NO: no.buyPrice,
      },
      tops: state.tops ?? { YES: null, NO: null },
      tokenIds: state.tokenIds,
      yesProbability: state.priceState.yesProbability,
    };
    const market = applyMarketPriceMovement(
      {
        ...candidate.market,
        livePriceCheck,
        yesProbability: livePriceCheck.fresh
          ? livePriceCheck.yesProbability
          : null,
      },
      candidate.market.marketMovementContext.priceBaseline ?? null,
      new Date(checkedAt),
    );
    const withoutDigest = { ...candidate, market };
    return {
      ...withoutDigest,
      inputDigest: buildHolderResearchInputDigest(withoutDigest),
    };
  });
}

export function buildHolderResearchCandidatePromptJson(
  candidate: HolderResearchCandidate,
  policy?: HolderResearchPromptPolicy,
  now: Date = new Date(),
): Record<string, unknown> {
  const totalUsd =
    candidate.market.sides.YES.usd + candidate.market.sides.NO.usd;
  const actor = policy
    ? buildHolderResearchActorSummary({
        candidate,
        evidenceIds: candidate.evidence.map((evidence) => evidence.id),
        policy,
      })
    : null;
  const quality = policy
    ? buildHolderResearchQualityAssessment(candidate, policy)
    : null;
  const contracts = policy
    ? buildHolderResearchPromptContracts({ candidate, policy })
    : null;
  return {
    key: candidate.key,
    currentDate: now.toISOString(),
    digest: candidate.inputDigest,
    bucket: candidate.bucket,
    score: candidate.score,
    side: candidate.side,
    dir: candidate.direction,
    type: candidate.signalType,
    why: candidate.reasons,
    mkt: compactPromptMarket(candidate, "final", totalUsd),
    move:
      policy?.movementContextEnabled === false
        ? null
        : compactPromptMovement(candidate.market.marketMovementContext),
    holderEntry:
      policy?.holderEntryContextEnabled === false
        ? []
        : buildHolderEntryContext(candidate),
    actor,
    quality,
    horizonReview: isJevHorizonReview(candidate, quality)
      ? {
          selectedForReview: true,
          latestExactSideHolderActivityAt:
            candidate.market.latestSharpSideActivityAt ?? null,
        }
      : null,
    presentation: contracts?.presentation.presentation ?? null,
    evidenceMetrics: contracts?.evidenceMetrics ?? [],
    sides: {
      YES: compactPromptSide(candidate.market.sides.YES),
      NO: compactPromptSide(candidate.market.sides.NO),
    },
    holders: selectPromptHolders(candidate, policy).map((holder) =>
      compactPromptHolder(holder, "holder"),
    ),
    evidence: candidate.evidence.map(compactPromptEvidence),
  };
}

function compactHolderResearchSpecializationV2(
  holder: HolderResearchHolder,
  policy: HolderResearchPolicy,
) {
  const segment = holder.marketSegmentMetrics30d;
  const type = holder.marketTypeMetrics30d;
  const selected =
    segment &&
    segment.resolvedEdgeSampleCount >= policy.minResolvedEdgeSampleCount30d
      ? segment
      : type &&
          type.resolvedEdgeSampleCount >= policy.minResolvedEdgeSampleCount30d
        ? type
        : null;
  if (!selected) return null;
  return {
    scope:
      "marketSegment" in selected
        ? { kind: "segment", value: selected.marketSegment }
        : { kind: "type", value: selected.marketType },
    trades30d: selected.tradesCount,
    roi30d: selected.roi,
    edge30d: selected.resolvedWinRateEdge,
    z30d: selected.resolvedEdgeZScore,
    samples30d: selected.resolvedEdgeSampleCount,
    stakeUsd30d: selected.resolvedStakeUsd,
    lastTradeAt: selected.lastTradeAt,
    approximate: selected.approximate,
  };
}

function selectPromptHoldersV2(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
): HolderResearchHolder[] {
  if (!candidate.side) return [];
  const selected = candidate.market.holders
    .filter(
      (holder) =>
        holder.side === candidate.side && isSharpHolder(holder, policy),
    )
    .sort((left, right) => right.positionUsd - left.positionUsd)
    .slice(0, 3);
  const opposite = oppositeSideKey(candidate.side);
  const strongestOpposing = candidate.market.holders
    .filter((holder) => holder.side === opposite)
    .sort((left, right) => {
      const sharpDelta =
        Number(isSharpHolder(right, policy)) -
        Number(isSharpHolder(left, policy));
      return sharpDelta || right.positionUsd - left.positionUsd;
    })[0];
  return strongestOpposing ? [...selected, strongestOpposing] : selected;
}

// Only compare legs of the same wallet and event. A multi-leg portfolio
// does not prove a hedge, especially for nested dates or price levels.
export function holderEventExposure(
  holder: HolderResearchHolder,
  eventId: string | null,
) {
  if (!eventId || !(holder.positionUsd > 0)) return undefined;
  const legs = holder.relatedOpenPositions.filter(
    (p) => p.eventId === eventId && p.positionUsd > 0,
  );
  if (!legs.length) return undefined;
  const otherUsd = legs.reduce((sum, p) => sum + p.positionUsd, 0);
  return {
    selectedUsd: holder.positionUsd,
    selectedShareOfShownUsd: Number(
      (holder.positionUsd / (holder.positionUsd + otherUsd)).toFixed(4),
    ),
    otherLegs: legs.map((p) => ({
      market: p.marketTitle.slice(0, 120),
      side: p.side,
      usd: p.positionUsd,
      at: p.snapshotAt,
    })),
    interpretation:
      "Partial event exposure by marked value. Compare alternatives before inferring conviction. Not proof of a hedge or independent support.",
  };
}

function compactPromptHolderV2(
  holder: HolderResearchHolder,
  policy: HolderResearchPolicy,
  eventId: string | null,
) {
  const displayName = holderPromptDisplayName(holder);
  const normalizedDisplayName = displayName?.toLowerCase() ?? null;
  const looksLikeWalletIdentifier =
    normalizedDisplayName != null &&
    (/^0x[0-9a-f]{40}$/.test(normalizedDisplayName) ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        normalizedDisplayName,
      ));
  const safeDisplayName =
    normalizedDisplayName === holder.address.toLowerCase() ||
    normalizedDisplayName === holder.walletId.toLowerCase() ||
    looksLikeWalletIdentifier
      ? null
      : displayName;
  return {
    displayName: safeDisplayName,
    observedActivity: intelHoldingObservation({
      displayName: safeDisplayName,
      positionUsd: holder.positionUsd,
      positionShares: holder.positionShares,
      observedAt: holder.positionSnapshotAt,
    }),
    side: holder.side,
    positionUsd: holder.positionUsd,
    entryPrice: holder.avgEntryPrice,
    currentPrice: holder.currentPrice,
    edge30d: holder.resolvedWinRateEdge30d,
    z30d: holder.resolvedEdgeZScore30d,
    samples30d: holder.resolvedEdgeSampleCount30d,
    stakeUsd30d: holder.resolvedStakeUsd30d,
    trades30d: holder.trades30d,
    observedCash: {
      walletUsdLike: holder.walletUsdLikeBalance,
      ownerUsdLike: holder.ownerUsdLikeBalance,
      scope:
        "Partial observed USD-like liquidity, not total wealth or portfolio value; amounts may overlap and are not additive.",
    },
    positionSnapshotAt: holder.positionSnapshotAt,
    activityContext: holderResearchPromptActivityContext(holder),
    specialization: compactHolderResearchSpecializationV2(holder, policy),
    eventExposure: holderEventExposure(holder, eventId),
    relatedPositions: holder.relatedOpenPositions
      .filter((p) => !eventId || p.eventId !== eventId)
      .slice(0, 2)
      .map((position) => ({
        title: position.marketTitle,
        side: position.side,
        positionUsd: position.positionUsd,
        snapshotAt: position.snapshotAt,
      })),
  };
}

function buildHolderResearchPromptEvidenceRecordsV2(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
) {
  const preferredSourceIds = [
    `market:${candidate.market.marketId}`,
    ...selectPromptHoldersV2(candidate, policy).map(buildHolderEvidenceId),
  ];
  const evidenceById = new Map(
    candidate.evidence.map((evidence) => [evidence.id, evidence]),
  );
  const selected = preferredSourceIds
    .map((id) => evidenceById.get(id))
    .filter((entry): entry is HolderResearchEvidence => entry != null);
  if (selected.length === 0 && candidate.evidence[0]) {
    selected.push(candidate.evidence[0]);
  }
  return selected.slice(0, 6).map((evidence, index) => ({
    promptId: `evidence_${index + 1}`,
    sourceId: evidence.id,
    kind: evidence.kind,
    title:
      evidence.kind === "market"
        ? candidate.market.marketTitle
        : evidence.kind === "holder"
          ? `Holder evidence ${index}`
          : `${evidence.kind} evidence`,
    summary:
      evidence.kind === "holder"
        ? "Internal position and calibrated 30-day holder metrics."
        : evidence.kind === "market"
          ? "Canonical market and tracked-position evidence."
          : "Canonical internal holder-research evidence.",
    side: parseHolderEvidenceId(evidence.id)?.side ?? null,
  }));
}

export function listHolderResearchPromptEvidenceIdsV2(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
): string[] {
  return buildHolderResearchPromptEvidenceRecordsV2(candidate, policy).map(
    (evidence) => evidence.promptId,
  );
}

function holderResearchPromptOutcome(copy: MarketSideCopy) {
  // UI labels may be abbreviated (for example NYG). Research needs the full
  // outcome identity, while YES/NO remains only the canonical internal key.
  const plainPosition =
    copy.copyKind === "named_outcome"
      ? copy.rawOutcomeLabel
      : copy.plainPosition;
  return {
    internalSide: copy.side,
    outcomeLabel: plainPosition,
    plainPosition,
    winCondition: copy.winCondition,
  };
}

function holderResearchPreviousPublicationPrompt(
  previousNote: HolderResearchPreviousNote | null,
) {
  if (!previousNote) return null;
  const externalResearch = previousNote.externalResearch;
  return {
    at: previousNote.createdAt,
    title: previousNote.title,
    summary: clipPromptText(previousNote.summary, PROMPT_TEXT_MARKET_MAX),
    cooldownUntil: previousNote.cooldownUntil,
    externalResearch: externalResearch
      ? {
          status: externalResearch.status,
          summary: externalResearch.summary,
          citations: externalResearch.citations,
          freshFact: externalResearch.freshFact ?? null,
        }
      : null,
    role: "Previously published research for comparison, not new or independent evidence.",
  };
}

function buildHolderResearchPromptContractV2(
  candidate: HolderResearchCandidate,
) {
  const market = candidate.market;
  const sideCopies = buildHolderResearchSideCopies(market);
  const outcomeMapping = {
    YES: holderResearchPromptOutcome(sideCopies.YES),
    NO: holderResearchPromptOutcome(sideCopies.NO),
  };
  return {
    title: market.marketTitle,
    eventTitle: market.eventTitle,
    description: market.marketDescription,
    eventDescription: market.eventDescription,
    resolutionSource: market.resolutionSource,
    closesAt: market.closeTime,
    expiresAt: market.expirationTime,
    selectedSide: candidate.side,
    oppositeSide: candidate.side ? oppositeSideKey(candidate.side) : null,
    outcomeMapping,
    priorNote: holderResearchPreviousPublicationPrompt(market.previousNote),
    meaningfulDeltaReasons: candidate.meaningfulDeltaReasons,
    changeLabelMeaning:
      "Change labels identify what to compare; they do not establish direction, magnitude, a new purchase or a newly occurring outside fact.",
    sideKeyMeaning:
      "YES and NO are internal outcome keys, not public labels. Use the mapped full outcome wording; internal direction up/down does not identify a market outcome named Up/Down.",
  };
}

export function buildHolderResearchTriageCandidatePromptJsonV2(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
): Record<string, unknown> {
  const contracts = buildHolderResearchPromptContracts({ candidate, policy });
  const holders = selectPromptHoldersV2(candidate, policy);
  const holderContext = [
    holders.find((holder) => holder.side === candidate.side),
    holders.find((holder) => holder.side !== candidate.side),
  ].flatMap((holder) =>
    holder
      ? [
          {
            side: holder.side,
            eventExposure: holderEventExposure(
              holder,
              candidate.market.eventId,
            ),
            specialization: compactHolderResearchSpecializationV2(
              holder,
              policy,
            ),
            activityContext: holderResearchPromptActivityContext(holder),
          },
        ]
      : [],
  );
  return {
    key: candidate.key,
    contract: buildHolderResearchPromptContractV2(candidate),
    decisionFeatures: contracts.features,
    holderContext,
    presentation: contracts.presentation.presentation,
    evidenceMetrics: contracts.evidenceMetrics,
  };
}

export function buildHolderResearchCandidatePromptJsonV2(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  externalResearch: HolderResearchExternalResearchV2,
): Record<string, unknown> {
  const contracts = buildHolderResearchPromptContracts({
    candidate,
    externalResearch,
    policy,
  });
  return {
    key: candidate.key,
    contract: buildHolderResearchPromptContractV2(candidate),
    decisionFeatures: contracts.features,
    presentation: contracts.presentation.presentation,
    evidenceMetrics: contracts.evidenceMetrics,
    holders: selectPromptHoldersV2(candidate, policy).map((holder) =>
      compactPromptHolderV2(holder, policy, candidate.market.eventId),
    ),
    evidence: buildHolderResearchPromptEvidenceRecordsV2(candidate, policy).map(
      ({ sourceId: _sourceId, ...evidence }) => ({
        id: evidence.promptId,
        kind: evidence.kind,
        title: evidence.title,
        text: evidence.summary,
        side: evidence.side,
      }),
    ),
    externalResearch,
  };
}

function compactPromptSide(side: HolderResearchSide) {
  return {
    usd: side.usd,
    wallets: side.wallets,
    openPnl: side.openPnlUsd,
    sharpHolders: side.sharpHolders,
    sharpUsd: side.sharpUsd,
    bestEdge: side.bestEdge,
    bestBets: side.bestSampleCount,
  };
}

function compactPromptMovement(movement: HolderResearchMarketMovementContext) {
  return {
    pYes: movement.yesProbabilityNow,
    priceMovementVersion: HOLDER_RESEARCH_PRICE_MOVEMENT_VERSION,
    probabilityDeltaUnit: "probability (0.01 = 1 percentage point = 1 cent)",
    yesDeltaProbability24h: movement.yesDeltaProbability24h,
    priceReferenceAt: movement.priceMovement?.referenceAt ?? null,
    priceReferenceKind: "hourly_midpoint",
    priceMovementQuality: movement.priceMovement?.quality ?? "missing",
    priceCheckedAt: movement.priceMovement?.checkedAt ?? null,
    yesRelativeReturn24h: movement.priceMovement?.yesRelativeReturn24h ?? null,
    noRelativeReturn24h: movement.priceMovement?.noRelativeReturn24h ?? null,
    vol24h: movement.volume24h,
    dVol24h: movement.volumeChange24h,
    dVolPct24h: movement.volumeChangePct24h,
    liq: movement.liquidity,
    dLiq24h: movement.liquidityChange24h,
    dLiqPct24h: movement.liquidityChangePct24h,
    dOi24h: movement.openInterestChange24h,
    dOiPct24h: movement.openInterestChangePct24h,
    updatedAt: movement.updatedAt,
    prevPYes: movement.previousDecisionYesProbability,
    dYesPrev: movement.yesChangeSincePreviousDecision,
    prevAt: movement.previousDecisionCheckedAt,
  };
}

export function buildHolderResearchMarketSideCopy(
  market: HolderResearchMarketInput,
  side: HolderResearchSideKey,
): MarketSideCopy {
  return buildMarketSideCopy({
    eventDescription: market.eventDescription,
    eventTitle: market.eventTitle,
    marketDescription: market.marketDescription,
    marketSegment: classifyHolderResearchMarketSegment(market),
    marketSlug: market.marketSlug,
    marketTitle: market.marketTitle,
    outcomes: market.outcomes,
    resolutionSource: market.resolutionSource,
    side,
  });
}

function compactHolderResearchSideCopy(copy: MarketSideCopy) {
  return {
    side: copy.side,
    label: copy.sideLabel,
    buttonLabel: copy.buttonLabel,
    priceLabel: copy.priceLabel,
    plainPosition: copy.plainPosition,
    winCondition: copy.winCondition,
    marketLine: copy.marketLine,
    copyKind: copy.copyKind,
    copyVersion: copy.copyVersion,
  };
}

function compactHolderResearchPromptSideCopy(copy: MarketSideCopy) {
  const outcome = holderResearchPromptOutcome(copy);
  return {
    ...compactHolderResearchSideCopy(copy),
    label: outcome.outcomeLabel,
    plainPosition: outcome.plainPosition,
    priceLabel: outcome.outcomeLabel,
  };
}

function buildHolderResearchSideCopies(market: HolderResearchMarketInput) {
  return buildMarketSideCopyPair({
    eventDescription: market.eventDescription,
    eventTitle: market.eventTitle,
    marketDescription: market.marketDescription,
    marketSegment: classifyHolderResearchMarketSegment(market),
    marketSlug: market.marketSlug,
    marketTitle: market.marketTitle,
    outcomes: market.outcomes,
    resolutionSource: market.resolutionSource,
  });
}

function buildHolderResearchPresentation(market: HolderResearchMarketInput) {
  return resolveTelegramMarketPresentation({
    eventDescription: market.eventDescription,
    eventTitle: market.eventTitle,
    marketDescription: market.marketDescription,
    marketSegment: classifyHolderResearchMarketSegment(market),
    marketSlug: market.marketSlug,
    marketTitle: market.marketTitle,
    outcomes: market.outcomes,
    resolutionSource: market.resolutionSource,
    closeTime: market.closeTime,
    expirationTime: market.expirationTime,
    metadata: market.metadata,
  });
}

function buildHolderResearchPromptContracts(input: {
  candidate: HolderResearchCandidate;
  externalResearch?: HolderResearchExternalResearchV2 | null;
  policy: HolderResearchPolicy;
}) {
  const features = buildHolderResearchDecisionFeaturesV2(
    input.candidate,
    input.policy,
  );
  const actor = buildHolderResearchActorSummary({
    candidate: input.candidate,
    evidenceIds: input.candidate.evidence.map((evidence) => evidence.id),
    policy: input.policy,
  });
  return {
    features,
    presentation: buildHolderResearchPresentation(input.candidate.market),
    evidenceMetrics: buildHolderResearchSignalEvidence({
      actor,
      candidate: input.candidate,
      externalResearch: input.externalResearch,
      externalSearchWindowHours: input.policy.externalSearchWindowHours,
      features,
    }),
  };
}

function compactPromptMarket(
  candidate: HolderResearchCandidate,
  mode: HolderResearchPromptMode,
  totalUsd?: number,
) {
  const market = candidate.market;
  const sideCopies = buildHolderResearchSideCopies(market);
  const targetSideCopy = candidate.side ? sideCopies[candidate.side] : null;
  const result: Record<string, unknown> = {
    id: market.marketId,
    evtId: market.eventId,
    venue: market.venue,
    marketType: classifyHolderResearchMarketType(market),
    marketSegment: classifyHolderResearchMarketSegment(market),
    title: market.marketTitle,
    evt: market.eventTitle,
    series: market.seriesTitle,
    labels: {
      YES: holderResearchPromptOutcome(sideCopies.YES).outcomeLabel,
      NO: holderResearchPromptOutcome(sideCopies.NO).outcomeLabel,
    },
    sideCopy: targetSideCopy
      ? compactHolderResearchPromptSideCopy(targetSideCopy)
      : null,
    sideCopies: {
      YES: compactHolderResearchPromptSideCopy(sideCopies.YES),
      NO: compactHolderResearchPromptSideCopy(sideCopies.NO),
    },
    cat: market.category,
    close: market.closeTime,
    expires: market.expirationTime,
    pYes: market.yesProbability,
    live: market.livePriceCheck
      ? {
          fresh: market.livePriceCheck.fresh,
          pYes: market.livePriceCheck.yesProbability,
          buy: market.livePriceCheck.sideBuyPrices,
          blockers: market.livePriceCheck.blockersBySide,
        }
      : null,
    usdTracked: totalUsd ?? market.sides.YES.usd + market.sides.NO.usd,
    recentUsd: market.recentActivityUsd,
    recentAt: market.recentActivityAt,
    crossWallets: market.crossMarketWalletCount,
  };
  // Triage also needs the contract, not only a headline that can hide a
  // threshold, event stage or resolution condition. Reuse loaded text only.
  {
    result.desc = market.marketDescription;
    result.evtDesc = market.eventDescription;
    result.resolve = market.resolutionSource;
  }
  if (market.previousNote) {
    result.prevNote = holderResearchPreviousPublicationPrompt(
      market.previousNote,
    );
    result.meaningfulDeltaReasons = candidate.meaningfulDeltaReasons;
  }
  return result;
}

function compactPromptEvidence(evidence: HolderResearchEvidence) {
  return {
    id: evidence.id,
    kind: evidence.kind,
    title: evidence.title,
    text: clipPromptText(evidence.summary, PROMPT_TEXT_EVIDENCE_MAX),
    rel: evidence.relevance,
  };
}

function selectPromptHolders(
  candidate: HolderResearchCandidate,
  policy?: HolderResearchPromptPolicy,
): HolderResearchHolder[] {
  const limit = policy?.promptHoldersLimit ?? 8;
  if (limit <= 0) return [];
  const selected: HolderResearchHolder[] = [];
  const seen = new Set<string>();
  const add = (holder: HolderResearchHolder | null | undefined) => {
    if (!holder || selected.length >= limit) return;
    const key = `${holder.walletId}:${holder.side}`;
    if (seen.has(key)) return;
    seen.add(key);
    selected.push(holder);
  };

  const supporting = selectedEvidenceHolders(candidate);
  add(supporting[0]);
  if (candidate.side && limit > 1) {
    // Reserve an available opposing view before support fills the prompt cap.
    // Missing detail is not absence: side aggregates still describe the tail.
    add(
      [...candidate.market.holders]
        .filter(
          (holder) => holder.side !== candidate.side && holder.positionUsd > 0,
        )
        .sort(
          (a, b) => promptHolderRank(b, policy) - promptHolderRank(a, policy),
        )[0],
    );
  }
  for (const holder of supporting.slice(1)) add(holder);

  if (candidate.side) {
    const sideHolders = candidate.market.holders
      .filter((holder) => holder.side === candidate.side)
      .sort(
        (a, b) => promptHolderRank(b, policy) - promptHolderRank(a, policy),
      );
    for (const holder of sideHolders) {
      if (policy && !isSharpHolder(holder, policy)) continue;
      add(holder);
    }
  }

  const remaining = [...candidate.market.holders].sort(
    (a, b) => promptHolderRank(b, policy) - promptHolderRank(a, policy),
  );
  for (const holder of remaining) add(holder);
  return selected;
}

function promptHolderRank(
  holder: HolderResearchHolder,
  policy?: HolderResearchPromptPolicy,
): number {
  const sharpBoost =
    policy && isSharpHolder(holder, policy) ? 1_000_000_000 : 0;
  const edgeBoost = (holder.resolvedWinRateEdge30d ?? 0) * 1_000_000;
  return sharpBoost + edgeBoost + holder.positionUsd;
}

export function buildHolderResearchTriageCandidatePromptJson(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPromptPolicy,
  now: Date = new Date(),
): Record<string, unknown> {
  const totalUsd =
    candidate.market.sides.YES.usd + candidate.market.sides.NO.usd;
  const actor = buildHolderResearchActorSummary({
    candidate,
    evidenceIds: candidate.evidence.map((evidence) => evidence.id),
    policy,
  });
  const quality = buildHolderResearchQualityAssessment(candidate, policy);
  const actionability = buildHolderResearchCandidateActionability(
    candidate,
    policy,
  );
  const contracts = buildHolderResearchPromptContracts({ candidate, policy });
  return {
    key: candidate.key,
    currentDate: now.toISOString(),
    bucket: candidate.bucket,
    score: candidate.score,
    side: candidate.side,
    dir: candidate.direction,
    type: candidate.signalType,
    why: candidate.reasons,
    mkt: compactPromptMarket(candidate, "triage", totalUsd),
    move: policy.movementContextEnabled
      ? compactPromptMovement(candidate.market.marketMovementContext)
      : null,
    holderEntry: policy.holderEntryContextEnabled
      ? buildHolderEntryContext(candidate)
      : [],
    actor,
    quality,
    holders: selectPromptHolders(candidate, {
      ...policy,
      promptHoldersLimit: Math.min(policy.promptHoldersLimit, 3),
    }).map((holder) => compactPromptHolder(holder, "holder")),
    triageGate: {
      canLikelyPublish: actionability.isPrimaryResearchCandidate,
      jevHorizonReviewSelected: isJevHorizonReview(candidate, quality),
      latestExactSideHolderActivityAt:
        candidate.market.latestSharpSideActivityAt ?? null,
      supportOnly: actionability.supportOnly,
      actionPrice: actionability.estimatedActionPrice,
      hoursToClose: actionability.hoursToClose,
      blockers: actionability.likelyFinalGateBlockers,
      strengths: actionability.selectionStrengths,
      expiryBoost: actionability.expiryBoost,
      actorMode: actor.mode,
      marketSegment: quality.marketSegment,
    },
    presentation: contracts.presentation.presentation,
    evidenceMetrics: contracts.evidenceMetrics,
    sides: {
      YES: compactPromptSide(candidate.market.sides.YES),
      NO: compactPromptSide(candidate.market.sides.NO),
    },
  };
}

export function buildHolderResearchExternalSearchInput(
  candidate: HolderResearchCandidate,
): Record<string, unknown> {
  const targetSide = candidate.side;
  const otherSide =
    targetSide === "YES" ? "NO" : targetSide === "NO" ? "YES" : null;
  const target = targetSide ? candidate.market.sides[targetSide] : null;
  const other = otherSide ? candidate.market.sides[otherSide] : null;
  const sideCopies = buildHolderResearchSideCopies(candidate.market);
  const targetSideCopy = targetSide ? sideCopies[targetSide] : null;
  const topTargetHolder = targetSide
    ? candidate.market.holders
        .filter((holder) => holder.side === targetSide)
        .sort((a, b) => b.positionUsd - a.positionUsd)[0]
    : null;

  return {
    mkt: {
      id: candidate.market.marketId,
      title: candidate.market.marketTitle,
      evt: candidate.market.eventTitle,
      venue: candidate.market.venue,
      cat: candidate.market.category,
      series: candidate.market.seriesTitle,
      labels: {
        YES: holderResearchPromptOutcome(sideCopies.YES).outcomeLabel,
        NO: holderResearchPromptOutcome(sideCopies.NO).outcomeLabel,
      },
      sideCopy: targetSideCopy
        ? compactHolderResearchPromptSideCopy(targetSideCopy)
        : null,
      sideCopies: {
        YES: compactHolderResearchPromptSideCopy(sideCopies.YES),
        NO: compactHolderResearchPromptSideCopy(sideCopies.NO),
      },
      close: candidate.market.closeTime,
      pYes: candidate.market.yesProbability,
      desc: candidate.market.marketDescription,
      evtDesc: candidate.market.eventDescription,
      resolve: candidate.market.resolutionSource,
    },
    signal: {
      bucket: candidate.bucket,
      side: targetSide,
      score: candidate.score,
      why: candidate.reasons,
      sideUsd: target?.usd ?? null,
      sideWallets: target?.wallets ?? null,
      oppUsd: other?.usd ?? null,
      oppWallets: other?.wallets ?? null,
      sideOpenPnl: target?.openPnlUsd ?? null,
      oppOpenPnl: other?.openPnlUsd ?? null,
      sideSharp: target?.sharpHolders ?? null,
      sideSharpUsd: target?.sharpUsd ?? null,
      topHolderUsd: topTargetHolder?.positionUsd ?? null,
      topHolderOpenPnl: topTargetHolder?.openPnlUsd ?? null,
      recentUsd: candidate.market.recentActivityUsd,
      recentAt: candidate.market.recentActivityAt,
      latestExactSideHolderActivityAt:
        candidate.market.latestSharpSideActivityAt ?? null,
    },
    instruction: `Test the exact selected-outcome hypothesis and the strongest contrary explanation using dated facts. Return one short sentence separating support, contradiction and unresolved information. ${HOLDER_RESEARCH_EXTERNAL_SEARCH_SPORTS_WORDING} Public information can explain positioning and remain relevant to the outcome; it does not prove a holder motive. A snapshot is not an entry timestamp. If nothing relevant is found, report the search limitation rather than claiming no public explanation exists.`,
  };
}

export function buildHolderResearchExternalSearchInputV2(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
  researchNeed:
    | "none"
    | "news_timing"
    | "market_context"
    | "resolution_context",
  now: Date = new Date(),
): Record<string, unknown> {
  const features = buildHolderResearchDecisionFeaturesV2(candidate, policy);
  return {
    contract: buildHolderResearchPromptContractV2(candidate),
    market: {
      title: candidate.market.marketTitle,
      eventTitle: candidate.market.eventTitle,
      // Full rules are in contract; avoid a second, formerly truncated copy.
      sideLabel: features.market.sideLabel,
      selectedSide: candidate.side,
      closesAt: candidate.market.closeTime,
      entryPrice: features.market.entryPrice,
    },
    timing: {
      firstActivityAt: features.timing.firstActivityAt,
      lastActivityAt: features.timing.lastActivityAt,
      latestExactSideHolderActivityAt:
        features.timing.latestExactSideHolderActivityAt,
    },
    currentDate: now.toISOString(),
    freshEvidenceWindowHours: policy.externalSearchWindowHours,
    researchNeed,
    instruction: features.gates.jevHorizonReviewSelected
      ? "Establish the current situation and check for a concrete event within the fresh window. For this distant-horizon review, assess a cited event against the exact contract entity, condition and deadline or stage; preserve adverse facts as well as favorable ones and set supportsSelectedSide truthfully. Retain useful structural context even if freshFact is null. Separate event time, publication time and tracker updates. Provide the sourced context and verification limits for the final analyst; do not decide the outcome or infer a new holder purchase."
      : "Use the research question as a lead to understand the current situation for this exact contract. Collect relevant developments, background and conflicting accounts, with source attribution and concrete verification gaps. Prioritize recent events while retaining useful older context. Separate event, publication and page-update times. Leave outcome forecasts and trading conclusions to the final analyst; do not infer holder timing or motives from a position snapshot.",
  };
}

export function buildDeterministicHolderResearchDecision(
  candidate: HolderResearchCandidate,
  policy: HolderResearchPolicy,
): HolderResearchAgentOutputV1 {
  const status =
    candidate.score >= policy.publishMinScore &&
    candidate.bucket !== "concentration_risk" &&
    candidate.bucket !== "event_bridge"
      ? "PUBLISH"
      : candidate.score >= policy.minScore
        ? "CONTEXT"
        : "SKIP";
  const sideCopy = candidate.side
    ? buildHolderResearchMarketSideCopy(candidate.market, candidate.side)
    : null;
  const sideLabel = sideCopy?.sideLabel ?? candidate.side ?? "";
  const titlePrefix =
    candidate.bucket === "sharp_minority"
      ? `Strong minority ${sideLabel}`
      : candidate.bucket === "sharp_split"
        ? "Strong holders on both sides"
        : candidate.bucket === "sharp_side"
          ? `Strong ${sideLabel} holders`
          : candidate.bucket === "clean_disagreement"
            ? "Clean two-sided disagreement"
            : candidate.bucket === "recent_flow"
              ? "Recent holder flow"
              : candidate.bucket === "followup_existing"
                ? "Holder research follow-up"
                : candidate.bucket === "event_bridge"
                  ? "Cross-market holder bridge"
                  : "Holder concentration risk";
  const topEvidence = candidate.evidence.slice(0, 5);
  const totalUsd =
    candidate.market.sides.YES.usd + candidate.market.sides.NO.usd;
  const sideCopies = buildHolderResearchSideCopies(candidate.market);
  const summary = `${sideCopy?.plainPosition ?? candidate.market.marketTitle}: ${formatUsd(totalUsd)} tracked, ${sideCopies.YES.sideLabel} ${formatUsd(candidate.market.sides.YES.usd)} / ${sideCopies.NO.sideLabel} ${formatUsd(candidate.market.sides.NO.usd)}. ${candidate.reasons.join(", ")}.`;

  return {
    version: "holder_research_v1",
    status,
    bucket: candidate.bucket,
    confidence: clamp01(candidate.score),
    signal_type: candidate.signalType,
    direction: candidate.direction,
    headline:
      `${titlePrefix}: ${sideCopy?.plainPosition ?? candidate.market.marketTitle}`.slice(
        0,
        140,
      ),
    summary,
    rationale:
      status === "PUBLISH"
        ? "Internal holder data passes the configured exposure and quality gates."
        : "Candidate is useful context but does not clear the publish gate.",
    execution_priority: "normal",
    execution_priority_reason: "",
    evidence_ids: topEvidence.map((evidence) => evidence.id),
    caveats: [
      "Holder data is snapshot-based and may lag live venue state.",
      "Resolved edge is historical holder quality, not a guarantee for this market.",
    ],
  };
}

export function buildHolderResearchNoteKey(
  candidate: HolderResearchCandidate,
): string {
  return `${candidate.key}:${shortHash(candidate.inputDigest)}`;
}

export function buildHolderResearchWalletTargets(
  candidate: HolderResearchCandidate,
  evidenceIds: string[],
  policy?: Parameters<typeof buildHolderResearchActorSummary>[0]["policy"],
): Array<{
  walletId: string;
  rank: number;
  affinityScore: number;
  meta: Record<string, unknown>;
}> {
  const holders = selectHolderResearchTargetHolders(candidate, evidenceIds);
  const actor = policy
    ? buildHolderResearchActorSummary({ candidate, evidenceIds, policy })
    : null;
  return holders.map((holder, index) => ({
    walletId: holder.walletId,
    rank: 10 + index,
    affinityScore: candidate.score,
    meta: {
      evidenceId: buildHolderEvidenceId(holder),
      actorMode: actor?.mode ?? null,
      credentialBullets:
        actor?.primaryHolder?.walletId === holder.walletId
          ? actor.credentialBullets
          : [],
      holderDescriptor: holderPromptDisplayName(holder) ?? "tracked wallet",
      identityDisplayName: holder.identityDisplayName,
      identityDisplayNameSource: holder.identityDisplayNameSource,
      identityProfileUrl: holder.identityProfileUrl,
      clusterSharpHolders: actor?.cluster?.sharpHolders ?? null,
      clusterSharpUsd: actor?.cluster?.sharpUsd ?? null,
      clusterOpenPnlUsd: actor?.cluster?.openPnlUsd ?? null,
      clusterPnl30dUsd: actor?.cluster?.pnl30dUsd ?? null,
      side: holder.side,
      positionUsd: holder.positionUsd,
      openPnlUsd: holder.openPnlUsd,
      pnl30dUsd: holder.pnl30dUsd,
      resolvedWinRateEdge30d: holder.resolvedWinRateEdge30d,
      resolvedEdgeZScore30d: holder.resolvedEdgeZScore30d,
      resolvedEdgeSampleCount30d: holder.resolvedEdgeSampleCount30d,
      resolvedStakeUsd30d: holder.resolvedStakeUsd30d,
      trades30d: holder.trades30d,
      winRate30d: holder.winRate30d,
      walletKind: holder.walletKind,
      ownerAddress: holder.ownerAddress,
      mmSuspected: holder.mmSuspected,
      marketTypeMetrics30d: holder.marketTypeMetrics30d,
      marketSegmentMetrics30d: holder.marketSegmentMetrics30d,
    },
  }));
}

export function asContextHolderResearchOutput(
  output: HolderResearchAgentOutputV1,
  rationale: string,
): HolderResearchAgentOutputV1 {
  return {
    ...output,
    execution_priority: "normal",
    execution_priority_reason: "",
    rationale,
    status: "CONTEXT",
  };
}

function normalizePublicContextRisk(
  value: unknown,
): HolderResearchPublicContextRisk {
  return value === "confirms_holder" ||
    value === "fully_explains_move" ||
    value === "conflicts_holder"
    ? value
    : "unknown";
}

function hasSameEventConflict(input: {
  candidate: HolderResearchCandidate;
  output: HolderResearchAgentOutputV1;
  policy: HolderResearchPolicy;
  publishedRunDecisions?: Array<{
    candidate: HolderResearchCandidate;
    output: HolderResearchAgentOutputV1;
  }>;
}): boolean {
  const eventId = input.candidate.market.eventId;
  if (!eventId) return false;
  const actionSide = candidateOutputActionSide(
    input.candidate,
    input.output,
    input.policy,
  );
  if (!actionSide) return false;
  return (input.publishedRunDecisions ?? []).some(({ candidate, output }) => {
    if (output.status !== "PUBLISH") return false;
    if (candidate.key === input.candidate.key) return false;
    if (candidate.market.eventId !== eventId) return false;
    if (candidate.market.marketId === input.candidate.market.marketId) {
      return false;
    }
    if (
      buildHolderResearchQualityAssessment(candidate, input.policy)
        .marketType !== "single_game_sports"
    ) {
      return false;
    }
    return (
      candidateOutputActionSide(candidate, output, input.policy) === actionSide
    );
  });
}

function candidateOutputActionSide(
  candidate: HolderResearchCandidate,
  output: HolderResearchAgentOutputV1 | null,
  policy: HolderResearchPolicy,
): HolderResearchSideKey | null {
  const walletTargets = output
    ? buildHolderResearchWalletTargets(candidate, output.evidence_ids, policy)
    : [];
  const holderSide = normalizeSide(walletTargets[0]?.meta.side);
  return candidate.side ?? holderSide;
}

export function adaptHolderResearchFinalOutputV2(input: {
  candidate: HolderResearchCandidate;
  output: HolderResearchFinalOutputV2;
  externalResearch: HolderResearchExternalResearchV2;
  policy: HolderResearchPolicy;
  publishedRunDecisions?: Array<{
    candidate: HolderResearchCandidate;
    output: HolderResearchAgentOutputV1;
  }>;
}): HolderResearchAgentOutputV1 {
  const { candidate, policy } = input;
  const externalResearch = normalizeHolderResearchExternalResearchV2(
    input.externalResearch,
  );
  const features = buildHolderResearchDecisionFeaturesV2(candidate, policy);
  const evidenceAliases = new Map(
    buildHolderResearchPromptEvidenceRecordsV2(candidate, policy).map(
      (evidence) => [evidence.promptId, evidence.sourceId],
    ),
  );
  const evidenceIds = input.output.evidence_ids
    .map((id) => evidenceAliases.get(id) ?? null)
    .filter((id): id is string => id != null);
  const citesSupportingEvidence = evidenceIds.some((id) => {
    const holderEvidence = parseHolderEvidenceId(id);
    return (
      id === `market:${candidate.market.marketId}` ||
      (holderEvidence != null && holderEvidence.side === features.identity.side)
    );
  });
  const evidenceBlocked =
    input.output.evidence_assessment === "mixed" ||
    input.output.evidence_assessment === "contradicted" ||
    input.output.evidence_assessment === "insufficient";
  const timingClaim = [
    input.output.copy?.headline,
    input.output.copy?.why_now,
    ...(input.output.copy?.caveats ?? []),
  ]
    .filter((value): value is string => value != null)
    .join(" ");
  const timingClaimBlocked =
    externalResearch.timing !== "after_holder" &&
    (/(?:before|ahead of|predat(?:e|ed)|earlier than).{0,48}(?:news|headline|report|announcement|public|catalyst)/i.test(
      timingClaim,
    ) ||
      /(?:news|headline|report|announcement|public|catalyst).{0,48}(?:after|later than)/i.test(
        timingClaim,
      ));
  const freshPriceBlocked =
    features.identity.side == null ||
    candidate.market.livePriceCheck == null ||
    !candidate.market.livePriceCheck.fresh ||
    candidate.market.livePriceCheck.sideBuyPrices[features.identity.side] ==
      null ||
    candidate.market.livePriceCheck.blockersBySide[features.identity.side]
      .length > 0;
  const publishRequested = input.output.verdict === "publish";
  const horizonException = assessHolderResearchHorizonException({
    candidate,
    policy,
    externalResearch,
    finalEvidence: input.output.horizonEvidence,
  });
  const publishable =
    publishRequested &&
    input.output.copy != null &&
    evidenceIds.length > 0 &&
    citesSupportingEvidence &&
    (features.gates.publishEligible || horizonException != null) &&
    !evidenceBlocked &&
    !timingClaimBlocked &&
    !freshPriceBlocked;
  const status: HolderResearchStatus = publishable
    ? "PUBLISH"
    : input.output.verdict === "skip"
      ? "SKIP"
      : "CONTEXT";
  const sideCopy = candidate.side
    ? buildHolderResearchMarketSideCopy(candidate.market, candidate.side)
    : null;
  const whyNow = input.output.copy?.why_now ?? input.output.rationale;
  // The headline owns actor/activity; structured card fields own side and price.
  // why_now is schema-bounded to 260 characters: do not prepend or truncate it.
  const summary = whyNow.trim();
  const publicContextRisk =
    externalResearch.verdict === "supports_holder_side"
      ? "confirms_holder"
      : externalResearch.verdict === "supports_opposite_side"
        ? "conflicts_holder"
        : externalResearch.verdict === "already_public"
          ? "fully_explains_move"
          : "unknown";
  const adapted: HolderResearchAgentOutputV1 = {
    version: "holder_research_v1",
    publicationComparison: input.output.publicationComparison,
    editorial_duplicate: input.output.editorial_duplicate === true,
    status,
    bucket: candidate.bucket,
    confidence: clamp01(candidate.score),
    signal_type: candidate.signalType,
    direction: candidate.direction,
    headline:
      input.output.copy?.headline ??
      `${sideCopy?.plainPosition ?? candidate.market.marketTitle} holder context`,
    summary,
    rationale:
      publishRequested && !publishable
        ? `Publication was downgraded by deterministic V2 validation: ${[
            evidenceBlocked ? "evidence" : null,
            timingClaimBlocked ? "research_timing_claim" : null,
            freshPriceBlocked ? "fresh_price" : null,
            !citesSupportingEvidence ? "evidence_side" : null,
            !features.gates.publishEligible ? "gates" : null,
            evidenceIds.length === 0 ? "evidence_ids" : null,
            input.output.copy == null ? "copy" : null,
          ]
            .filter(Boolean)
            .join(", ")}.`
        : input.output.rationale,
    public_context_risk: publicContextRisk,
    horizonEvidence: input.output.horizonEvidence ?? null,
    updateEvidence: input.output.updateEvidence ?? null,
    execution_priority: "normal",
    execution_priority_reason: "",
    evidence_ids:
      evidenceIds.length > 0
        ? evidenceIds
        : candidate.evidence.slice(0, 1).map((evidence) => evidence.id),
    caveats: input.output.copy?.caveats ?? [],
    public_context:
      input.output.verdict === "context"
        ? input.output.public_context
          ? {
              ...input.output.public_context,
              evidence_ids: input.output.public_context.evidence_ids
                .map((id) => evidenceAliases.get(id) ?? id)
                .filter((id) =>
                  candidate.evidence.some((entry) => entry.id === id),
                ),
            }
          : null
        : null,
  };
  return applyHolderResearchPublishQualityGate({
    candidate,
    externalResearch,
    output: adapted,
    policy,
    publishedRunDecisions: input.publishedRunDecisions,
  });
}

export function applyHolderResearchPublishQualityGate(input: {
  candidate: HolderResearchCandidate;
  externalResearch?: HolderResearchExternalResearchV2 | null;
  output: HolderResearchAgentOutputV1;
  policy: HolderResearchPolicy;
  publishedRunDecisions?: Array<{
    candidate: HolderResearchCandidate;
    output: HolderResearchAgentOutputV1;
  }>;
}): HolderResearchAgentOutputV1 {
  const { candidate } = input;
  let { output } = input;
  if (output.status !== "PUBLISH") return output;

  if ((input.externalResearch?.citations.length ?? 0) === 0) {
    const hasUncitedClaim = [
      output.headline,
      output.summary,
      output.rationale,
      ...output.caveats,
    ].some(containsHolderResearchExternalClaim);
    if (hasUncitedClaim) {
      output = {
        ...output,
        caveats: output.caveats.filter(
          (text) => !containsHolderResearchExternalClaim(text),
        ),
        headline: containsHolderResearchExternalClaim(output.headline)
          ? `${candidate.market.marketTitle} holder signal`
          : output.headline,
        public_context_risk: "unknown",
        rationale: containsHolderResearchExternalClaim(output.rationale)
          ? "Uncited external claims were removed; verified holder evidence remains."
          : output.rationale,
        summary: containsHolderResearchExternalClaim(output.summary)
          ? ""
          : output.summary,
      };
    }
  }

  const horizonException = assessHolderResearchHorizonException({
    candidate,
    policy: input.policy,
    externalResearch: input.externalResearch,
    finalEvidence: output.horizonEvidence,
  });
  const deterministicBlocker = evaluateHolderResearchPublishRiskGates({
    candidate,
    policy: input.policy,
    evidenceIds: output.evidence_ids,
  }).find(
    (blocker) =>
      blocker !== "publish_horizon_too_long" || horizonException == null,
  );
  if (deterministicBlocker) {
    const rationaleByBlocker: Partial<
      Record<HolderResearchActionabilityBlocker, string>
    > = {
      research_only_side_exposure:
        "A fresh increase merits investigation, but the side exposure is below the publication floor.",
      research_only_sports_lead:
        "A newly observed sports position merits investigation, not publication without independent confirmation.",
      research_only_crypto_lead:
        "A single crypto position merits investigation but lacks directional confirmation.",
      live_price_missing_side:
        "A side-specific executable entry price was unavailable, so this is context-only.",
      entry_price_below_publish_floor:
        "The executable entry price is below the configured publish floor, so this is context-only.",
      publish_horizon_unknown:
        "The market horizon is unknown, so this is context-only.",
      publish_horizon_too_long:
        "The market resolves beyond the configured publish horizon, so this is context-only.",
      sports_outright_context_only:
        "Sports outright markets are configured as context-only.",
      single_game_sports_cluster_required:
        "Individual matches require a same-side strong-holder cluster or a qualifying specialist in the exact sports segment.",
    };
    return asContextHolderResearchOutput(
      output,
      rationaleByBlocker[deterministicBlocker] ??
        "A deterministic publish gate made this candidate context-only.",
    );
  }

  if (output.direction === "mixed") {
    return asContextHolderResearchOutput(
      output,
      "Mixed holder reads are context-only until they name a clear side.",
    );
  }

  if (
    candidate.lostDirectionalSupport ||
    !PUBLISHABLE_HOLDER_RESEARCH_BUCKETS.has(candidate.bucket)
  ) {
    return asContextHolderResearchOutput(
      output,
      "This holder read is useful context but not a directional publish signal.",
    );
  }

  const walletTargets = buildHolderResearchWalletTargets(
    candidate,
    output.evidence_ids,
    input.policy,
  );
  const holderSide = normalizeSide(walletTargets[0]?.meta.side);
  const actionSide = candidate.side ?? holderSide;
  if (!actionSide) {
    return asContextHolderResearchOutput(
      output,
      "No clear holder-backed side was available for publication.",
    );
  }

  if (sideDirection(actionSide) !== output.direction) {
    return asContextHolderResearchOutput(
      output,
      "The model direction did not match the holder-backed side.",
    );
  }

  if (walletTargets.length === 0) {
    return asContextHolderResearchOutput(
      output,
      "No related holder target was available for publication.",
    );
  }

  const actor = buildHolderResearchActorSummary({
    candidate,
    evidenceIds: output.evidence_ids,
    policy: input.policy,
  });
  if (actor.mode === "none" || actor.credentialBullets.length === 0) {
    return asContextHolderResearchOutput(
      output,
      "No strong holder credential was available for publication.",
    );
  }

  if (!input.policy.qualityGateEnabled) return output;

  const quality = buildHolderResearchQualityAssessment(
    candidate,
    input.policy,
    normalizePublicContextRisk(output.public_context_risk),
  );
  if (quality.riskTags.includes("unsupported_crypto_single")) {
    return asContextHolderResearchOutput(
      output,
      "Single-holder crypto reads need aligned aggregate flow or a same-side cluster before publication.",
    );
  }
  if (quality.riskTags.includes("negative_single_minority")) {
    return asContextHolderResearchOutput(
      output,
      "Single-holder minority bets with negative recent holder PnL are context-only.",
    );
  }
  // The search verdict is evidence to weigh, not a second editorial veto.
  // Final synthesis may retain a specific grounded contrarian thesis. Actual
  // side, credentials, live-position, price and publication checks still apply.
  if (
    quality.marketType === "single_game_sports" &&
    input.policy.singleGameSportsStrictMode
  ) {
    if (hasSameEventConflict(input)) {
      return asContextHolderResearchOutput(
        output,
        "Same-event sports signals were conflicting, so this is context-only.",
      );
    }
    if (
      actor.mode === "sharp_cluster" &&
      quality.actorStrength === "cluster" &&
      quality.credentialStrength === "strong"
    ) {
      return output;
    }
    if (
      actor.mode === "single_holder" &&
      ((quality.actorStrength === "exceptional_single" &&
        quality.credentialStrength === "strong") ||
        sportsPositionProof(candidate, input.policy, output.evidence_ids))
    ) {
      return output;
    }
    return asContextHolderResearchOutput(
      output,
      "Single-game sports requires a sharp cluster or exceptional single holder.",
    );
  }

  return output;
}

function normalizeText(value: string | null | undefined, max: number): string {
  return (value ?? "").trim().replace(/\s+/g, " ").slice(0, max);
}

const HOLDER_RESEARCH_SIGNAL_PRICE_MAX_AGE_MS = 10 * 60_000;

function recordHolderResearchPublicationRejection(
  stats: HolderResearchPersistStats,
  reason: HolderResearchPublicationRejectionReason,
  candidate: HolderResearchCandidate,
): void {
  stats.rejected += 1;
  stats.rejectedByReason[reason] = (stats.rejectedByReason[reason] ?? 0) + 1;
  stats.outcomesByKey[candidate.key] = { status: "rejected", reason };
  console.info("[holder-research] publication rejected", {
    candidateKey: candidate.key,
    marketId: candidate.market.marketId,
    reason,
    side: candidate.side,
    thesisKey: candidate.thesisKey,
  });
}

export async function persistHolderResearchNotes(
  client: PoolClient,
  params: {
    runnerRunId: string;
    decisions: HolderResearchPersistDecision[];
    policy: HolderResearchPolicy;
  },
): Promise<HolderResearchPersistStats> {
  const stats: HolderResearchPersistStats = {
    considered: params.decisions.length,
    persisted: 0,
    rejected: 0,
    rejectedByReason: {},
    skippedExisting: 0,
    superseded: 0,
    errors: 0,
    outcomesByKey: {},
  };

  for (const decision of params.decisions) {
    if (decision.output.status !== "PUBLISH") continue;
    const candidate = decision.candidate;
    if (
      candidate.researchOnly &&
      !relativeHolderEntry(
        candidate,
        params.policy,
        decision.output.evidence_ids,
      )
    ) {
      recordHolderResearchPublicationRejection(
        stats,
        researchOnlyReason(candidate),
        candidate,
      );
      continue;
    }
    let noteKey = buildHolderResearchNoteKey(candidate);
    const actorSummary = buildHolderResearchActorSummary({
      candidate,
      evidenceIds: decision.output.evidence_ids,
      policy: params.policy,
    });
    const decisionFeatures = buildHolderResearchDecisionFeaturesV2(
      candidate,
      params.policy,
    );
    const presentation = buildHolderResearchPresentation(candidate.market);
    const externalResearch = normalizeHolderResearchExternalResearchV2(
      parseHolderResearchExternalResearchV2(
        decision.modelMeta.external_research,
      ),
    );
    const signalEvidence = buildHolderResearchSignalEvidence({
      actor: actorSummary,
      candidate,
      externalResearch,
      externalSearchWindowHours: params.policy.externalSearchWindowHours,
      features: decisionFeatures,
    });

    let commitStarted = false;
    let supersededPrevious = false;
    try {
      await client.query("begin");
      await client.query(
        `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
        [candidate.thesisKey],
      );
      const publicationNow = new Date();
      // A new delivery during model work changes the editorial baseline, not
      // the price/position baseline of an existing same-side thread.
      if (params.policy.sideChangeRequiresEvidence) {
        const currentHistory = (
          await loadHolderPublicHistory(
            client,
            [candidate.market.marketId],
            publicationNow,
          )
        ).get(candidate.market.marketId) ?? {
          status: "unavailable" as const,
          items: [],
        };
        if (
          !publicHistoryBaselineMatches(
            candidate.publicationHistory ?? {
              status: "unavailable",
              items: [],
            },
            currentHistory,
          )
        ) {
          recordHolderResearchPublicationRejection(
            stats,
            candidate.publicationHistory?.status === "ok"
              ? "publication_baseline_changed"
              : "publication_history_unavailable",
            candidate,
          );
          await client.query("rollback");
          continue;
        }
        const comparison = assessHolderCandidateSideChange(
          candidate,
          decision.output,
          params.policy,
          externalResearch,
        );
        if (!comparison.allowed) {
          recordHolderResearchPublicationRejection(
            stats,
            comparison.reason as HolderResearchPublicationRejectionReason,
            candidate,
          );
          await client.query("rollback");
          continue;
        }
      }
      const walletTargets = buildHolderResearchWalletTargets(
        candidate,
        decision.output.evidence_ids,
        params.policy,
      );
      const leadTarget = walletTargets[0];
      const sportsProofs = {
        sportsSpecialistV1: sportsSpecialistProof(
          candidate,
          params.policy,
          decision.output.evidence_ids,
        ),
        sportsPositionV1: sportsPositionProof(
          candidate,
          params.policy,
          decision.output.evidence_ids,
          publicationNow,
        ),
      };
      if (
        (candidate.side &&
          sportsDeliveryBlocked(
            {
              marketId: candidate.market.marketId,
              marketSegment: classifyHolderResearchMarketSegment(
                candidate.market,
              ),
              createdAt: publicationNow.toISOString(),
              holderWalletId: leadTarget?.walletId,
              holderSide: normalizeSide(leadTarget?.meta.side),
              holderActorMode: leadTarget ? actorSummary.mode : null,
              holderClusterSharpHolders:
                actorSummary.cluster?.sharpHolders ?? null,
              holderClusterSharpUsd: actorSummary.cluster?.sharpUsd ?? null,
              metrics: sportsProofs,
            },
            candidate.side,
            parseHolderPublicationPolicy(params.policy),
          )) ||
        evaluateHolderResearchPublishRiskGates({
          candidate,
          policy: params.policy,
          evidenceIds: decision.output.evidence_ids,
          now: publicationNow,
        }).includes("single_game_sports_cluster_required")
      ) {
        recordHolderResearchPublicationRejection(
          stats,
          "single_game_sports_cluster_required",
          candidate,
        );
        await client.query("rollback");
        continue;
      }
      const currentDecisionSnapshot = buildHolderResearchDecisionSnapshot(
        candidate,
        params.policy,
      );
      const telegramMarketIdentity: TelegramMarketIdentityV1 | null =
        candidate.side
          ? buildTelegramMarketIdentityV1({
              asOf: publicationNow,
              eventId: candidate.market.eventId,
              eventTitle: candidate.market.eventTitle,
              marketId: candidate.market.marketId,
              marketTitle: candidate.market.marketTitle,
              presentation: presentation.presentation,
              selectedSide: candidate.side,
              venue: candidate.market.venue,
            })
          : null;
      if (!telegramMarketIdentity) {
        recordHolderResearchPublicationRejection(
          stats,
          "missing_market_identity",
          candidate,
        );
        await client.query("rollback");
        continue;
      }
      const priceSnapshotResult = buildSignalPriceSnapshotV1({
        marketId: candidate.market.marketId,
        maxAgeMs: HOLDER_RESEARCH_SIGNAL_PRICE_MAX_AGE_MS,
        now: publicationNow,
        selectedSide: telegramMarketIdentity.selectedSide,
        tops: candidate.market.livePriceCheck?.tops ?? {
          YES: null,
          NO: null,
        },
        venue: candidate.market.venue,
      });
      if (!priceSnapshotResult.ok) {
        recordHolderResearchPublicationRejection(
          stats,
          priceSnapshotResult.reason,
          candidate,
        );
        await client.query("rollback");
        continue;
      }
      const signalPriceSnapshot: SignalPriceSnapshotV1 =
        priceSnapshotResult.value;
      const previous = await client.query<{
        decision_snapshot: unknown;
        id: string;
        created_at: Date | string;
        revision_number: number;
        root_note_id: string;
        status: string;
        external_research: unknown;
      }>(
        `
          select
            n.id,
            n.created_at,
            case
              when n.lineage->>'revision_number' ~ '^[0-9]+$'
                then (n.lineage->>'revision_number')::integer
              else 0
            end as revision_number,
            coalesce(n.lineage->>'thesis_root_note_id', n.id::text) as root_note_id,
            n.lineage->'decision_snapshot' as decision_snapshot,
            n.model_meta->'external_research' as external_research,
            n.status
          from ai_notes n
          where n.note_type = 'signal'
            and n.producer_type = 'holder_research'
            and n.lineage ? 'thesis_key'
            and n.lineage->>'thesis_key' = $1
            and n.status in ('active', 'superseded')
          order by n.created_at desc, n.id desc
          limit 1
        `,
        [candidate.thesisKey],
      );
      const previousNote = previous.rows[0] ?? null;
      const previousCreatedAtMs = previousNote
        ? new Date(previousNote.created_at).getTime()
        : Number.NaN;
      if (
        previousNote &&
        Number.isFinite(previousCreatedAtMs) &&
        Date.now() - previousCreatedAtMs <
          params.policy.noteCooldownHours * 3_600_000
      ) {
        stats.skippedExisting += 1;
        stats.outcomesByKey[candidate.key] = { status: "skipped_existing" };
        await client.query("rollback");
        continue;
      }
      const revisionKind = previousNote ? "research_update" : "initial";
      const revisionNumber = (previousNote?.revision_number ?? -1) + 1;
      let holderResearchUpdate: HolderResearchUpdateV1 | null = null;
      if (revisionKind === "research_update") {
        const previousDecisionSnapshot = parseDecisionSnapshot(
          previousNote?.decision_snapshot,
        );
        if (!previousNote || !previousDecisionSnapshot) {
          recordHolderResearchPublicationRejection(
            stats,
            "missing_baseline",
            candidate,
          );
          await client.query("rollback");
          continue;
        }
        const updateResult = buildHolderResearchUpdateV1({
          baselineAsOf:
            previousNote.created_at instanceof Date
              ? previousNote.created_at.toISOString()
              : new Date(previousNote.created_at).toISOString(),
          baselineNoteId: previousNote.id,
          candidateMeaningfulReasons: candidate.meaningfulDeltaReasons,
          current: currentDecisionSnapshot,
          currentPrice: signalPriceSnapshot,
          evaluatedAt: publicationNow.toISOString(),
          holderWalletId: actorSummary.primaryHolder?.walletId ?? null,
          materiality: {
            minMeaningfulHolderPctDelta:
              params.policy.minMeaningfulHolderPctDelta,
            minMeaningfulHolderUsdDelta:
              params.policy.minMeaningfulHolderUsdDelta,
            minMeaningfulOddsDelta: params.policy.minMeaningfulOddsDelta,
            minMeaningfulSidePctDelta: params.policy.minMeaningfulSidePctDelta,
            minMeaningfulSideUsdDelta: params.policy.minMeaningfulSideUsdDelta,
            strongPriceMoveCents: 5,
          },
          previous: previousDecisionSnapshot,
          selectedSide: telegramMarketIdentity.selectedSide,
          thesisKey: candidate.thesisKey,
          externalResearch,
          externalFactEvidence: decision.output.updateEvidence,
          previousExternalResearch: previousNote.external_research,
        });
        if (!updateResult.ok) {
          recordHolderResearchPublicationRejection(
            stats,
            updateResult.reason,
            candidate,
          );
          await client.query("rollback");
          continue;
        }
        const duplicate = await client.query<{ exists: boolean }>(
          `
            select true as exists
            from ai_notes n
            where n.note_type = 'signal'
              and n.producer_type = 'holder_research'
              and n.lineage ? 'thesis_key'
              and n.lineage->>'thesis_key' = $1
              and n.metrics #>> '{holderResearchUpdateV1,fingerprint}' = $2
            limit 1
          `,
          [candidate.thesisKey, updateResult.value.fingerprint],
        );
        if (duplicate.rows[0]?.exists) {
          recordHolderResearchPublicationRejection(
            stats,
            "duplicate_delta",
            candidate,
          );
          await client.query("rollback");
          continue;
        }
        holderResearchUpdate = updateResult.value;
        // Two genuinely different updates can share an unchanged position
        // digest; the verified update identity, not model prose, deduplicates.
        noteKey = `${noteKey}:update:${holderResearchUpdate.fingerprint}`;
      }
      const holderResearchPublicationAudit: HolderResearchPublicationAuditV1 = {
        baselineNoteId: holderResearchUpdate?.baselineNoteId ?? null,
        primaryReason: holderResearchUpdate?.primaryReason.kind ?? "initial",
        priceSnapshotAsOf: signalPriceSnapshot.asOf,
        status: "accepted",
        updateFingerprint: holderResearchUpdate?.fingerprint ?? null,
        version: 1,
      };
      const signalSnapshot =
        revisionKind === "initial"
          ? await buildHolderResearchSignalSnapshot(client, {
              marketId: candidate.market.marketId,
              side: candidate.side,
              direction: decision.output.direction,
            })
          : null;
      const sideCopy = candidate.side
        ? buildHolderResearchMarketSideCopy(candidate.market, candidate.side)
        : null;
      const inserted = await client.query<{ id: string }>(
        `
          insert into ai_notes (
            note_key,
            note_type,
            status,
            title,
            description,
            rationale,
            source_kind,
            source_id,
            producer_type,
            producer_run_id,
            lineage,
            signal_type,
            direction,
            confidence,
            reason_codes,
            metrics,
            model_meta
          ) values (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15::jsonb,$16::jsonb,$17::jsonb
          )
          on conflict (note_key) do nothing
          returning id
        `,
        [
          noteKey,
          "signal",
          "active",
          normalizeText(decision.output.headline, 320) || "Holder signal",
          normalizeText(decision.output.summary, 1_000),
          normalizeText(decision.output.rationale, 1_000) || null,
          "market",
          candidate.market.marketId,
          "holder_research",
          params.runnerRunId,
          JSON.stringify({
            candidate_key: candidate.key,
            thesis_key: candidate.thesisKey,
            thesis_root_note_id: previousNote?.root_note_id ?? null,
            revision_kind: revisionKind,
            revision_number: revisionNumber,
            meaningful_delta_reasons: candidate.meaningfulDeltaReasons,
            decision_snapshot: currentDecisionSnapshot,
            input_digest: candidate.inputDigest,
            bucket: candidate.bucket,
            side: candidate.side,
            event_id: candidate.market.eventId,
          }),
          decision.output.signal_type,
          decision.output.direction,
          decision.output.confidence,
          JSON.stringify(candidate.reasons),
          JSON.stringify({
            score: candidate.score,
            bucket: candidate.bucket,
            side: candidate.side,
            sideCopy: sideCopy ? compactHolderResearchSideCopy(sideCopy) : null,
            telegramPresentation: presentation.presentation,
            telegramPresentationDiagnostics: presentation.diagnostics,
            telegramMarketIdentityV1: telegramMarketIdentity,
            ...sportsProofs,
            signalPriceSnapshotV1: signalPriceSnapshot,
            socialInstrumentV1: buildSocialInstrument({
              marketId: candidate.market.marketId,
              venue: candidate.market.venue,
              outcome: telegramMarketIdentity.selectedSide,
              tokenId:
                candidate.market.livePriceCheck?.tops?.[
                  telegramMarketIdentity.selectedSide
                ]?.tokenId ?? null,
              expiry: candidate.market.expirationTime,
              metadata: candidate.market.metadata,
              limitlessPositionContract: resolveLimitlessPositionContract(),
            }),
            holderResearchUpdateV1: holderResearchUpdate,
            holderPublicationComparisonV1: {
              version: 1,
              comparison: decision.output.publicationComparison ?? null,
              assessment: assessHolderCandidateSideChange(
                candidate,
                decision.output,
                params.policy,
                externalResearch,
              ),
            },
            holderResearchPublicationAuditV1: holderResearchPublicationAudit,
            signalEvidence,
            signalEvidenceVersion: 1,
            publicationDecisionV1: HOLDER_RESEARCH_PUBLICATION_DECISION_V1,
            hunchStrengthV1: classifyHolderResearchHunchStrength({
              candidate,
              output: decision.output,
              policy: params.policy,
            }),
            quality: buildHolderResearchQualityAssessment(
              candidate,
              params.policy,
            ),
            market: {
              id: candidate.market.marketId,
              venue: candidate.market.venue,
              yesProbability: candidate.market.yesProbability,
              recentActivityUsd: candidate.market.recentActivityUsd,
              crossMarketWalletCount: candidate.market.crossMarketWalletCount,
            },
            signalSnapshot,
            sides: candidate.market.sides,
          }),
          JSON.stringify({
            ...decision.modelMeta,
            update_evidence: decision.output.updateEvidence ?? null,
            caveats: decision.output.caveats,
            primary_holder_credentials: actorSummary,
            evidence_refs: candidate.evidence.map((evidence) => ({
              evidence_id: evidence.id,
              headline: evidence.title,
              source_url: null,
              source_domain: "hunch.internal",
              published_at: null,
              confirmation: "confirmed",
              relevance: evidence.relevance,
            })),
          }),
        ],
      );

      const noteId = inserted.rows[0]?.id ?? null;
      if (!noteId) {
        stats.skippedExisting += 1;
        stats.outcomesByKey[candidate.key] = { status: "skipped_existing" };
        await client.query("rollback");
        continue;
      }

      const rootNoteId = previousNote?.root_note_id ?? noteId;
      await client.query(
        `
          update ai_notes
          set lineage = jsonb_set(
            lineage,
            '{thesis_root_note_id}',
            to_jsonb($1::text),
            true
          )
          where id = $2
        `,
        [rootNoteId, noteId],
      );

      await client.query(
        `
          insert into ai_note_targets (
            note_id,
            target_kind,
            target_id,
            is_primary,
            target_rank,
            affinity_score,
            target_meta
          ) values ($1,$2,$3,$4,$5,$6,$7::jsonb)
          on conflict (note_id, target_kind, target_id) do nothing
        `,
        [
          noteId,
          "market",
          candidate.market.marketId,
          true,
          0,
          candidate.score,
          JSON.stringify({
            marketTitle: candidate.market.marketTitle,
            venue: candidate.market.venue,
            bucket: candidate.bucket,
            side: candidate.side,
          }),
        ],
      );

      if (candidate.market.eventId) {
        await client.query(
          `
            insert into ai_note_targets (
              note_id,
              target_kind,
              target_id,
              is_primary,
              target_rank,
              affinity_score,
              target_meta
            ) values ($1,$2,$3,$4,$5,$6,$7::jsonb)
            on conflict (note_id, target_kind, target_id) do nothing
          `,
          [
            noteId,
            "event",
            candidate.market.eventId,
            false,
            5,
            null,
            JSON.stringify({ eventTitle: candidate.market.eventTitle }),
          ],
        );
      }

      for (const target of walletTargets) {
        await client.query(
          `
            insert into ai_note_targets (
              note_id,
              target_kind,
              target_id,
              is_primary,
              target_rank,
              affinity_score,
              target_meta
            ) values ($1,$2,$3,$4,$5,$6,$7::jsonb)
            on conflict (note_id, target_kind, target_id) do nothing
          `,
          [
            noteId,
            "wallet",
            target.walletId,
            false,
            target.rank,
            target.affinityScore,
            JSON.stringify(target.meta),
          ],
        );
      }

      const trackingVenue =
        candidate.market.venue === "polymarket" ||
        candidate.market.venue === "limitless" ||
        candidate.market.venue === "kalshi"
          ? candidate.market.venue
          : null;
      if (
        trackingVenue &&
        walletTargets.length > 0 &&
        (await resolveWalletTrackingSubjectsEnabled(client))
      ) {
        await upsertWalletTrackingSubjects(
          client,
          walletTargets.map((target, index) => ({
            walletId: target.walletId,
            venue: trackingVenue,
            source: "signal_candidate",
            priority: 250 + Math.max(0, walletTargets.length - index),
            reason: "holder_research_signal_candidate",
            metadata: {
              noteId,
              noteKey,
              marketId: candidate.market.marketId,
              side:
                candidate.side ??
                (typeof target.meta.side === "string"
                  ? target.meta.side
                  : null),
              score: candidate.score,
              evidenceId:
                typeof target.meta.evidenceId === "string"
                  ? target.meta.evidenceId
                  : null,
            },
            selectedAt: new Date(),
          })),
        );
      }

      for (const evidence of candidate.evidence) {
        if (!decision.output.evidence_ids.includes(evidence.id)) continue;
        await client.query(
          `
            insert into ai_note_evidence (note_id, evidence_id, relevance)
            values ($1, $2, $3)
            on conflict (note_id, evidence_id) do nothing
          `,
          [noteId, evidence.id, evidence.relevance],
        );
      }

      const previousId =
        previousNote?.status === "active" ? previousNote.id : null;
      if (previousId) {
        await client.query(
          `update ai_notes set status = 'superseded', updated_at = now() where id = $1`,
          [previousId],
        );
        await client.query(
          `update ai_notes set supersedes_note_id = $1, updated_at = now() where id = $2 and supersedes_note_id is null`,
          [previousId, noteId],
        );
        supersededPrevious = true;
      }

      commitStarted = true;
      await client.query("commit");
      stats.persisted += 1;
      if (supersededPrevious) stats.superseded += 1;
      stats.outcomesByKey[candidate.key] = {
        status: "persisted",
        frozenIdentity: telegramMarketIdentity,
      };
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      stats.errors += 1;
      stats.outcomesByKey[candidate.key] = {
        status: "error",
        ...(commitStarted ? { reason: "commit_outcome_unknown" } : {}),
      };
      console.warn("[holder-research] failed to persist note", {
        error: error instanceof Error ? error.message : String(error),
        candidateKey: decision.candidate.key,
      });
    }
  }

  return stats;
}

/** Private comparison metadata, never a public probability or publication gate. */
export type HolderContextFactsV1 = {
  version: 1;
  copyVersion: string;
  complete: boolean;
  observedAt: string;
  identity: string;
  sources: string;
  trackRecordPnlUsd: Record<string, number | null>;
  holderPositionUsd: Record<string, number | null>;
  snapshot: HolderResearchDecisionSnapshot;
};

// Deduplication may only suppress work with a complete, comparable baseline.
// The legacy decision-cache parser intentionally accepts older snapshots;
// that is not sufficient evidence to declare two public contexts unchanged.
function validContextSnapshot(
  value: unknown,
): value is HolderResearchDecisionSnapshot {
  const row = objectRecord(value);
  const finite = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  const nonNegative = (v: unknown) => finite(v) && (v as number) >= 0;
  const probability = (v: unknown) => nonNegative(v) && (v as number) <= 1;
  const text = (v: unknown) => typeof v === "string" && v.length > 0;
  const side = (v: unknown) => v === "YES" || v === "NO";
  const positions = row.publicComparisonPositions;
  const holders = row.evidenceHolders;
  if (
    row.version !== 1 ||
    row.priceMovementVersion !== HOLDER_RESEARCH_PRICE_MOVEMENT_VERSION ||
    !text(row.marketId) ||
    !(side(row.side) || row.side === null) ||
    row.key !==
      buildHolderResearchThesisKey(
        row.marketId as string,
        row.side as HolderResearchSideKey | null,
      ) ||
    !(row.eventId === null || text(row.eventId)) ||
    !(row.publicBaselineNoteId === null || text(row.publicBaselineNoteId)) ||
    !probability(row.yesProbability) ||
    !nonNegative(row.recentActivityUsd) ||
    !nonNegative(row.crossMarketWalletCount) ||
    !Array.isArray(positions) ||
    !positions.length ||
    !Array.isArray(holders) ||
    !holders.length
  )
    return false;
  const sides = objectRecord(row.sides);
  for (const key of SIDE_KEYS) {
    const exposure = objectRecord(sides[key]);
    if (
      ![
        exposure.usd,
        exposure.wallets,
        exposure.sharpHolders,
        exposure.sharpUsd,
      ].every(nonNegative) ||
      !(exposure.openPnlUsd === null || finite(exposure.openPnlUsd))
    )
      return false;
  }
  const positionKeys = new Set<string>();
  for (const raw of positions) {
    const position = objectRecord(raw);
    if (
      !text(position.walletId) ||
      !side(position.side) ||
      !nonNegative(position.positionShares) ||
      !probability(position.currentPrice) ||
      typeof position.strong !== "boolean" ||
      typeof position.observedAt !== "string" ||
      !Number.isFinite(Date.parse(position.observedAt))
    )
      return false;
    const key = `${position.walletId}:${position.side}`;
    if (positionKeys.has(key)) return false;
    positionKeys.add(key);
  }
  for (const raw of holders) {
    const holder = objectRecord(raw);
    if (
      !positionKeys.has(`${holder.walletId}:${holder.side}`) ||
      !nonNegative(holder.positionUsd) ||
      !(holder.openPnlUsd === null || finite(holder.openPnlUsd)) ||
      !Array.isArray(holder.relatedOpenPositions)
    )
      return false;
    for (const item of holder.relatedOpenPositions) {
      const related = objectRecord(item);
      if (
        !text(related.marketId) ||
        !side(related.side) ||
        !nonNegative(related.positionUsd)
      )
        return false;
    }
  }
  return true;
}

export function usableHolderContextFacts(
  value: unknown,
): value is HolderContextFactsV1 {
  const row = objectRecord(value);
  const pnl = objectRecord(row.trackRecordPnlUsd);
  const positions = objectRecord(row.holderPositionUsd);
  return (
    row.version === 1 &&
    row.copyVersion === INTEL_ACTIVITY_COPY_VERSION &&
    row.complete === true &&
    typeof row.observedAt === "string" &&
    Number.isFinite(Date.parse(row.observedAt)) &&
    typeof row.identity === "string" &&
    /^[a-f0-9]{64}$/.test(row.identity) &&
    typeof row.sources === "string" &&
    /^[a-f0-9]{64}$/.test(row.sources) &&
    validContextSnapshot(row.snapshot) &&
    Object.values(pnl).every(
      (v) => v === null || (typeof v === "number" && Number.isFinite(v)),
    ) &&
    Object.keys(positions).length > 0 &&
    Object.values(positions).every(
      (v) =>
        v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0),
    ) &&
    row.snapshot.evidenceHolders.every(
      (h) =>
        Object.hasOwn(pnl, `${h.walletId}:${h.side}`) &&
        Object.hasOwn(pnl, `${h.walletId}:${h.side}:open`) &&
        Object.hasOwn(positions, `${h.walletId}:${h.side}`),
    )
  );
}

export function buildHolderContextFacts(input: {
  candidate: HolderResearchCandidate;
  policy: HolderResearchPolicy;
  externalResearch: HolderResearchExternalResearchV2 | null;
  backgroundSources?: Array<{
    materialUpdate?: boolean;
    sourceUrl: string | null;
    publishedAt: string | null;
    confirmation?: string;
    title?: string;
    summary?: string;
  }>;
  now?: Date;
}): HolderContextFactsV1 {
  const { candidate, policy } = input;
  const selectedSides = candidate.side ? [candidate.side] : SIDE_KEYS;
  const instruments = selectedSides.map((outcome) =>
    buildSocialInstrument({
      marketId: candidate.market.marketId,
      venue: candidate.market.venue,
      outcome,
      tokenId:
        candidate.market.livePriceCheck?.tops?.[outcome]?.tokenId ?? null,
      expiry: candidate.market.expirationTime,
      metadata: candidate.market.metadata,
      limitlessPositionContract: resolveLimitlessPositionContract(),
    }),
  );
  const snapshot = buildHolderResearchDecisionSnapshot(candidate, policy);
  const digest = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const research = input.externalResearch;
  const date = (value: string | null | undefined) =>
    value && Number.isFinite(Date.parse(value))
      ? new Date(value).toISOString()
      : (value ?? null);
  const briefOdds = research?.comparableOdds;
  const canonicalOdds = briefOdds
    ? {
        side: briefOdds.side,
        probabilityMin: briefOdds.probabilityMin,
        probabilityMax: briefOdds.probabilityMax,
        asOf: date(briefOdds.asOf),
        sources: [...new Set(briefOdds.sources.map((s) => s.url))].sort(),
      }
    : null;
  // Opposing prompt-visible holders also matter to a disagreement context.
  const holders = candidate.market.holders;
  const credentials = holders
    .map((h) => [
      h.walletId,
      h.side,
      holderPromptDisplayName(h),
      h.resolvedEdgeSampleCount30d,
      roundDecisionNumber(h.resolvedWinRateEdge30d, 4),
      roundDecisionNumber(h.resolvedEdgeZScore30d, 4),
      h.resolvedStakeUsd30d,
      h.trades30d,
      roundDecisionNumber(h.winRate30d, 4),
    ])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  // A failed lookup says nothing about outside facts. It may only match an
  // earlier context based on the same locally available evidence, not a prior
  // successful search. Never promote a failure to no_evidence or a verdict.
  const sources = {
    status: research?.status ?? "not_requested",
    verdict: research?.status === "ok" ? research.verdict : null,
    // Search prose is generated afresh. Keep the facts, not their retelling.
    brief: research?.status === "ok" ? [research.timing, canonicalOdds] : null,
    freshFact:
      research?.status === "ok" &&
      research.freshFact &&
      !research.freshFact.trackerUpdateOnly
        ? {
            sourceUrl: research.freshFact.sourceUrl,
            eventAt: date(research.freshFact.eventAt),
            matchesExactContract: research.freshFact.matchesExactContract,
            supportsSelectedSide: research.freshFact.supportsSelectedSide,
            // With no event identity keep text: two undated developments
            // on a rolling page cannot safely be assumed identical.
            undated: research.freshFact.eventAt
              ? null
              : research.freshFact.fact,
          }
        : null,
    citations:
      research?.status === "ok"
        ? [
            ...new Set(
              research.citations.map((s) =>
                JSON.stringify([s.url, date(s.publishedAt)]),
              ),
            ),
          ].sort()
        : [],
    background: [
      ...new Set(
        (input.backgroundSources ?? [])
          .filter((s) => s.sourceUrl && s.materialUpdate !== false)
          .map((s) =>
            JSON.stringify([
              s.sourceUrl,
              date(s.publishedAt),
              s.confirmation ?? null,
              s.title?.replace(/\s+/g, " ").trim() ?? null,
              s.summary?.replace(/\s+/g, " ").trim() ?? null,
            ]),
          ),
      ),
    ].sort(),
  };
  return {
    version: 1,
    copyVersion: INTEL_ACTIVITY_COPY_VERSION,
    complete:
      !candidate.comparisonPositionsUnavailable &&
      candidate.publicationHistory?.status === "ok" &&
      candidate.market.livePriceCheck?.fresh === true &&
      instruments.every(Boolean) &&
      validContextSnapshot(snapshot),
    observedAt: (input.now ?? new Date()).toISOString(),
    identity: digest([
      candidate.market.marketId,
      candidate.market.eventId,
      candidate.side,
      instruments,
      candidate.market.marketTitle,
      candidate.market.eventTitle,
      candidate.market.marketDescription,
      candidate.market.eventDescription,
      candidate.market.resolutionSource,
      candidate.market.outcomes,
      date(candidate.market.closeTime),
      date(candidate.market.expirationTime),
      credentials,
    ]),
    sources: digest(sources),
    trackRecordPnlUsd: Object.fromEntries(
      holders.flatMap((h) => [
        [`${h.walletId}:${h.side}`, roundDecisionUsd(h.pnl30dUsd)],
        [`${h.walletId}:${h.side}:open`, roundDecisionUsd(h.openPnlUsd)],
      ]),
    ),
    // Known marked values can change even when opposing holders have no shares
    // in the comparison snapshot. This only invalidates context reuse: it is
    // not evidence of buying, selling, or permission to publish a signal.
    holderPositionUsd: Object.fromEntries(
      holders.map((h) => [
        `${h.walletId}:${h.side}`,
        roundDecisionUsd(h.positionUsd),
      ]),
    ),
    snapshot,
  };
}

export function holderContextFactsUnchanged(
  previous: unknown,
  current: HolderContextFactsV1,
  policy: HolderResearchPolicy,
): boolean {
  if (
    !usableHolderContextFacts(previous) ||
    !usableHolderContextFacts(current) ||
    previous.identity !== current.identity ||
    previous.sources !== current.sources ||
    previous.snapshot.key !== current.snapshot.key ||
    previous.snapshot.marketId !== current.snapshot.marketId ||
    previous.snapshot.eventId !== current.snapshot.eventId ||
    previous.snapshot.side !== current.snapshot.side
  )
    return false;
  const pnlChanged = (before: number | null, after: number | null) =>
    before == null || after == null
      ? before !== after
      : Math.sign(before) !== Math.sign(after) ||
        Math.abs(after - before) >= holderDiffThreshold(before, policy);
  if (
    Object.keys(previous.trackRecordPnlUsd).sort().join("|") !==
    Object.keys(current.trackRecordPnlUsd).sort().join("|")
  )
    return false;
  for (const [key, value] of Object.entries(current.trackRecordPnlUsd)) {
    if (pnlChanged(previous.trackRecordPnlUsd[key] ?? null, value))
      return false;
  }
  if (
    Object.keys(previous.holderPositionUsd).sort().join("|") !==
    Object.keys(current.holderPositionUsd).sort().join("|")
  )
    return false;
  for (const [key, value] of Object.entries(current.holderPositionUsd)) {
    if (pnlChanged(previous.holderPositionUsd[key] ?? null, value))
      return false;
  }
  try {
    return (
      researchUpdateDeltaReasons(
        diffHolderResearchDecisionSnapshots(
          previous.snapshot,
          current.snapshot,
          policy,
          previous.observedAt,
        ),
      ).length === 0
    );
  } catch {
    // Incomplete/old comparison metadata must recover through ordinary analysis.
    return false;
  }
}

export const HOLDER_CONTEXT_BASELINES_SQL = `
 SELECT latest_note.source_id,latest_note.lineage->>'side' AS side,
        latest_note.note_type,latest_note.metrics->'contextFactsV1' AS facts
 FROM unnest($1::text[]) requested_market(market_id)
 CROSS JOIN LATERAL (
   SELECT DISTINCT ON (n.lineage->>'side') n.source_id,n.lineage,n.note_type,n.metrics
   FROM ai_notes n WHERE n.source_id=requested_market.market_id
     AND n.producer_type='holder_research' AND n.source_kind='market'
     AND n.status='active' AND n.note_type IN ('signal','context')
   ORDER BY n.lineage->>'side',n.created_at DESC,n.id DESC
 ) latest_note`;

export async function loadHolderContextBaselines(
  client: Queryable,
  marketIds: string[],
) {
  if (marketIds.length > 100) throw new Error("holder_context_batch_too_large");
  if (!marketIds.length) return new Map<string, unknown>();
  const result = await client.query<{
    source_id: string;
    side: string | null;
    note_type: string;
    facts: unknown;
  }>(HOLDER_CONTEXT_BASELINES_SQL, [[...new Set(marketIds)]]);
  return new Map(
    result.rows
      .filter((r) => r.note_type === "context")
      .map((r) => [
        buildHolderResearchThesisKey(
          r.source_id,
          r.side === "YES" || r.side === "NO" ? r.side : null,
        ),
        r.facts,
      ]),
  );
}

export async function persistHolderResearchPublicContext(
  client: PoolClient,
  input: {
    runnerRunId: string;
    decision: HolderResearchPersistDecision;
    policy?: HolderResearchPolicy;
    contextFacts?: HolderContextFactsV1;
  },
): Promise<"persisted" | "unchanged" | "invalid"> {
  const { candidate, output, modelMeta } = input.decision;
  const publicContext = output.public_context;
  if (output.status !== "CONTEXT" || !publicContext) return "invalid";
  const allowedEvidence = new Set(candidate.evidence.map((item) => item.id));
  if (
    (publicContext.evidence_ids.length === 0 &&
      publicContext.source_urls.length === 0) ||
    (publicContext.reason === "public_explanation" &&
      publicContext.source_urls.length === 0) ||
    publicContext.evidence_ids.some((id) => !allowedEvidence.has(id))
  )
    return "invalid";
  const research = normalizeHolderResearchExternalResearchV2(
    parseHolderResearchExternalResearchV2(modelMeta.external_research),
  );
  const citedUrls = research.citations.map((item) => item.url);
  const verifiedSourceUrls = publicContext.source_urls.map((url) =>
    /^https?:\/\//i.test(url)
      ? resolveVerifiedExternalSourceUrl(url, citedUrls)
      : null,
  );
  if (verifiedSourceUrls.some((url) => url === null)) {
    return "invalid";
  }
  const canonicalPublicContext = {
    ...publicContext,
    source_urls: [...new Set(verifiedSourceUrls as string[])],
  };
  const publicSourceCitations = research.citations.filter((citation) =>
    canonicalPublicContext.source_urls.includes(citation.url),
  );
  const publicPayload = {
    headline: canonicalPublicContext.headline,
    summary: canonicalPublicContext.summary,
    caveats: canonicalPublicContext.caveats,
    reason: canonicalPublicContext.reason,
    evidenceIds: [...canonicalPublicContext.evidence_ids].sort(),
    sourceUrls: [...canonicalPublicContext.source_urls].sort(),
    side: candidate.side,
  };
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(publicPayload))
    .digest("hex");
  const publicEvidenceRefs = candidate.evidence
    .filter((evidence) => publicContext.evidence_ids.includes(evidence.id))
    .map((evidence) => ({
      evidence_id: evidence.id,
      headline: evidence.title,
      relevance: evidence.relevance,
    }));
  const noteKey = `holder_context:v1:${createHash("sha256")
    .update(`${input.runnerRunId}:${candidate.key}`)
    .digest("hex")}`;
  try {
    await client.query("begin");
    await client.query(
      `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
      [`holder_context:${candidate.market.marketId}`],
    );
    const { rows: latestRows } = await client.query<{
      id: string;
      note_type: string;
      status: string;
      fingerprint: string | null;
      facts?: unknown;
      result_key?: string | null;
    }>(
      `select id, note_type, status,
              metrics->>'publicFingerprint' as fingerprint,
              metrics->'contextFactsV1' as facts,
              metrics->>'contextResultKeyV1' as result_key
       from ai_notes
       where producer_type = 'holder_research'
         and source_kind = 'market'
         and source_id = $1
         and lineage->>'side' IS NOT DISTINCT FROM $2::text
         and note_type in ('signal', 'context')
         and status <> 'retracted'
         and (note_type = 'context' or (
           metrics #>> '{publicationDecisionV1,status}' = 'PUBLISH'
           and metrics #>> '{publicationDecisionV1,authority}' = 'holder_research_quality_gate'
         ))
       order by created_at desc, id desc
       limit 1`,
      [candidate.market.marketId, candidate.side],
    );
    const latest = latestRows[0];
    const resultKey = JSON.stringify([
      canonicalPublicContext.reason,
      publicPayload.evidenceIds,
      publicPayload.sourceUrls,
    ]);
    const sameFacts =
      !!input.policy &&
      !!input.contextFacts &&
      holderContextFactsUnchanged(
        latest?.facts,
        input.contextFacts,
        input.policy,
      ) &&
      latest?.result_key === resultKey;
    if (
      latest?.note_type === "context" &&
      latest.status === "active" &&
      (latest.fingerprint === fingerprint || sameFacts)
    ) {
      if (
        input.contextFacts &&
        usableHolderContextFacts(input.contextFacts) &&
        (!usableHolderContextFacts(latest.facts) ||
          (latest.fingerprint === fingerprint &&
            !!input.policy &&
            !holderContextFactsUnchanged(
              latest.facts,
              input.contextFacts,
              input.policy,
            )))
      ) {
        // An ordinary analysis can repair legacy/incomplete facts or confirm
        // the same public conclusion after a material change. Advance only in
        // those cases: subthreshold reuse must stay anchored to the old facts.
        // Never alter revision, display order or user read state here.
        await client.query(
          `update ai_notes set metrics=metrics || $2::jsonb
           where id=$1::uuid and status='active' and note_type='context'
             and metrics->>'publicFingerprint'=$3`,
          [
            latest.id,
            JSON.stringify({
              contextFactsV1: input.contextFacts,
              contextResultKeyV1: resultKey,
            }),
            latest.fingerprint,
          ],
        );
      }
      if (latest.status === "active" && publicSourceCitations.length > 0) {
        // Source titles/dates can be filled in without publishing a new note or
        // changing its updated_at, revision identity, or read state.
        await client.query(
          `update ai_notes
           set model_meta = jsonb_set(
             model_meta, '{public_source_citations}', $2::jsonb, true
           )
           where id = $1::uuid
             and status = 'active'
             and note_type = 'context'
             and metrics->>'publicFingerprint' = $3
             and model_meta->'public_source_citations' is distinct from $2::jsonb`,
          [
            latest.id,
            JSON.stringify(publicSourceCitations),
            latest.fingerprint,
          ],
        );
      }
      await client.query("commit");
      return "unchanged";
    }
    const { rows: inserted } = await client.query<{ id: string }>(
      `insert into ai_notes (
         note_key, note_type, status, title, description, rationale,
         source_kind, source_id, producer_type, producer_run_id,
         lineage, signal_type, direction, confidence, reason_codes, metrics, model_meta
       ) values (
         $1, 'context', 'active', $2, $3, null,
         'market', $4, 'holder_research', $5,
         $6::jsonb, null, null, null, '[]'::jsonb, $7::jsonb, $8::jsonb
       ) on conflict (note_key) do nothing returning id`,
      [
        noteKey,
        publicContext.headline,
        publicContext.summary,
        candidate.market.marketId,
        input.runnerRunId,
        JSON.stringify({ candidate_key: candidate.key, side: candidate.side }),
        JSON.stringify({
          publicContextV1: canonicalPublicContext,
          publicFingerprint: fingerprint,
          ...(input.contextFacts
            ? {
                contextFactsV1: input.contextFacts,
                contextResultKeyV1: resultKey,
              }
            : {}),
          market: {
            id: candidate.market.marketId,
            venue: candidate.market.venue,
            eventId: candidate.market.eventId,
          },
        }),
        JSON.stringify({
          caveats: publicContext.caveats,
          evidence_refs: publicEvidenceRefs,
          public_source_citations: publicSourceCitations,
        }),
      ],
    );
    const noteId = inserted[0]?.id;
    if (!noteId) {
      await client.query("commit");
      return "unchanged";
    }
    await client.query(
      `insert into ai_note_targets
       (note_id, target_kind, target_id, is_primary, target_rank, affinity_score, target_meta)
       values ($1, 'market', $2, true, 0, null, $3::jsonb)`,
      [
        noteId,
        candidate.market.marketId,
        JSON.stringify({ side: candidate.side, venue: candidate.market.venue }),
      ],
    );
    for (const target of buildHolderResearchWalletTargets(
      candidate,
      publicContext.evidence_ids,
    ).slice(0, 5)) {
      await client.query(
        `insert into ai_note_targets
         (note_id, target_kind, target_id, is_primary, target_rank,
          affinity_score, target_meta)
         values ($1, 'wallet', $2, false, $3, $4, $5::jsonb)
         on conflict (note_id, target_kind, target_id) do nothing`,
        [
          noteId,
          target.walletId,
          target.rank,
          target.affinityScore,
          JSON.stringify(target.meta),
        ],
      );
    }
    for (const evidenceId of publicContext.evidence_ids) {
      await client.query(
        `insert into ai_note_evidence (note_id, evidence_id, relevance)
         values ($1, $2, null) on conflict do nothing`,
        [noteId, evidenceId],
      );
    }
    const { rows: previousContexts } = await client.query<{ id: string }>(
      `update ai_notes set status = 'superseded', updated_at = now()
       where producer_type = 'holder_research'
         and source_kind = 'market' and source_id = $1
         and note_type = 'context' and status = 'active' and id <> $2
         and lineage->>'side' IS NOT DISTINCT FROM $3::text
       returning id`,
      [candidate.market.marketId, noteId, candidate.side],
    );
    if (previousContexts[0]) {
      await client.query(
        `update ai_notes set supersedes_note_id = $1 where id = $2`,
        [previousContexts[0].id, noteId],
      );
    }
    await client.query("commit");
    return "persisted";
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  }
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function finalYesProbabilityFromResolvedRow(
  row: Pick<
    HolderResearchResolvedNoteRow,
    | "resolved_outcome"
    | "resolved_outcome_pct"
    | "best_bid"
    | "best_ask"
    | "last_price"
  >,
): number | null {
  return resolveHolderResearchFinalYesProbability(row).finalYesProbability;
}

function noteYesProbability(metrics: unknown): number | null {
  const root = objectRecord(metrics);
  const market = objectRecord(root.market);
  return toNumber(market.yesProbability);
}

function evaluationSide(
  direction: string | null,
): HolderResearchSideKey | null {
  if (direction === "up") return "YES";
  if (direction === "down") return "NO";
  return null;
}

function evaluateResolvedSignalRow(
  row: HolderResearchResolvedNoteRow,
): Record<string, unknown> {
  const modelMeta = objectRecord(row.model_meta);
  const actor = objectRecord(modelMeta.primary_holder_credentials);
  const side = evaluationSide(row.direction);
  const noteYes = noteYesProbability(row.metrics);
  const finalYes = finalYesProbabilityFromResolvedRow(row);
  const priceDelta =
    noteYes != null && finalYes != null ? finalYes - noteYes : null;
  const sideAdjustedDelta =
    priceDelta != null && side != null
      ? side === "YES"
        ? priceDelta
        : -priceDelta
      : null;
  const outcome =
    side == null || finalYes == null || (finalYes !== 0 && finalYes !== 1)
      ? "unknown"
      : side === "YES"
        ? finalYes >= 0.5
          ? "correct"
          : "wrong"
        : finalYes <= 0.5
          ? "correct"
          : "wrong";
  const closeMs = toIso(row.close_time)
    ? new Date(toIso(row.close_time) as string).getTime()
    : null;
  const createdMs = new Date(toIso(row.created_at) ?? Date.now()).getTime();
  const hoursToCloseAtNote =
    closeMs != null && Number.isFinite(createdMs)
      ? (closeMs - createdMs) / 3_600_000
      : null;
  const text = buildMarketTypeText({
    category: row.category,
    eventTitle: row.event_title,
    marketTitle: row.market_title,
  });

  return {
    version: 2,
    evaluatedAt: new Date().toISOString(),
    outcome,
    signalSide: side,
    direction: row.direction,
    confidence: toNumber(row.confidence),
    marketId: row.market_id,
    marketType: classifyMarketTypeFromText(text, hoursToCloseAtNote),
    marketSegment: classifyMarketSegmentFromText(text, hoursToCloseAtNote),
    hoursToCloseAtNote,
    noteYesProbability: noteYes,
    finalYesProbability: finalYes,
    priceDelta,
    sideAdjustedPriceDelta: sideAdjustedDelta,
    resolvedOutcome: normalizeSide(row.resolved_outcome),
    resolvedOutcomePct: toNumber(row.resolved_outcome_pct),
    acceptingOrders: row.accepting_orders,
    actorMode: typeof actor.mode === "string" ? actor.mode : null,
    primaryHolderPositionUsd: toNumber(
      objectRecord(actor.primaryHolder).positionUsd,
    ),
    primaryHolderPnl30dUsd: toNumber(
      objectRecord(actor.primaryHolder).pnl30dUsd,
    ),
    primaryHolderOpenPnlUsd: toNumber(
      objectRecord(actor.primaryHolder).openPnlUsd,
    ),
  };
}

function stableEvaluationString(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (!input || typeof input !== "object") return input;
    return Object.fromEntries(
      Object.entries(input as Record<string, unknown>)
        .filter(([key]) => key !== "evaluatedAt")
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, normalize(nested)]),
    );
  };
  return JSON.stringify(normalize(value));
}

function hasSameResolvedEvaluation(
  metrics: unknown,
  evaluation: Record<string, unknown>,
): boolean {
  const previous = objectRecord(objectRecord(metrics).resolvedEvaluation);
  if (Object.keys(previous).length === 0) return false;
  return (
    stableEvaluationString(previous) === stableEvaluationString(evaluation)
  );
}

export async function evaluateResolvedHolderResearchNotes(
  client: Queryable,
  policy: HolderResearchPolicy,
): Promise<HolderResearchResolvedEvaluationStats> {
  const stats: HolderResearchResolvedEvaluationStats = {
    considered: 0,
    evaluated: 0,
    correct: 0,
    wrong: 0,
    unknown: 0,
    errors: 0,
  };
  if (!policy.resolvedEvaluationEnabled) return stats;

  const acceptingSql = buildWalletIntelAcceptingOrdersSql({
    marketAlias: "m",
    eventAlias: "e",
  });
  const { rows } = await client.query<HolderResearchResolvedNoteRow>(
    `
      select
        n.id as note_id,
        n.direction,
        n.confidence,
        n.created_at,
        n.metrics,
        n.model_meta,
        m.id as market_id,
        m.title as market_title,
        e.title as event_title,
        coalesce(m.category, e.category) as category,
        m.close_time,
        m.expiration_time,
        m.best_bid,
        m.best_ask,
        m.last_price,
        m.resolved_outcome,
        m.resolved_outcome_pct::text as resolved_outcome_pct,
        ${acceptingSql} as accepting_orders
      from ai_notes n
      join ai_note_targets t
        on t.note_id = n.id
       and t.target_kind = 'market'
       and t.is_primary = true
      join unified_markets m on m.id = t.target_id
      left join unified_events e on e.id = m.event_id
      where n.note_type = 'signal'
        and n.producer_type = 'holder_research'
        and n.created_at >= now() - ($1::numeric * interval '1 hour')
        and (
          not (coalesce(n.metrics, '{}'::jsonb) ? 'resolvedEvaluation')
          or n.metrics #>> '{resolvedEvaluation,version}' is distinct from '2'
          or (
            n.metrics #>> '{resolvedEvaluation,outcome}' = 'unknown'
            and n.updated_at <= now() - interval '24 hours'
          )
        )
        and (
          m.resolved_outcome is not null
          or m.resolved_outcome_pct is not null
          or not (${acceptingSql})
        )
      order by n.created_at desc, n.id desc
      limit 500
    `,
    [policy.resolvedEvaluationLookbackHours],
  );
  stats.considered = rows.length;

  for (const row of rows) {
    const evaluation = evaluateResolvedSignalRow(row);
    const outcome = evaluation.outcome;
    if (outcome === "correct") stats.correct += 1;
    else if (outcome === "wrong") stats.wrong += 1;
    else stats.unknown += 1;
    if (hasSameResolvedEvaluation(row.metrics, evaluation)) continue;
    try {
      const result = await client.query(
        `
          update ai_notes
          set
            metrics = jsonb_set(
              coalesce(metrics, '{}'::jsonb),
              '{resolvedEvaluation}',
              $2::jsonb,
              true
            ),
            updated_at = now()
          where id = $1::uuid
        `,
        [row.note_id, JSON.stringify(evaluation)],
      );
      const rowCount =
        typeof result.rowCount === "number" ? result.rowCount : 1;
      if (rowCount > 0) stats.evaluated += 1;
    } catch {
      stats.errors += 1;
    }
  }

  return stats;
}

export async function loadHolderResearchCalibrationMemo(
  client: Queryable,
  policy: HolderResearchPolicy,
): Promise<string[]> {
  return loadHolderResearchPerformanceCalibrationMemo(client, policy);
}
