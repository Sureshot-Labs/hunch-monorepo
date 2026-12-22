import assert from "node:assert/strict";
import {
  parseHolderPublicationPolicy,
  validatePendingHolderPublication,
  sportsDeliveryBlocked,
} from "./services/holder-publication-policy.js";
import {
  diverseFirst,
  holderDiscovery,
} from "./services/holder-research-discovery.js";
import {
  sportsPositionProof,
  sportsReviewBlockedAfterRefresh,
  sportsSpecialistProof,
  recheckSportsSpecialist,
  missingSportsRecord,
  sportsRecordBlocker,
  alreadyReviewedBuy,
  freshHolderLead,
  holderChangeBrief,
  holderDirectionalEvidence,
} from "./services/holder-research.js";
import {
  embeddingKey,
  embeddingVectorBuffer,
  LEGACY_EMBEDDING_GENERATION,
} from "@hunch/embeddings";
import { buildMarketPriceState } from "@hunch/shared";
import { buildHolderResearchPriceMovement } from "./services/holder-research-price-movement.js";
import {
  applyEditorialDuplicate,
  buildEventPublicationHistory,
  withEventPublicationHistory,
  type EventPublication,
} from "./services/holder-research-event-publications.js";
import { buildHolderResearchResponseFormat } from "./services/holder-research-request.js";

import { env } from "./env.js";
import {
  buildHolderResearchSystemPrompt,
  buildHolderResearchSystemPromptV2,
  buildHolderResearchTriageSystemPrompt,
  buildHolderResearchTriageSystemPromptV2,
  buildHolderResearchTriageUserPrompt,
  buildHolderResearchTriageUserPromptV2,
  buildHolderResearchUserPrompt,
  buildHolderResearchUserPromptV2,
  holderResearchAgentOutputV1Schema,
  normalizeHolderResearchExternalResearchV2,
  parseHolderResearchAgentOutputV1,
  parseHolderResearchExternalResearchV2,
  parseHolderResearchFinalOutputV2,
  parseHolderResearchTriageOutputV1,
  parseHolderResearchTriageOutputV2,
  type HolderResearchAgentOutputV1,
} from "./schemas/holder-research.js";
import {
  assertHolderResearchEvidenceIdsAllowed,
  buildHolderResearchExternalSearchSystemPrompt,
  buildHolderResearchExternalSearchSystemPromptV2,
  classifyHolderResearchPreTriagePriceIssue,
  applyHolderResearchScreeningQuotes,
  orderHolderBackgroundChecks,
  earlyPriceLast,
  mayRotateHolderJevSide,
  extractCitations,
  extractMarkdownCitations,
  extractExternalResearchFoundSources,
  hasNewDatedHolderBackground,
  protectHolderBallot,
  prioritizeNewHolderBackground,
  stillConfirmedAfterLiveCheck,
  decideEarlyEditorialRepeat,
  maybeWriteDecisionCache,
  orderHolderResearchTriageLookahead,
  prioritizeHolderBooks,
  holderNeedsDatedSource,
  exactRepeatBaseline,
  recentlyReviewedTheses,
  holderQuotePool,
  parseHolderResearchRunArgs,
  parseHolderResearchTriageModelContent,
  parseHolderResearchTriageModelContentV2,
  resolveVerifiedExternalSourceUrl,
  selectHolderResearchTriageFallbackCandidates,
  selectMissingHolderResearchTriageFallback,
  withHolderResearchBackground,
  verifiedHolderBackgroundSourceUrls,
  selectHolderResearchTriageInvestigations,
  runExternalResearch,
  holderResearchModelTestHooks,
  withPolicyOverrides,
  holderChatMeter,
  holderChatEstimate,
} from "./ai-holder-research-run.js";
import {
  holderResearchWalletNotesBodySchema,
  signalsQuerySchema,
} from "./schemas/signals.js";
import {
  adaptHolderResearchFinalOutputV2,
  adjustedHolderResearchSelectionScore,
  applyHolderResearchCooldowns,
  isUnchangedHolderResearchPublication,
  applyHolderResearchLivePriceChecks,
  applyHolderResearchPreviousDecisionContext,
  applyHolderResearchPublishQualityGate,
  assessHolderResearchHorizonException,
  buildHolderResearchActorSummary,
  buildDeterministicHolderResearchDecision,
  buildHolderResearchDecisionCacheRecord,
  relativeHolderEntry,
  holderPaidResearchBlocked,
  relativeHolderLead,
  withHolderPublicComparison,
  reviewedThesisUnchanged,
  buildHolderResearchDecisionCacheKey,
  buildHolderResearchDecisionSnapshot,
  buildHolderResearchDecisionFeaturesV2,
  buildHolderResearchCandidatePromptJson,
  buildHolderResearchCandidatePromptJsonV2,
  buildHolderResearchCandidatesFromMarket,
  buildHolderResearchObservationPool,
  buildHolderResearchExternalSearchInput,
  buildHolderResearchExternalSearchInputV2,
  buildHolderResearchCandidateActionability,
  buildHolderResearchSelectionDiagnostics,
  buildHolderResearchTriageCandidatePromptJson,
  buildHolderResearchTriageCandidatePromptJsonV2,
  buildHolderResearchQualityAssessment,
  buildHolderResearchWalletTargets,
  diffHolderResearchDecisionSnapshots,
  evaluateResolvedHolderResearchNotes,
  evaluateHolderResearchDecisionCache,
  enrichHolderResearchFirstObservedActivity,
  enrichHolderResearchHolderContext,
  holderEventExposure,
  enrichHolderResearchLivePositions,
  holderResearchPublicPositions,
  enrichHolderPublicComparison,
  HOLDER_RESEARCH_EXTERNAL_SEARCH_SPORTS_WORDING,
  isSharpHolder,
  loadHolderResearchCandidateMarkets,
  listHolderResearchPromptEvidenceIdsV2,
  parseHolderResearchCachedDecision,
  persistHolderResearchNotes,
  persistHolderResearchPublicContext,
  selectHolderResearchCandidates,
  type HolderResearchHolder,
  type HolderResearchMarketInput,
  type HolderResearchSide,
} from "./services/holder-research.js";
import {
  availableHolderResearchJevSlots,
  budgetedHolderResearchJevCalls,
  chooseHolderResearchJevCandidates,
  canRecheckHolderLead,
  holderInvestigationReserve,
  parseHolderJevChoice,
  HOLDER_RESEARCH_JEV_MODEL,
  selectHolderResearchJevShortlist,
  capHolderResearchJevEvents,
  planHolderResearchBallot,
  seatHolderResearchBallot,
  rejectedHolderJevSides,
  deferUnchangedJevMiss,
} from "./services/holder-research-jev.js";
import {
  releaseHolderResearchRunLock,
  renewHolderResearchRunLock,
} from "./services/holder-research-run-lock.js";
import {
  loadHolderResearchBackground,
  lastDeliveryForJev,
  parseHolderBackgroundJevProbabilities,
  rankHolderBackground,
  selectHolderBackgroundFromVote,
  reviewedHolderBackground,
  type HolderBackground,
} from "./services/holder-research-background.js";
import {
  buildHolderResearchObservationCalibrationReport,
  buildHolderResearchObservationRankingTelemetryV2,
  loadHolderResearchObservationCalibration,
  loadHolderResearchSupplyHealth,
  persistHolderResearchCandidateObservations,
  summarizeHolderResearchSupply,
} from "./services/holder-research-observations.js";
import {
  getIntelPolicyDefaults,
  getIntelPolicySchema,
  resolveIntelPolicy,
  type HolderResearchPolicy,
} from "./services/runtime-policies.js";
import {
  auditHolderResearchSignalPerformance,
  settledHolderNoteIds,
  buildHolderResearchCalibrationMemoFromItems,
  resolveHolderResearchFinalYesProbability,
  resolveHolderResearchSignalQuote,
  type HolderResearchSignalPerformance,
} from "./services/holder-research-performance.js";
import { classifyMarketTaxonomy } from "./services/market-type-classifier.js";
import { summarizeHolderScorecard } from "./services/holder-research-scorecard.js";
import { buildHolderResearchSignalEvidence } from "./services/holder-research-signal-evidence.js";
import {
  buildHolderResearchUpdateV1,
  buildSignalPriceSnapshotV1,
  buildTelegramMarketIdentityV1,
  hasHolderResearchPublicationDecisionV1,
} from "./services/signal-publication-contract.js";
import {
  loadWalletMarketTaxonomyMetricsMaps,
  selectWalletTaxonomyExactPairs,
} from "./services/wallet-market-type-metrics.js";
import { parseWalletPositionRollupBackfillArgs } from "./wallet-position-rollup-backfill.js";
import { refreshWalletPositionExposure } from "./wallet-intel-refresh.js";
import {
  awaitDepthReceipts,
  depthReceiptDeadline,
} from "./services/market-depth-demand.js";
import {
  reassessHolderThesis,
  holderReplayPool,
  readReplayDepth,
  replayDepths,
  replayModelAnswer,
  replayInput,
  replaySnapshot,
} from "./services/holder-research-replay.js";

function fixtureValue<T>(value: T | null | undefined): T {
  assert.ok(value != null, "expected fixture value");
  return value;
}

function policy(overrides: Partial<HolderResearchPolicy> = {}) {
  return {
    ...getIntelPolicyDefaults("holder_research"),
    maxPublishHorizonHours: 24 * 365 * 10,
    maxPublishHorizonHoursByCategory: {},
    minPublishEntryPrice: 0,
    sportsOutrightPublishMode: "enabled" as const,
    // Legacy quality fixtures; dedicated publication-history tests exercise
    // the new defaults and policy rollback independently.
    singleGameSportsClusterOnly: false,
    sideChangeRequiresEvidence: false,
    ...overrides,
  };
}

function performanceItem(
  overrides: Partial<HolderResearchSignalPerformance> = {},
): HolderResearchSignalPerformance {
  const entryPrice = overrides.entryPrice ?? 0.5;
  const outcome = overrides.outcome ?? "wrong";
  const payout = outcome === "correct" ? 1 : 0;
  return {
    version: 2,
    evaluatedAt: "2026-01-02T00:00:00.000Z",
    noteId: "00000000-0000-4000-8000-000000000100",
    thesisKey: "holder_research:v2:polymarket:test:YES",
    tradeKey: "holder_research:v2:polymarket:test:YES:polymarket:test:YES",
    marketId: "polymarket:test",
    eventId: "polymarket:event-test",
    venue: "polymarket",
    bucket: "sharp_side",
    marketType: "politics_geo",
    marketSegment: "politics_geo",
    actorMode: "single_holder",
    executionPriority: "normal",
    confidence: 0.8,
    confidenceBand: "0.80+",
    signalSide: "YES",
    direction: "up",
    state: "resolved",
    outcome,
    createdAt: "2026-01-01T00:00:00.000Z",
    hoursToCloseAtNote: 24,
    noteYesProbability: entryPrice,
    currentYesProbability: payout,
    finalYesProbability: payout,
    entryPrice,
    entryPriceSource: "frozen_delivery",
    entryQuality: "exact_snapshot",
    entryApproxDistanceMinutes: null,
    markPrice: payout,
    markPriceSource: "resolved_outcome",
    pnlPerShare: payout - entryPrice,
    pnlPerDollar: (payout - entryPrice) / entryPrice,
    excessProbability: payout - entryPrice,
    sideAdjustedPriceMove: payout - entryPrice,
    priceSourceQuality: "exact",
    resolvedOutcome: outcome === "correct" ? "YES" : "NO",
    resolvedOutcomePct: null,
    primaryHolderWalletId: null,
    primaryHolderLabel: null,
    primaryHolderPositionUsd: null,
    primaryHolderPnl30dUsd: null,
    primaryHolderOpenPnlUsd: null,
    ...overrides,
  };
}

function side(
  sideName: "YES" | "NO",
  overrides: Partial<HolderResearchSide> = {},
): HolderResearchSide {
  return {
    side: sideName,
    usd: 0,
    wallets: 0,
    openPnlUsd: null,
    sharpHolders: 0,
    sharpUsd: 0,
    bestEdge: null,
    bestZScore: null,
    bestSampleCount: null,
    bestResolvedStakeUsd: null,
    bestTrades30d: null,
    ...overrides,
  };
}

function holder(
  sideName: "YES" | "NO",
  overrides: Partial<HolderResearchHolder> = {},
): HolderResearchHolder {
  return {
    walletId: `00000000-0000-0000-0000-0000000000${sideName === "YES" ? "01" : "02"}`,
    address: sideName === "YES" ? "0xyes" : "0xno",
    chain: "polygon",
    label: null,
    identityDisplayName: null,
    identityDisplayNameSource: null,
    identityProfileUrl: null,
    side: sideName,
    positionUsd: 10_000,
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
    pnl30dUsd: 2_500,
    resolvedWinRateEdge30d: 0.16,
    resolvedEdgeZScore30d: 2.1,
    resolvedEdgeSampleCount30d: 24,
    resolvedStakeUsd30d: 6_000,
    trades30d: 18,
    winRate30d: 0.65,
    volume30dUsd: 90_000,
    walletKind: "safe",
    ownerAddress: "0xowner",
    walletUsdLikeBalance: 500,
    ownerUsdLikeBalance: 10_000,
    mmSuspected: false,
    relatedOpenPositions: [],
    ...overrides,
  };
}

function market(
  overrides: Partial<HolderResearchMarketInput> = {},
): HolderResearchMarketInput {
  return {
    marketId: "polymarket:test-market",
    eventId: "polymarket:test-event",
    venue: "polymarket",
    marketTitle: "Will the test market resolve Yes?",
    marketSlug: "will-the-test-market-resolve-yes",
    marketDescription: null,
    outcomes: null,
    eventTitle: "Test event",
    eventSlug: "test-event",
    eventDescription: null,
    seriesKey: null,
    seriesTitle: null,
    resolutionSource: null,
    category: "Politics",
    closeTime: new Date(Date.now() + 86_400_000).toISOString(),
    expirationTime: null,
    yesProbability: 0.55,
    volume24h: 100_000,
    liquidity: 25_000,
    marketMovementContext: {
      yesProbabilityNow: 0.55,
      yesDeltaProbability24h: null,
      volume24h: 100_000,
      volumeChange24h: null,
      volumeChangePct24h: null,
      liquidity: 25_000,
      liquidityChange24h: null,
      liquidityChangePct24h: null,
      openInterestChange24h: null,
      openInterestChangePct24h: null,
      updatedAt: null,
      previousDecisionYesProbability: null,
      yesChangeSincePreviousDecision: null,
      previousDecisionCheckedAt: null,
    },
    livePriceCheck: null,
    sides: {
      YES: side("YES", { usd: 120_000, wallets: 5 }),
      NO: side("NO", {
        usd: 32_000,
        wallets: 2,
        sharpHolders: 1,
        sharpUsd: 10_000,
        bestEdge: 0.16,
        bestZScore: 2.1,
        bestSampleCount: 24,
        bestResolvedStakeUsd: 6_000,
        bestTrades30d: 18,
      }),
    },
    holders: [holder("NO")],
    recentActivityUsd: 0,
    recentActivityAt: null,
    crossMarketWalletCount: 0,
    previousNote: null,
    ...overrides,
  };
}

function previousNote(
  walletTargets: Array<{ walletId: string; side: "YES" | "NO" | null }>,
) {
  return {
    noteId: "00000000-0000-4000-8000-000000000090",
    createdAt: "2026-01-01T00:00:00.000Z",
    title: "Previous holder research note",
    inputDigest: null,
    cooldownUntil: null,
    walletTargets,
  };
}

function publishOutput(
  candidate: ReturnType<typeof buildHolderResearchCandidatesFromMarket>[number],
  overrides: Partial<HolderResearchAgentOutputV1> = {},
): HolderResearchAgentOutputV1 {
  return {
    version: "holder_research_v1",
    status: "PUBLISH",
    bucket: candidate.bucket,
    confidence: 0.82,
    signal_type: candidate.signalType,
    direction: candidate.direction,
    headline: "Sharp holder signal",
    summary:
      "A capable holder side adds a concise directional read for this market.",
    rationale: "Holder evidence clears the publish quality gate.",
    execution_priority: "normal",
    execution_priority_reason: "",
    evidence_ids: candidate.evidence.map((evidence) => evidence.id).slice(0, 3),
    caveats: [],
    ...overrides,
  };
}

function sharpMinorityCandidate(
  p: HolderResearchPolicy = policy(),
  marketOverrides: Partial<HolderResearchMarketInput> = {},
) {
  const candidate = buildHolderResearchCandidatesFromMarket(
    market(marketOverrides),
    p,
  ).find((entry) => entry.bucket === "sharp_minority");
  if (!candidate) throw new Error("sharp_minority fixture missing");
  return candidate;
}

function longHorizonCandidate(p: HolderResearchPolicy) {
  const candidate = buildHolderResearchCandidatesFromMarket(
    market({
      category: "Economics",
      eventTitle: "Federal Reserve policy",
      marketTitle: "Fed Decision in December?",
      closeTime: new Date(Date.now() + 90 * 86_400_000).toISOString(),
    }),
    p,
  ).find((item) => item.bucket === "sharp_side" && item.side === "NO");
  assert.ok(candidate);
  return candidate;
}

const tests: Array<{ name: string; run: () => void | Promise<void> }> = [
  {
    name: "Depth demand waits only for its own pending receipts within one budget",
    async run() {
      const submitted = 1_000_000;
      assert.equal(
        depthReceiptDeadline(submitted, submitted + 2500, 10000, 0),
        submitted + 10000,
      );
      assert.equal(
        depthReceiptDeadline(submitted, submitted + 2500, 10000, 9980),
        submitted + 2520,
      );
      assert.equal(
        depthReceiptDeadline(submitted, submitted + 2500, 10000, 10000),
        submitted + 2500,
      );
      let elapsed = 2734;
      const calls: string[][] = [];
      const timeouts: number[] = [];
      const pending = async (keys: string[], timeout: number) => {
        timeouts.push(timeout);
        calls.push(keys);
        return keys.map((k) =>
          k.endsWith(":2")
            ? JSON.stringify({ token: "2", at: submitted + 1 })
            : elapsed >= 4585
              ? JSON.stringify({ token: "1", at: submitted + 4585 })
              : JSON.stringify({ token: "1", at: submitted - 1 }),
        );
      };
      const wait = (deadline: number) =>
        awaitDepthReceipts(
          { mGet: pending },
          ["1", "2"],
          submitted,
          submitted + deadline,
          500,
          () => submitted + elapsed,
          async (ms) => {
            elapsed += ms;
          },
        );
      assert.equal(await wait(10000), 0);
      assert.equal(elapsed, 4734);
      assert.deepEqual(calls[1], ["discovery:moon-depth:v1:1"]);
      assert.equal(await wait(10000), 0);
      assert.equal(elapsed, 4734);
      elapsed = 2734;
      assert.equal(await wait(3000), 1);
      assert.equal(timeouts.at(-1), 266);
      elapsed = 2980;
      assert.equal(await wait(3000), 1);
      assert.equal(timeouts.at(-1), 20);
      assert.equal(elapsed, 3000);
      assert.equal(
        await awaitDepthReceipts(
          {
            mGet: async () => {
              throw Error("connection lost");
            },
          },
          ["1"],
          submitted,
          submitted + 3000,
          500,
          () => submitted,
        ),
        1,
      );
    },
  },
  {
    name: "Replay distinguishes a failed synthesis from a real SKIP",
    run() {
      assert.deepEqual(
        replayModelAnswer("openrouter_error", "SKIP", ["fallback"]),
        { raw: null, cited: [], error: "openrouter_error" },
      );
      assert.deepEqual(
        replayModelAnswer("openrouter_v2", "SKIP", ["market:1"]),
        { raw: "SKIP", cited: ["market:1"] },
      );
    },
  },
  {
    name: "Replay depth is from the exact observed side only, unavailable is not zero",
    async run() {
      const now = Date.now();
      const p = policy();
      const c = longHorizonCandidate(p);
      const top = {
        tokenId: "token",
        ask: 0.51,
        bid: 0.49,
        asOf: new Date(now).toISOString(),
      };
      const raw = JSON.stringify({
        asset_id: "token",
        bids: [{ price: "0.49", size: "100" }],
        asks: [{ price: "0.51", size: "100" }],
      });
      assert.equal(Number(readReplayDepth(top, raw, now)?.entryDepthUsd), 51);
      assert.equal(Number(readReplayDepth(top, raw, now)?.exitDepthUsd), 49);
      assert.equal(readReplayDepth(top, raw, now + 5001), null);
      assert.equal(readReplayDepth({ ...top, ask: 0.52 }, raw, now), null);
      assert.equal(
        readReplayDepth({ ...top, tokenId: "other" }, raw, now),
        null,
      );
      assert.equal(readReplayDepth(top, "invalid", now), null);
      c.market.venue = "polymarket";
      c.market.livePriceCheck = {
        fresh: true,
        checkedAt: top.asOf,
        yesProbability: 0.5,
        tokenIds: ["token"],
        blockersBySide: { YES: [], NO: [] },
        tops: { YES: null, NO: top },
        sideBuyPrices: { NO: 0.51, YES: null },
      };
      const used = await replayDepths([c], {
        mGet: async (keys) => {
          if (keys[0] === "discovery:moon-depth:v1:token") return [null];
          assert.deepEqual(keys, ["book:token"]);
          return [raw];
        },
      });
      assert.equal(
        Number(replaySnapshot(c, p, used).NO?.depth?.entryDepthUsd),
        51,
      );
      const empty = await replayDepths([c], {
        mGet: async () => {
          throw new Error("offline");
        },
      });
      assert.equal(replaySnapshot(c, p, empty).NO?.depth, null);
      const askFor: string[][] = [];
      top.asOf = new Date(now - 30000).toISOString();
      const compact = (at: number, ask = 0.51) => ({
        mGet: async () => [
          JSON.stringify({
            token: "token",
            at,
            bid: 0.49,
            ask,
            result: {
              rejected: "price",
              depth: { entryDepthUsd: "51", exitDepthUsd: "49" },
            },
          }),
          null,
        ],
      });
      assert.equal((await replayDepths([c], compact(now - 61000))).size, 0);
      assert.equal((await replayDepths([c], compact(now + 60000))).size, 0);
      await replayDepths(
        [c, c],
        compact(now - 1000, 0.52),
        async (ids) => {
          askFor.push(ids);
        },
        empty,
      );
      assert.deepEqual(askFor, [["token"]]);
      assert.equal(empty.size, 0);
      await replayDepths([c], compact(now - 1000), undefined, empty);
      assert.equal(replaySnapshot(c, p, empty).NO?.depth?.source, "indexer");
      assert.equal(replaySnapshot(c, p, empty).NO?.depth?.entryDepthUsd, "51");
      assert.equal(
        replaySnapshot(c, p, empty).NO?.depth?.readAt,
        new Date(now - 1000).toISOString(),
      );
      const closed = replaySnapshot(
        {
          ...c,
          market: { ...c.market, holders: [] },
          comparisonPositions: [
            {
              walletId: "closed",
              side: "NO",
              positionShares: 0,
              currentPrice: 0.5,
              observedAt: top.asOf,
              strong: false,
            },
          ],
        },
        p,
        empty,
      );
      assert.equal(closed.legs[0].positionShares, 0);
    },
  },
  {
    name: "Private thesis review separates loss of support, reversal and missing evidence",
    run() {
      const now = new Date();
      const ago = (ms: number) => new Date(+now - ms).toISOString();
      const previous = {
        walletId: "actor",
        side: "YES" as const,
        positionShares: 40000,
        observedAt: ago(90000),
        strong: true,
        currentPrice: 0.5,
      };
      const same = { ...previous, currentPrice: 0.1, observedAt: ago(1000) };
      const baseline = {
        marketId: "market",
        side: previous.side,
        noteId: "old",
        publishedAt: ago(60000),
        decisionSnapshot: { publicComparisonPositions: [previous] },
        title: "",
        summary: "",
        sideLabel: null,
        priceSnapshot: null,
        externalResearch: null,
      };
      const review = (current: (typeof same)[]) =>
        reassessHolderThesis({ baseline, current, now, policy: policy() });
      assert.equal(review([same]).status, "MAINTAIN");
      const hedged = {
        ...baseline,
        decisionSnapshot: {
          publicComparisonPositions: [
            previous,
            {
              ...previous,
              side: "NO" as const,
              positionShares: 20000,
              strong: false,
            },
          ],
        },
      };
      const incomplete = reassessHolderThesis({
        baseline: hedged,
        current: [{ ...same, positionShares: 35000 }],
        policy: policy(),
        now,
      });
      assert.equal(incomplete.supportStatus, "incomplete");
      assert.equal(incomplete.status, "INSUFFICIENT_DATA");
      assert.equal(
        review([{ ...same, strong: false }]).supportStatus,
        "retained",
      );
      assert.equal(
        review([{ ...same, strong: false }]).support[0].rating,
        "not_checked",
      );
      assert.equal(
        reassessHolderThesis({
          baseline,
          current: [{ ...same, strong: false }],
          now,
          policy: policy(),
          ratedWallets: new Set(["actor"]),
        }).support[0].rating,
        "not_qualified",
      );
      assert.equal(
        review([{ ...same, positionShares: 39999 }]).supportStatus,
        "decreased",
      );
      assert.equal(review([]).supportStatus, "incomplete");
      assert.equal(review([]).status, "INSUFFICIENT_DATA");
      assert.equal(review([previous]).status, "INSUFFICIENT_DATA");
      const flip = {
        baseline: {
          ...baseline,
          decisionSnapshot: {
            publicComparisonPositions: [
              previous,
              {
                ...previous,
                side: "NO" as const,
                positionShares: 0,
                strong: false,
              },
            ],
          },
        },
        current: [
          { ...same, side: "NO" as const },
          { ...same, positionShares: 0, strong: false },
        ],
        now,
        policy: policy(),
        persistedOppositeEvidence: [
          {
            id: "position:actor:NO:" + same.observedAt,
            walletId: previous.walletId,
            side: "NO" as const,
            kind: "position_change" as const,
            description: "added",
            observedAt: same.observedAt,
            beforeShares: 0,
            afterShares: same.positionShares,
          },
        ],
      };
      assert.equal(
        reassessHolderThesis({ ...flip, singleGame: true }).status,
        "REVERSE",
      );
      assert.equal(reassessHolderThesis(flip).status, "WEAKENED");
      assert.equal(
        reassessHolderThesis({
          ...flip,
          singleGame: true,
          persistedOppositeEvidence: [],
        }).status,
        "WEAKENED",
      );
      assert.equal(
        reassessHolderThesis({
          baseline,
          current: [{ ...same, positionShares: 0, strong: false }],
          now,
          policy: policy(),
          persistedOppositeEvidence: [
            {
              id: "position:actor:YES:" + same.observedAt,
              walletId: previous.walletId,
              side: "YES",
              kind: "position_change",
              description: "exited",
              observedAt: same.observedAt,
              beforeShares: 40000,
              afterShares: 0,
            },
          ],
        }).status,
        "WEAKENED",
      );
      assert.equal(
        review([{ ...same, positionShares: 0, strong: false }]).status,
        "WEAKENED",
      );
      assert.equal(
        review([{ ...same, positionShares: 39999 }]).status,
        "INSUFFICIENT_DATA",
      );
      assert.equal(
        reassessHolderThesis({
          baseline,
          current: [],
          now,
          policy: policy(),
          verifiedAdverseFact: true,
        }).status,
        "WEAKENED",
      );
      assert.equal(
        reassessHolderThesis({
          baseline,
          current: [],
          now,
          policy: policy(),
          verifiedAdverseFact: true,
          persistedOppositeEvidence: [
            {
              id: "external:1",
              side: "NO",
              kind: "external_fact",
              description: "new evidence",
              observedAt: ago(1000),
            },
          ],
        }).status,
        "REVERSE",
      );
    },
  },
  {
    name: "Jev relative entry: real S991 scale, no relief for stale, hedged or unverified increases",
    run() {
      const p = policy(),
        now = new Date(),
        at = new Date(+now - 2700000).toISOString();
      const c = longHorizonCandidate(p);
      c.market.closeTime = new Date(+now + 3600000).toISOString();
      c.researchOnly = "fresh_small_side";
      c.jevPreTriage = { model: "jev", selectedAt: now.toISOString() };
      c.publicationHistory = { status: "ok", items: [] };
      const h = c.market.holders[0];
      Object.assign(h, {
        positionUsd: 7740.95,
        positionShares: 11818.24,
        positionSnapshotAt: at,
        livePositionConfirmedAt: at,
        resolvedStakeUsd30d: 99113.97,
        resolvedWinRateEdge30d: 0.1457,
        resolvedEdgeZScore30d: 1.871,
        resolvedEdgeSampleCount30d: 27,
        trades30d: 53,
      });
      h.discoveryActivity = {
        at,
        action: "BUY",
        deltaShares: 11818.24,
        usd: 7740.95,
        lastSeen: null,
      };
      c.discovery = holderDiscovery(c, p);
      c.market.sides.NO.usd = c.market.sides.NO.sharpUsd = h.positionUsd;
      c.market.livePriceCheck = {
        fresh: true,
        checkedAt: now.toISOString(),
        sideBuyPrices: { NO: 0.73, YES: 0.28 },
        yesProbability: 0.27,
        blockersBySide: { YES: [], NO: [] },
        tokenIds: ["no"],
        tops: {
          YES: null,
          NO: { asOf: now.toISOString(), ask: 0.73, bid: 0.71, tokenId: "no" },
        },
      };
      const ids = c.evidence.map((e) => e.id);
      assert.equal(relativeHolderEntry(c, p, ids)?.multiple, 2.11);
      // The discovery-only path cannot waive the original side-level floor.
      const observedBuy = h.discoveryActivity;
      const smallFlow = (usd: number) => ({
        ...c,
        market: {
          ...c.market,
          sides: {
            ...c.market.sides,
            NO: { ...c.market.sides.NO, usd: 24000 },
          },
          holders: [
            {
              ...h,
              discoveryActivity: {
                ...observedBuy,
                flowLead: true,
                usd,
              },
            },
          ],
        },
      });
      assert.equal(relativeHolderEntry(smallFlow(5100), p, ids), null);
      assert.ok(relativeHolderEntry(smallFlow(6000), p, ids));
      const observed = {
        ...c,
        jevPreTriage: undefined,
        market: {
          ...c.market,
          holders: [
            {
              ...h,
              livePositionConfirmedAt: null,
              positionSnapshotAt: null,
              positionShares: null,
            },
          ],
        },
        comparisonPositions: [
          {
            walletId: h.walletId,
            side: "NO" as const,
            positionShares: 11818.24,
            observedAt: at,
            currentPrice: 0.655,
            strong: true,
          },
        ],
      };
      assert.equal(relativeHolderEntry(observed, p), null);
      assert.equal(
        holderPaidResearchBlocked(
          { ...observed, jevPreTriage: c.jevPreTriage },
          p,
          now,
        ),
        true,
      );
      assert.equal(relativeHolderLead(observed, p)?.multiple, 2.11);
      assert.equal(canRecheckHolderLead(observed, p), true);
      const ballotVote = {
        reason: "none",
        diagnostic: { code: "accepted" },
        keys: [observed.key],
        candidates: [
          {
            key: observed.key,
            verdict: "not_selected",
            reason: "weaker_alternative",
            reasonSource: "jev",
          },
        ],
        selectedKey: null,
        chargedCostUsd: 0,
        providerCostUsd: null,
      } satisfies import("./services/holder-research-jev.js").HolderResearchJevVote;
      const reserve = holderInvestigationReserve(
        [observed],
        [],
        [ballotVote],
        p,
        now,
      );
      assert.equal(reserve?.key, observed.key);
      assert.equal(reserve?.jevPreTriage, undefined);
      const regular = { ...observed, researchOnly: undefined };
      assert.equal(rejectedHolderJevSides([regular], [ballotVote]).length, 1);
      assert.deepEqual(
        rejectedHolderJevSides(
          [regular],
          [
            ballotVote,
            {
              ...ballotVote,
              round: "recheck",
              selectedKey: observed.key,
              reason: "selected",
              candidates: [
                { ...ballotVote.candidates[0], verdict: "selected" },
              ],
            },
          ],
        ),
        [],
      );
      for (const reason of [
        "opposing_evidence",
        "weak_credentials",
        "no_new_fact",
        "insufficient_evidence",
        "unclear_timing",
      ]) {
        assert.equal(
          holderInvestigationReserve(
            [observed],
            [],
            [
              {
                ...ballotVote,
                candidates: [{ ...ballotVote.candidates[0], reason }],
              },
            ],
            p,
            now,
          ),
          undefined,
        );
      }
      assert.equal(
        holderInvestigationReserve(
          [
            {
              ...observed,
              comparisonPositions: [
                ...observed.comparisonPositions,
                {
                  ...observed.comparisonPositions[0],
                  side: "YES",
                  observedAt: new Date(Date.parse(at) - 60000).toISOString(),
                },
              ],
            },
          ],
          [],
          [ballotVote],
          p,
          now,
        ),
        undefined,
      );
      assert.equal(
        relativeHolderEntry({ ...observed, investigationReserve: true }, p),
        null,
      );
      assert.deepEqual(
        selectHolderResearchTriageFallbackCandidates(
          [{ ...observed, investigationReserve: true }],
          1,
        ),
        [],
      );
      assert.equal(
        holderInvestigationReserve([observed], [c], [ballotVote], p, now),
        undefined,
      );
      assert.equal(
        holderInvestigationReserve([observed], [], [], p, now),
        undefined,
      );
      assert.equal(
        holderInvestigationReserve(
          [observed],
          [],
          [{ ...ballotVote, diagnostic: { code: "invalid_response" } }],
          p,
          now,
        ),
        undefined,
      );
      assert.equal(
        holderInvestigationReserve(
          [observed],
          [],
          [ballotVote],
          { ...p, maxCandidatesPerRun: 0 },
          now,
        ),
        undefined,
      );
      assert.equal(
        holderInvestigationReserve(
          [
            {
              ...observed,
              priorCheck: {
                checkedAt: at,
                status: "SKIP",
                snapshot: buildHolderResearchDecisionSnapshot(observed, p),
              },
            },
          ],
          [],
          [ballotVote],
          p,
          now,
        ),
        undefined,
      );
      assert.equal(
        canRecheckHolderLead({ ...observed, comparisonPositions: [] }, p),
        false,
      );
      assert.equal(
        canRecheckHolderLead(
          {
            ...observed,
            comparisonPositions: [
              ...observed.comparisonPositions,
              {
                ...observed.comparisonPositions[0],
                side: "YES",
                positionShares: 10,
              },
            ],
          },
          p,
        ),
        false,
      );
      const tight = {
        ...p,
        maxCandidatesPerRun: 1,
        triageBatchSize: 1,
        triageMaxBatchesPerRun: 1,
      };
      const ordinary = sharpMinorityCandidate(p, {
        marketId: "other",
        eventId: "other-event",
      });
      const repeat = {
        ...ordinary,
        market: {
          ...ordinary.market,
          previousNote: {
            noteId: "old",
            title: "previous",
            createdAt: at,
            cooldownUntil: null,
            inputDigest: null,
            walletTargets: [],
            decisionSnapshot: buildHolderResearchDecisionSnapshot(ordinary, p),
          },
        },
      };
      const plan = planHolderResearchBallot([repeat], [observed], tight);
      const sibling = {
        ...repeat,
        market: { ...repeat.market, eventId: observed.market.eventId },
      };
      const constrained = {
        ...tight,
        selectionEventDiversityEnabled: true,
        selectionEventSoftCapPerEvent: 1,
        maxCandidatesPerRun: 2,
      };
      assert.deepEqual(
        planHolderResearchBallot([sibling, repeat], [observed], constrained)
          .shortlist,
        [observed],
      );
      assert.equal(
        planHolderResearchBallot([sibling, repeat], [], {
          ...constrained,
          triageEnabled: false,
        }).baseline.length,
        2,
      );
      assert.equal(plan.slots, 1);
      assert.deepEqual(seatHolderResearchBallot(plan, [], new Set()), [repeat]);
      assert.deepEqual(seatHolderResearchBallot(plan, [c], new Set()), [c]);
      assert.equal(
        planHolderResearchBallot([ordinary], [observed], tight).slots,
        0,
      );
      assert.equal(
        planHolderResearchBallot(
          [repeat],
          [observed],
          tight,
          [],
          new Set([repeat.key]),
        ).slots,
        0,
      );
      for (const v2 of [false, true]) {
        const brief = withHolderPublicComparison({}, c, p, v2) as {
          observedChanges: { holders: { evidenceId: string }[] };
          publicationPolicy: { relativeEntry: { evidenceId: string } };
        };
        const allowed = v2 ? listHolderResearchPromptEvidenceIdsV2(c, p) : ids;
        const moverId = brief.publicationPolicy.relativeEntry.evidenceId;
        assert.ok(allowed.includes(moverId));
        assert.equal(brief.observedChanges.holders[0].evidenceId, moverId);
      }
      assert.equal(relativeHolderEntry(c, p, ids)?.oppositeObserved, false);
      const exit = {
        walletId: h.walletId,
        side: "YES" as const,
        positionShares: 0,
        strong: false,
        currentPrice: 0.27,
        observedAt: new Date(+now - 30 * 86400000).toISOString(),
      };
      assert.equal(
        relativeHolderEntry({ ...c, comparisonPositions: [exit] }, p, ids)
          ?.oppositeObserved,
        false,
      );
      assert.equal(relativeHolderEntry(c, p, []), null);
      assert.equal(
        relativeHolderEntry({ ...c, jevPreTriage: undefined }, p),
        null,
      );
      assert.equal(
        relativeHolderEntry({ ...c, comparisonPositionsUnavailable: true }, p),
        null,
      );
      assert.equal(
        relativeHolderEntry({ ...c, researchOnly: "sports_lead" }, p),
        null,
      );
      assert.equal(
        relativeHolderEntry(
          {
            ...c,
            comparisonPositions: [
              {
                walletId: h.walletId,
                side: "YES",
                positionShares: 9500,
                currentPrice: 0.27,
                strong: false,
                observedAt: at,
              },
            ],
          },
          p,
        ),
        null,
      );
      for (const prompt of [
        buildHolderResearchSystemPrompt(),
        buildHolderResearchSystemPromptV2(),
      ])
        assert.match(prompt, /holder-led thesis FIRST/);
      assert.ok(
        !buildHolderResearchCandidateActionability(
          c,
          p,
        ).likelyFinalGateBlockers.includes("research_only_side_exposure"),
      );
      h.resolvedStakeUsd30d = 200000;
      assert.equal(relativeHolderEntry(c, p), null);
      h.resolvedStakeUsd30d = 99114;
      h.livePositionConfirmedAt = null;
      assert.equal(relativeHolderEntry(c, p), null);
      h.livePositionConfirmedAt = at;
      h.discoveryActivity.deltaShares = 0;
      assert.equal(relativeHolderEntry(c, p), null);
    },
  },
  {
    name: "Pre-price refill rotates beyond the ordinary shortlist without duplicate books",
    run() {
      const p = policy({
        minScore: 0,
        livePriceCheckMaxCandidatesPerRun: 2,
        minPublishEntryPrice: 0.1,
      });
      const a = sharpMinorityCandidate(p),
        b = sharpMinorityCandidate(p, { marketId: "new" }),
        d = sharpMinorityCandidate(p, {
          marketId: "stale-price",
          yesProbability: 0.92,
        });
      const now = new Date();
      const rank = (cap: number) =>
        prioritizeHolderBooks(
          [a, b, d],
          [a],
          [b, b],
          { ...p, livePriceCheckMaxCandidatesPerRun: cap },
          now,
          new Set([a.thesisKey]),
        ).map((x) => x.market.marketId);
      assert.deepEqual(rank(1), ["new"]);
      const short = {
        ...p,
        maxPublishHorizonHours: 48,
        livePriceCheckMaxCandidatesPerRun: 1,
      };
      const distant = longHorizonCandidate(short);
      distant.market.marketId = "distant";
      distant.thesisKey = "distant:NO";
      distant.market.yesProbability = 0.92;
      assert.deepEqual(
        buildHolderResearchCandidateActionability(
          distant,
          short,
        ).likelyFinalGateBlockers.sort(),
        ["entry_price_below_publish_floor", "publish_horizon_too_long"],
      );
      const probeBooks = (jev: boolean, recent: string[]) =>
        prioritizeHolderBooks(
          [distant, a],
          [a],
          [],
          short,
          now,
          new Set(recent),
          jev,
        );
      assert.deepEqual(probeBooks(true, []), [a]);
      assert.deepEqual(probeBooks(false, [a.thesisKey]), [a]);
      assert.deepEqual(probeBooks(true, [a.thesisKey]), [distant]);
      const boosted = prioritizeHolderBooks(
        [a, b],
        [a, b],
        [],
        p,
        now,
        new Set(),
        true,
        undefined,
        new Set([b.thesisKey]),
      );
      assert.equal(boosted[0]?.key, b.key);
      assert.equal(
        prioritizeHolderBooks(
          [a, b],
          [a, b],
          [],
          p,
          now,
          new Set([b.thesisKey]),
          true,
          undefined,
          new Set([b.thesisKey]),
        )[0]?.key,
        a.key,
      );
      const one = { ...p, maxCandidatesPerRun: 1, maxAgentCallsPerRun: 1 };
      const recent = new Set([a.thesisKey]);
      const pick = (items: (typeof a)[]) =>
        selectHolderResearchCandidates(items, one, now, recent).selected[0]
          ?.key;
      assert.equal(pick([a, b]), b.key);
      assert.equal(pick([a]), a.key);
      assert.equal(
        pick([
          { ...a, score: 1, hasMaterialActivitySincePublication: true },
          b,
        ]),
        a.key,
      );
      assert.deepEqual(rank(3), ["new", "stale-price", a.market.marketId]);
      const many = Array.from({ length: 17 }, (_, i) =>
        sharpMinorityCandidate(p, {
          marketId: "ordinary-" + i,
          eventId: "event-" + i,
        }),
      );
      const ordinary = holderQuotePool(many, p, now).selected;
      assert.equal(ordinary.length, 17);
      const paid = new Map(
        ordinary.slice(0, 16).map((candidate) => [
          candidate.thesisKey,
          JSON.stringify(
            buildHolderResearchDecisionCacheRecord({
              candidate,
              output: { status: "CONTEXT", rationale: "prior" },
              model: p.model,
              policy: p,
              now: new Date(+now - 7 * 3600000),
            }),
          ),
        ]),
      );
      assert.equal(
        recentlyReviewedTheses(paid, new Date(+now + 48 * 3600000)).size,
        0,
      );
      const books = prioritizeHolderBooks(
        many,
        ordinary,
        [],
        { ...p, livePriceCheckMaxCandidatesPerRun: 16 },
        now,
        recentlyReviewedTheses(paid, now),
      );
      assert.equal(books.length, 16);
      assert.equal(books[0].thesisKey, ordinary[16].thesisKey);
      const competing = ordinary.map((c, i) => ({
        ...c,
        hasMaterialActivitySincePublication: false,
        discovery: {
          freshSupport: i === 8,
          unseen24h: i === 16,
          increased: i === 8 ? 1 : 0,
          reduced: 0,
          estimatedIncreaseUsd: null,
          latestIncreaseAt: null,
        },
      }));
      assert.deepEqual(
        prioritizeHolderBooks(
          [],
          competing,
          [],
          { ...p, livePriceCheckMaxCandidatesPerRun: 2 },
          now,
          new Set(),
        ).map((c) => c.key),
        [ordinary[8].key, ordinary[16].key],
      );
    },
  },
  {
    name: "A new qualified mover retains its own metrics without rotating the evidence set",
    run() {
      const p = policy({
          livePriceCheckMaxCandidatesPerRun: 1,
          minPublishEntryPrice: 0.1,
        }),
        now = new Date();
      const incumbent = holder("NO", { resolvedWinRateEdge30d: 0.33 });
      const mover = holder("NO", {
        walletId: "mover",
        discoveryActivity: {
          action: "BUY",
          at: now.toISOString(),
          lastSeen: null,
          usd: 6000,
          deltaShares: 9000,
        },
      });
      const c = sharpMinorityCandidate(p, { holders: [incumbent, mover] });
      const before = buildHolderResearchDecisionSnapshot(c, p);
      assert.equal(
        holderDirectionalEvidence(c, p).rows[1].mover?.edge30d,
        0.16,
      );
      c.discovery = holderDiscovery(c, p);
      fixtureValue(mover.discoveryActivity).lastSeen = now.toISOString();
      const next = sharpMinorityCandidate(p, c.market);
      assert.deepEqual(buildHolderResearchDecisionSnapshot(next, p), before);
      assert.equal(holderDirectionalEvidence(next, p).rows[1].mover, undefined);
      fixtureValue(mover.discoveryActivity).lastSeen = null;
      c.market.yesProbability = 0.92;
      c.bucket = "sharp_side";
      c.researchOnly = "fresh_small_side";
      assert.equal(
        selectHolderResearchJevShortlist({
          candidates: [c],
          baseline: [],
          policy: p,
        }).length,
        0,
      );
      const other = sharpMinorityCandidate(p, { marketId: "ordinary" });
      const probe = (jev: boolean, paid: boolean) =>
        prioritizeHolderBooks(
          [other, c],
          [other],
          [],
          p,
          now,
          new Set(paid ? [other.thesisKey] : []),
          jev,
        );
      assert.deepEqual(probe(false, true), [other]);
      assert.deepEqual(probe(true, false), [other]);
      assert.deepEqual(probe(true, true), [c]);
      c.market.yesProbability = 0.65;
      assert.equal(
        selectHolderResearchJevShortlist({
          candidates: [c],
          baseline: [],
          policy: p,
        }).length,
        1,
      );
    },
  },
  {
    name: "Repeated context: compare the last paid ask, holdings and contract, not the publication or clock",
    run() {
      const p = policy();
      const now = new Date(),
        before = new Date(+now - 7 * 3600000);
      const c = sharpMinorityCandidate(p);
      const h = c.market.holders[0];
      c.publicationHistory = { status: "ok", items: [] };
      h.positionShares = 20000;
      h.positionSnapshotAt = before.toISOString();
      c.comparisonPositions = [
        {
          walletId: h.walletId,
          side: "YES",
          positionShares: 0,
          strong: false,
          currentPrice: 0.23,
          observedAt: new Date(+now - 30 * 86400000).toISOString(),
        },
      ];
      const quote = (at: Date, ask: number) => ({
        fresh: true,
        checkedAt: at.toISOString(),
        tokenIds: ["no"],
        sideBuyPrices: { NO: ask, YES: null },
        yesProbability: 1 - ask,
        blockersBySide: { YES: [], NO: [] },
        tops: {
          YES: null,
          NO: { ask, asOf: at.toISOString(), bid: ask - 0.01, tokenId: "no" },
        },
      });
      c.market.livePriceCheck = quote(before, 0.78);
      const cache = buildHolderResearchDecisionCacheRecord({
        candidate: c,
        policy: p,
        model: p.model,
        output: { status: "CONTEXT", rationale: "prior" },
        now: before,
      });
      const cachedDecision = parseHolderResearchCachedDecision(
        JSON.stringify(cache),
      );
      const defer = () =>
        reviewedThesisUnchanged(
          c,
          evaluateHolderResearchDecisionCache({
            candidate: c,
            cachedDecision,
            policy: p,
            now,
            checkedBackground: true,
          }),
          p,
          now,
        );
      h.positionSnapshotAt = now.toISOString();
      c.market.livePriceCheck = quote(now, 0.8);
      assert.equal(defer(), true);
      const skip = {
        ...cache,
        status: "SKIP" as const,
        researchSummary: "Prior research",
        nextEligibleAt: new Date(+now + 3600000).toISOString(),
      };
      const aggregate = {
        ...c,
        market: {
          ...c.market,
          sides: {
            ...c.market.sides,
            NO: { ...c.market.sides.NO, usd: c.market.sides.NO.usd + 364002 },
          },
        },
      };
      const afterMark = () =>
        reviewedThesisUnchanged(
          aggregate,
          evaluateHolderResearchDecisionCache({
            policy: p,
            candidate: aggregate,
            cachedDecision: skip,
            now,
            checkedBackground: true,
          }),
          p,
          now,
        );
      assert.equal(afterMark(), true);
      h.positionShares = 36000;
      assert.equal(afterMark(), false);
      h.positionShares = 20000;
      aggregate.market.livePriceCheck = quote(now, 0.87);
      assert.equal(afterMark(), false);
      c.market.livePriceCheck = quote(now, 0.83);
      assert.equal(defer(), false);
      const duringCooldown = new Date(+before + 2 * 3600000);
      const evaluateEarly = () =>
        evaluateHolderResearchDecisionCache({
          candidate: c,
          cachedDecision,
          policy: p,
          now: duringCooldown,
          checkedBackground: true,
        });
      c.market.livePriceCheck = quote(duringCooldown, 0.83);
      assert.equal(evaluateEarly().action, "analyze");
      c.market.livePriceCheck = quote(duringCooldown, 0.78);
      assert.equal(evaluateEarly().action, "skip");
      c.market.marketDescription = "Changed";
      assert.equal(evaluateEarly().action, "analyze");
      c.market.marketDescription = null;
      c.market.livePriceCheck = quote(now, 0.78);
      h.positionSnapshotAt = new Date(+before - 60000).toISOString();
      assert.equal(defer(), false);
      h.positionSnapshotAt = now.toISOString();
      h.positionShares = 45000;
      assert.equal(defer(), false);
      h.positionShares = 20000;
      c.market.marketDescription = "Changed settlement";
      assert.equal(defer(), false);
    },
  },
  {
    name: "Astra reserves real request bytes, holds ambiguous sends and charges malformed paid output once",
    run() {
      const model = "openai/gpt-6.3-astra";
      assert.equal(holderChatEstimate(model, 3600, 0.08), 0.144);
      assert.equal(holderChatEstimate("openai/gpt-6.2-sol", 3600, 0.08), 0.08);
      let charged = 0;
      const meter = holderChatMeter({
        chatBudgetUsd: 0.26,
        onChatCost: (total) => {
          charged = total;
        },
      });
      const settle = meter.start(model, 3600, 0.08, 9000);
      assert.ok(charged > 0.23);
      settle({
        usage: { cost: 0.01 },
        choices: [{ message: { content: "broken" } }],
      });
      assert.equal(charged, 0.01);
      meter.reset();
      meter.start(model, 3600, 0.08, 9000)({});
      assert.ok(charged > 0.24);
      assert.throws(
        () => meter.start(model, 3600, 0.08, 9000),
        /insufficient chat budget/,
      );
    },
  },
  {
    name: "Jev: matched shares and stale legs are distinct, fresh uncertain proposals retry before sports within budget",
    run: async () => {
      const p = policy({ minScore: 0, maxPublishHorizonHours: 24 });
      const c = longHorizonCandidate(p);
      const now = new Date(),
        at = new Date(+now - 60000).toISOString();
      const h = c.market.holders[0];
      h.discoveryActivity = {
        lastSeen: null,
        action: "BUY",
        at,
        usd: 10500,
        deltaShares: 21000,
      };
      c.discovery = holderDiscovery(c, p);
      c.market.livePriceCheck = {
        fresh: true,
        checkedAt: now.toISOString(),
        sideBuyPrices: { YES: 0.55, NO: 0.45 },
        tokenIds: ["yes", "no"],
        blockersBySide: { YES: [], NO: [] },
        yesProbability: 0.55,
      };
      c.publicationHistory = { status: "ok", items: [] };
      const row = {
        walletId: h.walletId,
        positionShares: 320000,
        side: "NO" as const,
        observedAt: at,
        currentPrice: 0.45,
        strong: true,
      };
      const other = { ...row, side: "YES" as const, strong: false };
      c.comparisonPositions = [row, other];
      assert.equal(holderDirectionalEvidence(c, p).unsupported, true);
      assert.equal(canRecheckHolderLead(c, p), false);
      c.comparisonPositions = [row, { ...other, positionShares: 317117 }];
      assert.equal(holderDirectionalEvidence(c, p).unsupported, true);
      assert.equal(
        holderDirectionalEvidence(c, p).rows[0].unmatchedShares,
        2883,
      );
      c.comparisonPositions = [
        row,
        { ...other, observedAt: new Date(+now - 120000).toISOString() },
      ];
      assert.equal(holderDirectionalEvidence(c, p).unsupported, false);
      assert.equal(
        holderDirectionalEvidence(c, p).rows[0].oppositeShares,
        null,
      );
      c.comparisonPositions = [row];
      assert.ok(canRecheckHolderLead(c, p));
      const tight = {
        ...p,
        triageEnabled: true,
        jevPreTriageEnabled: true,
        maxCandidatesPerRun: 1,
        triageBatchSize: 1,
        triageMaxBatchesPerRun: 1,
      };
      const old = sharpMinorityCandidate(p, {
        marketId: "old",
        eventId: "old-event",
      });
      const repeat = {
        ...old,
        market: {
          ...old.market,
          previousNote: {
            noteId: "previous",
            title: "old",
            createdAt: at,
            cooldownUntil: null,
            inputDigest: null,
            walletTargets: [],
            decisionSnapshot: buildHolderResearchDecisionSnapshot(old, p),
          },
        },
      };
      const ballot = planHolderResearchBallot([repeat], [c], tight);
      assert.deepEqual(ballot.shortlist, [c]);
      assert.deepEqual(seatHolderResearchBallot(ballot, [], new Set()), [
        repeat,
      ]);
      assert.deepEqual(seatHolderResearchBallot(ballot, [c], new Set()), [c]);
      assert.equal(
        planHolderResearchBallot(
          [repeat],
          [{ ...c, comparisonPositions: [] }],
          tight,
        ).slots,
        0,
      );
      assert.equal(
        planHolderResearchBallot(
          [repeat],
          [c],
          tight,
          [],
          new Set([repeat.key]),
        ).slots,
        0,
      );
      const b = { ...c, key: "second" },
        sports = { ...c, key: "sport", researchOnly: "sports_lead" as const };
      const choose = (maxCalls: number) =>
        chooseHolderResearchJevCandidates({
          candidates: [sports, c, b],
          policy: p,
          apiKey: "fake",
          maxSelections: 1,
          maxCalls,
          now,
          fetchImpl: async (_, init) => {
            const state = JSON.parse(String(init?.body)).state;
            const paired = !!state.B;
            return Response.json({
              model: HOLDER_RESEARCH_JEV_MODEL,
              usage: { cost: 0.0003 },
              answers: {
                preselect: {
                  type: "choice",
                  choice: "A",
                  confidence: paired ? 0.5 : 0.8,
                  probabilities: paired
                    ? { A: 0.5, B: 0.3, none: 0.2 }
                    : { A: 0.8, none: 0.2 },
                },
              },
            });
          },
        });
      const independent = {
        ...c,
        key: "independent",
        market: {
          ...c.market,
          eventId: "other-event",
          marketId: "other-market",
          holders: c.market.holders.map((h) => ({
            ...h,
            walletId: h.walletId + "2",
          })),
        },
        comparisonPositions: [{ ...row, walletId: row.walletId + "2" }],
      };
      const ballots = async (
        second: typeof c,
        calls: number,
        ...more: (typeof c)[]
      ) =>
        (
          await chooseHolderResearchJevCandidates({
            candidates: [
              { ...c, market: { ...c.market, eventId: "first-event" } },
              second,
              ...more,
            ],
            maxSelections: 2,
            maxCalls: calls,
            policy: p,
            apiKey: "fake",
            now,
            fetchImpl: async () =>
              Response.json({
                model: HOLDER_RESEARCH_JEV_MODEL,
                usage: { cost: 0.0003 },
                answers: {
                  preselect: {
                    type: "choice",
                    choice: "none",
                    confidence: 0.95,
                    probabilities: { none: 0.95, A: 0.05 },
                  },
                },
              }),
          })
        ).votes.map((v) => v.keys.length);
      assert.deepEqual(await ballots(independent, 3), [1, 1]);
      assert.deepEqual(await ballots(independent, 1), [2]);
      assert.deepEqual(
        await ballots(independent, 3, {
          ...independent,
          key: "shared",
          market: {
            ...independent.market,
            eventId: "third",
            marketId: "third-market",
          },
        }),
        [3],
      );
      assert.deepEqual(
        await ballots(
          {
            ...independent,
            market: { ...independent.market, eventId: "first-event" },
          },
          3,
        ),
        [2],
      );
      assert.deepEqual(
        await ballots(
          {
            ...c,
            market: { ...c.market, marketId: "other", eventId: "other-event" },
          },
          3,
        ),
        [2],
      );
      const limited = await choose(1);
      assert.equal(limited.votes.length, 1);
      assert.deepEqual(limited.selectedKeys, []);
      const picked = await choose(3);
      assert.deepEqual(
        picked.votes.map((v) => v.round),
        ["primary", "recheck"],
      );
      assert.deepEqual(picked.selectedKeys, [c.key]);
      assert.equal(
        picked.votes.reduce((s, v) => s + v.chargedCostUsd, 0),
        0.0006,
      );
      h.discoveryActivity.deltaShares = 0;
      assert.equal(canRecheckHolderLead(c, p), false);
      assert.deepEqual(
        (await choose(2)).votes.map((v) => v.round),
        ["primary", "sports"],
      );
    },
  },
  {
    name: "one rejected Jev side yields to an independently screened sibling, not on new evidence or uncertainty",
    run: () => {
      const p = policy({
        minScore: 0,
        maxPublishHorizonHours: 24,
        maxCandidatesPerRun: 2,
      });
      const a = longHorizonCandidate(p);
      a.market.livePriceCheck = {
        checkedAt: new Date().toISOString(),
        fresh: true,
        sideBuyPrices: { YES: 0.55, NO: 0.45 },
        yesProbability: 0.55,
        blockersBySide: { YES: [], NO: [] },
        tokenIds: ["yes", "no"],
      };
      const b = {
        ...a,
        key: "other",
        thesisKey: "other",
        side: "YES" as const,
      };
      const prior = rejectedHolderJevSides(
        [a, b],
        [
          {
            keys: [a.key, b.key],
            reason: "none",
            chargedCostUsd: 0,
            providerCostUsd: 0,
            selectedKey: null,
            candidates: [
              {
                key: a.key,
                verdict: "not_selected",
                reason: "no_new_fact",
                reasonSource: "jev",
              },
              {
                key: b.key,
                verdict: "uncertain",
                reason: "uncertain",
                reasonSource: "batch",
              },
            ],
          },
        ],
      );
      assert.equal(prior.length, 1);
      const now = new Date();
      const term = {
        ...a,
        publicationHistory: { status: "ok" as const, items: [] },
        market: {
          ...a.market,
          holders: [
            {
              ...a.market.holders[0],
              positionShares: 45000,
              positionSnapshotAt: now.toISOString(),
            },
          ],
          sides: {
            ...a.market.sides,
            YES: { ...a.market.sides.YES, sharpHolders: 0 },
            NO: { ...a.market.sides.NO, sharpHolders: 1 },
          },
        },
      };
      const review = {
        now,
        policy: { ...p, contextCooldownHours: 6 },
        reviewed: new Map([
          [
            a.key,
            {
              role: "optional_context_not_holder_evidence" as const,
              items: [],
            },
          ],
        ]),
      };
      const miss = rejectedHolderJevSides(
        [term],
        [
          {
            reason: "none",
            chargedCostUsd: 0,
            providerCostUsd: 0,
            selectedKey: null,
            keys: [a.key],
            candidates: [
              {
                key: a.key,
                verdict: "not_selected",
                reason: "no_new_fact",
                reasonSource: "jev",
              },
            ],
          },
        ],
        review,
      )[0];
      assert.ok(miss.noFact);
      const next = { ...review, now: new Date(+now + 3600000) };
      assert.ok(deferUnchangedJevMiss(term, miss, next));
      assert.ok(!deferUnchangedJevMiss(term, prior[0], next));
      assert.ok(
        !deferUnchangedJevMiss(term, miss, { ...next, reviewed: new Map() }),
      );
      assert.ok(
        !deferUnchangedJevMiss(term, miss, {
          ...next,
          now: new Date(+now + 6 * 3600000),
        }),
      );
      assert.ok(!deferUnchangedJevMiss(term, { ...miss, ask: 0.65 }, next));
      assert.ok(
        !deferUnchangedJevMiss(term, miss, {
          ...next,
          reviewed: new Map([
            [
              a.key,
              {
                role: "optional_context_not_holder_evidence",
                items: [
                  {
                    role: "external_source_summary",
                    title: "New filing",
                    summary: "New evidence",
                    sourceUrl: "https://example.org",
                    relation: "exact",
                    publishedAt: next.now.toISOString(),
                  },
                ],
              },
            ],
          ]),
        }),
      );
      term.market.holders[0].positionShares++;
      assert.ok(!deferUnchangedJevMiss(term, miss, next));
      assert.equal(mayRotateHolderJevSide("meaningful_delta", false), false);
      assert.equal(mayRotateHolderJevSide("cooldown_expired", true), false);
      assert.equal(mayRotateHolderJevSide("cooldown_expired", false), true);
      assert.equal(mayRotateHolderJevSide("force_recheck", false), true);
      const oldCheck = {
        checkedAt: "2026-12-11T12:30:25Z",
        status: "SKIP" as const,
        editorialDuplicate: false,
        snapshot: buildHolderResearchDecisionSnapshot(a, p),
      };
      const historical = { ...a, priorCheck: oldCheck };
      const known = [{ ...prior[0], priorCheckedAt: oldCheck.checkedAt }];
      assert.deepEqual(
        planHolderResearchBallot([], [historical, b], p, known).shortlist,
        [b],
      );
      assert.deepEqual(
        planHolderResearchBallot([], [historical, b], p, prior).shortlist,
        [historical],
      );
      const changed = {
        ...a,
        priorCheck: { ...oldCheck, checkedAt: "2026-12-12T13:30:25Z" },
      };
      assert.deepEqual(
        planHolderResearchBallot([], [changed, b], p, known).shortlist,
        [changed],
      );
      assert.deepEqual(
        planHolderResearchBallot([], [a, b], p, prior).shortlist,
        [b],
      );
      assert.deepEqual(planHolderResearchBallot([], [a], p, prior).shortlist, [
        a,
      ]);
      assert.deepEqual(
        planHolderResearchBallot([], [a, b], p, [{ ...prior[0], ask: 0.25 }])
          .shortlist,
        [a],
      );
      const newMove = { ...a, hasMaterialActivitySincePublication: true };
      assert.deepEqual(
        planHolderResearchBallot([], [newMove, b], p, prior).shortlist,
        [newMove],
      );
      const many = Array.from({ length: 5 }, (_, i) =>
        [a, b].map((c) => ({
          ...c,
          key: c.key + i,
          market: { ...c.market, marketId: "market" + i },
        })),
      ).flat();
      const reserves = selectHolderResearchJevShortlist({
        candidates: many,
        baseline: [],
        policy: p,
        lookahead: true,
        reserveSides: true,
      });
      assert.equal(new Set(reserves.map((c) => c.market.marketId)).size, 5);
      assert.equal(reserves.length, 10);
      const narrowPool = {
        candidates: many,
        baseline: [],
        policy: { ...p, maxCandidatesPerRun: 1 },
        lookahead: true,
        reserveSides: true,
      };
      assert.equal(selectHolderResearchJevShortlist(narrowPool).length, 8);
      const expanded = selectHolderResearchJevShortlist({
        ...narrowPool,
        bookLookahead: 6,
      });
      assert.equal(expanded.length, 10);
      assert.ok(
        planHolderResearchBallot([], expanded, narrowPool.policy).shortlist
          .length <= 4,
      );
    },
  },
  {
    name: "a cached soft rejection cannot displace editorial news verification at the paid boundary",
    run: () => {
      const p = policy({ maxCandidatesPerRun: 2 });
      const a = sharpMinorityCandidate(p);
      const b = sharpMinorityCandidate(p, { marketId: "regular" });
      const c = sharpMinorityCandidate(p, { marketId: "editorial" });
      const cache = new Map(
        [b, c].map((candidate) => [
          candidate.thesisKey,
          JSON.stringify(
            buildHolderResearchDecisionCacheRecord({
              candidate,
              output: { status: "SKIP", rationale: "prior" },
              model: p.model,
              policy: p,
              editorialDuplicate: candidate === c,
            }),
          ),
        ]),
      );
      assert.deepEqual(orderHolderBackgroundChecks([a], [b, c], cache), [
        a,
        c,
        b,
      ]);
      assert.deepEqual(orderHolderBackgroundChecks([], [a, b, c], cache), [
        c,
        b,
        a,
      ]);
      const spare = {
        ...a,
        researchOnly: "crypto_lead" as const,
        discovery: {
          freshSupport: true,
          unseen24h: true,
          increased: 1,
          reduced: 0,
          estimatedIncreaseUsd: 12000,
          latestIncreaseAt: new Date().toISOString(),
        },
      };
      const narrow = { ...p, livePriceCheckMaxCandidatesPerRun: 1 };
      assert.deepEqual(
        prioritizeHolderBooks(
          [],
          [],
          [spare, b],
          narrow,
          new Date(),
          new Set(),
          true,
        ),
        [b],
      );
      assert.deepEqual(
        prioritizeHolderBooks(
          [],
          [],
          [spare],
          narrow,
          new Date(),
          new Set(),
          true,
        ),
        [spare],
      );
    },
  },
  {
    name: "only survivors reserve Jev slots and event capacity; a reserve never becomes an ordinary nomination",
    run: () => {
      const p = policy({
        maxCandidatesPerRun: 2,
        triageBatchSize: 2,
        triageMaxBatchesPerRun: 1,
        selectionEventDiversityEnabled: true,
        selectionEventSoftCapPerEvent: 1,
      });
      const a = sharpMinorityCandidate(p);
      const b = sharpMinorityCandidate(p, {
        marketId: "other",
        eventId: "other-event",
      });
      const sibling = sharpMinorityCandidate(p, { marketId: "same-event" });
      const second = sharpMinorityCandidate(p, { marketId: "same-event-2" });
      const reserves = [sibling, second, b];
      assert.equal(planHolderResearchBallot([a, b], reserves, p).slots, 0);
      const refill = planHolderResearchBallot([b], reserves, p);
      assert.equal(refill.slots, 1);
      assert.deepEqual(refill.baseline, [b]);
      assert.deepEqual(refill.shortlist, [sibling]);
      assert.deepEqual(planHolderResearchBallot([b], [second], p).shortlist, [
        second,
      ]);
      assert.deepEqual(
        planHolderResearchBallot([a], [sibling], p).shortlist,
        [],
      );
      assert.equal(
        planHolderResearchBallot([], reserves, { ...p, triageBatchSize: 1 })
          .slots,
        1,
      );
      const opposite = {
        ...sibling,
        key: "other-side",
        thesisKey: "other-side",
        side: "YES" as const,
      };
      const noEventCap = { ...p, selectionEventDiversityEnabled: false };
      assert.deepEqual(
        planHolderResearchBallot([], [sibling, opposite], noEventCap).shortlist,
        [sibling],
      );
      assert.deepEqual(
        planHolderResearchBallot([], [opposite], noEventCap).shortlist,
        [opposite],
      );
    },
  },
  {
    name: "a checked book can recover a stale floor exclusion, never a cooldown or a research-only nomination",
    run: () => {
      const p = policy({
        minScore: 0,
        minPublishEntryPrice: 0.1,
        preTriageActionabilityEnabled: true,
      });
      const stale = sharpMinorityCandidate(p, { yesProbability: 0.901 });
      assert.equal(stale.side, "NO");
      assert.equal(
        selectHolderResearchCandidates([stale], p).selected.length,
        0,
      );
      const quote = sharpMinorityCandidate(p, {
        yesProbability: 0.9,
        livePriceCheck: {
          checkedAt: new Date().toISOString(),
          fresh: true,
          sideBuyPrices: { YES: 0.91, NO: 0.1 },
          yesProbability: 0.9,
          blockersBySide: { YES: [], NO: [] },
          tokenIds: ["yes", "no"],
        },
      });
      const observed = {
        ...quote,
        key: "different",
        thesisKey: "opposite",
        side: "YES" as const,
        researchOnly: "sports_lead" as const,
      };
      const [fresh] = applyHolderResearchScreeningQuotes([stale], [observed]);
      assert.ok(fresh);
      assert.equal(fresh.side, "NO");
      assert.equal(fresh.key, stale.key);
      assert.equal(fresh.researchOnly, undefined);
      assert.equal(
        selectHolderResearchCandidates([fresh], p).selected.length,
        1,
      );
      assert.equal(
        selectHolderResearchCandidates(
          [
            {
              ...fresh,
              cooldownUntil: new Date(Date.now() + 3600000).toISOString(),
            },
          ],
          p,
        ).selected.length,
        0,
      );
      assert.equal(
        selectHolderResearchCandidates(
          [{ ...fresh, researchOnly: "sports_lead" }],
          p,
        ).selected.length,
        0,
      );
      assert.equal(stale.market.livePriceCheck, null);
    },
  },
  {
    name: "fresh exact-side movements rank before repeats without overriding market gates, losing siblings or aging the cache",
    run: async () => {
      const p = policy();
      const old = sharpMinorityCandidate(p);
      const fresh = sharpMinorityCandidate(p, { marketId: "polymarket:fresh" });
      const other = sharpMinorityCandidate(p, {
        marketId: "polymarket:other",
        eventId: "polymarket:other-event",
      });
      const asOf = new Date("2026-12-10T12:30Z");
      const items = [old, fresh, other].map((c, i) => {
        c.market.holders[0].discoveryActivity = {
          lastSeen: "2026-12-10T11:30Z",
          action: i === 1 ? "BUY" : "SELL",
          at: "2026-12-10T12:00Z",
          usd: 6000,
        };
        return { ...c, discovery: holderDiscovery(c, p) };
      });
      const mixed = sharpMinorityCandidate(p);
      mixed.market.holders = [
        holder("NO", {
          discoveryActivity: {
            lastSeen: "2026-12-10T11:30Z",
            action: "BUY",
            at: "2026-12-10T10:00Z",
            usd: 10000,
          },
        }),
        holder("NO", {
          walletId: "other",
          discoveryActivity: {
            lastSeen: "2026-12-10T11:30Z",
            action: "BUY",
            at: "2026-12-10T12:00Z",
            usd: 1,
          },
        }),
      ];
      assert.equal(holderDiscovery(mixed, p)?.freshSupport, false);
      const late = fixtureValue(mixed.market.holders[0].discoveryActivity);
      late.availableAt = "2026-12-10T11:31Z";
      const seen = holderDiscovery(
        mixed,
        p,
        "2026-12-10T11:30Z",
        asOf.getTime(),
      );
      assert.equal(seen?.freshSupport, true);
      assert.equal(seen?.lateSupport, true);
      assert.equal(
        holderDiscovery(mixed, p, "2026-12-10T11:31Z", asOf.getTime())
          ?.freshSupport,
        false,
      );
      late.lastSeen = late.availableAt;
      assert.equal(holderDiscovery(mixed, p)?.freshSupport, false);
      assert.equal(items[1].discovery?.freshSupport, true);
      assert.equal(items[0].discovery?.freshSupport, false);
      assert.deepEqual(diverseFirst(items, true), [
        items[0],
        items[2],
        items[1],
      ]);
      assert.deepEqual(diverseFirst(items, false), items);
      assert.equal(
        selectHolderResearchCandidates(items, p, asOf).selected[0]?.key,
        fresh.key,
      );
      assert.ok(
        !selectHolderResearchCandidates(
          [{ ...items[1], cooldownUntil: "2026-12-11T00:00Z" }],
          p,
          asOf,
        ).selected.length,
      );
    },
  },
  {
    name: "only confirmed duplicates defer price noise; shares, new support, missing data and expiry reopen",
    run: () => {
      const p = policy();
      const c = sharpMinorityCandidate(p);
      c.publicationHistory = { status: "ok", items: [] };
      const position = {
        walletId: holder("NO").walletId,
        side: "NO" as const,
        positionShares: 40000,
        strong: true,
        observedAt: "2026-10-01T10:00Z",
        currentPrice: 0.5,
      };
      c.comparisonPositions = [position];
      const record = buildHolderResearchDecisionCacheRecord({
        candidate: c,
        policy: p,
        model: p.model,
        output: { status: "SKIP", rationale: "duplicate" },
        editorialDuplicate: true,
        now: new Date("2026-10-01T10:30Z"),
      });
      const cachedDecision = parseHolderResearchCachedDecision(
        JSON.stringify(record),
      );
      const moved = { ...c, market: { ...c.market, yesProbability: 0.71 } };
      const evalAt = (candidate: typeof c, at = "2026-10-01T12:30Z") =>
        evaluateHolderResearchDecisionCache({
          candidate,
          policy: p,
          cachedDecision,
          now: new Date(at),
        });
      assert.equal(evalAt(moved).reason, "editorial_cooldown");
      const markOnly = {
        ...moved,
        market: {
          ...moved.market,
          holders: moved.market.holders.map((h) => ({
            ...h,
            positionUsd: h.positionUsd * 2,
          })),
        },
      };
      assert.equal(evalAt(markOnly).reason, "editorial_cooldown");
      assert.equal(
        evaluateHolderResearchDecisionCache({
          candidate: markOnly,
          cachedDecision: { ...record, forceEligibleAt: "2026-10-01T11:30Z" },
          policy: p,
          now: new Date("2026-10-01T12:30Z"),
        }).action,
        "analyze",
      );
      assert.equal(
        evalAt({
          ...markOnly,
          comparisonPositions: [
            {
              ...position,
              positionShares: position.positionShares + 1,
              observedAt: "2026-10-01T11:30Z",
            },
          ],
        }).reason,
        "editorial_cooldown",
      );
      assert.equal(evalAt({ ...c, comparisonPositions: [] }).action, "analyze");
      assert.equal(
        evalAt({
          ...moved,
          comparisonPositions: [
            {
              ...position,
              positionShares: 20000,
              currentPrice: null,
              observedAt: "2026-10-01T11:00Z",
            },
          ],
        }).action,
        "analyze",
      );
      assert.equal(evalAt(moved, "2026-10-01T16:30Z").action, "analyze");
      const exactCandidate: typeof c = {
        ...c,
        publicationHistory: {
          status: "ok",
          items: [
            {
              noteId: "delivered",
              marketId: c.market.marketId,
              side: "NO",
              sideLabel: "NO",
              publishedAt: "2026-10-01T09:00Z",
              title: "prior",
              summary: "prior",
              priceSnapshot: null,
              decisionSnapshot: null,
              externalResearch: null,
            },
          ],
        },
      };
      const quote = (asOf: string, ask = 0.51) => ({
        fresh: true,
        checkedAt: asOf,
        tokenIds: ["no"],
        sideBuyPrices: { YES: null, NO: ask },
        blockersBySide: { YES: [], NO: [] },
        yesProbability: 0.5,
        tops: { YES: null, NO: { ask, asOf, bid: 0.49, tokenId: "no" } },
      });
      exactCandidate.market = {
        ...exactCandidate.market,
        livePriceCheck: quote("2026-10-01T10:30Z"),
      };
      const exact = buildHolderResearchDecisionCacheRecord({
        candidate: exactCandidate,
        policy: p,
        model: p.model,
        output: { status: "SKIP", rationale: "duplicate" },
        editorialDuplicate: true,
        confirmedExactDuplicateOfNoteId: "delivered",
        now: new Date("2026-10-01T10:30Z"),
      });
      const current = {
        ...exactCandidate,
        liveQuantitiesComplete: true,
        market: {
          ...exactCandidate.market,
          livePriceCheck: quote("2026-10-01T17:30Z"),
        },
        comparisonPositions: [{ ...position, observedAt: "2026-10-01T16:20Z" }],
      };
      const later = {
        candidate: current,
        policy: p,
        cachedDecision: parseHolderResearchCachedDecision(
          JSON.stringify(exact),
        ),
        checkedBackground: true,
        now: new Date("2026-10-01T17:30Z"),
      };
      const delivery = fixtureValue(current.publicationHistory?.items[0]);
      const roundTrip = (ask: number, anchor = 0.59) => ({
        ...current,
        market: {
          ...current.market,
          livePriceCheck: quote(later.now.toISOString(), ask),
        },
        publicationHistory: {
          status: "ok" as const,
          items: [
            {
              ...delivery,
              priceSnapshot: {
                version: 1 as const,
                marketId: delivery.marketId,
                venue: current.market.venue,
                side: delivery.side,
                preparedAt: delivery.publishedAt,
                quoteAsOf: delivery.publishedAt,
                ask: anchor,
                bid: null,
                quoteQuality: "quoted_ask" as const,
                quoteSource: "native_ask" as const,
                displayPrice: anchor,
                displayPriceSource: "delivery_target" as const,
              },
            },
          ],
        },
      });
      const returned = roundTrip(0.58);
      const published = {
        ...returned,
        market: {
          ...returned.market,
          previousNote: { ...previousNote([]), noteId: delivery.noteId },
        },
      };
      const updated: HolderBackground = {
        role: "optional_context_not_holder_evidence",
        items: [
          {
            role: "external_source_summary",
            title: "New report",
            summary: "New development",
            relation: "exact",
            publishedAt: "2026-10-01T11:30Z",
            sourceUrl: "https://example.com/fact",
          },
        ],
      };
      assert.equal(
        protectHolderBallot(published, updated, p, undefined, later.now),
        true,
      );
      assert.equal(
        protectHolderBallot(published, undefined, p, undefined, later.now),
        true,
      );
      assert.equal(
        protectHolderBallot(
          published,
          { ...updated, items: [] },
          p,
          undefined,
          later.now,
        ),
        false,
      );
      const opposing = {
        ...position,
        walletId: "other",
        side: "YES" as const,
        observedAt: "2026-10-01T08:30Z",
      };
      const changed = {
        ...published,
        publicationHistory: {
          ...published.publicationHistory,
          items: [
            {
              ...published.publicationHistory.items[0],
              decisionSnapshot: {
                ...exact.snapshot,
                publicComparisonPositions: [opposing],
              },
            },
          ],
        },
        comparisonPositions: [
          ...current.comparisonPositions,
          {
            ...opposing,
            positionShares: 25000,
            observedAt: "2026-10-01T16:30Z",
          },
        ],
      };
      assert.equal(
        protectHolderBallot(
          changed,
          { ...updated, items: [] },
          p,
          undefined,
          later.now,
        ),
        true,
      );
      const deferReturn = (candidate: typeof current, prior = exact) =>
        reviewedThesisUnchanged(
          candidate,
          evaluateHolderResearchDecisionCache({
            ...later,
            candidate,
            cachedDecision: prior,
          }),
          p,
          later.now,
        );
      assert.equal(deferReturn(returned), true);
      // Sol can label the exact contract a repeat without marking the
      // (economically different) sibling story an editorial duplicate.
      const repeated = {
        status: "SKIP" as const,
        publicationComparison: {
          kind: "repeat" as const,
          baselineNoteId: "delivered",
          reason: "No new holder information.",
          materialChange: false,
          evidenceIds: [],
        },
      };
      const cachedId = exactRepeatBaseline(returned, repeated, false, true);
      assert.equal(cachedId, "delivered");
      assert.equal(
        exactRepeatBaseline(returned, repeated, false, false),
        undefined,
      );
      assert.equal(
        exactRepeatBaseline(
          { ...returned, liveQuantitiesComplete: false },
          repeated,
          false,
          true,
        ),
        undefined,
      );
      assert.equal(
        exactRepeatBaseline(
          returned,
          {
            ...repeated,
            publicationComparison: {
              ...repeated.publicationComparison,
              materialChange: true,
            },
          },
          false,
          true,
        ),
        undefined,
      );
      const skipped = {
        ...exact,
        editorialDuplicate: false,
        confirmedExactDuplicateOfNoteId: cachedId,
      };
      assert.equal(deferReturn(roundTrip(0.64), skipped), true);
      // Recheck plain SKIP on its usual schedule before comparing quantities.
      assert.equal(
        recentlyReviewedTheses(
          new Map([[skipped.candidateKey, JSON.stringify(skipped)]]),
          later.now,
        ).size,
        0,
      );
      assert.equal(
        deferReturn(roundTrip(0.64), {
          ...skipped,
          confirmedExactDuplicateOfNoteId: undefined,
        }),
        false,
      );
      assert.equal(
        deferReturn(
          {
            ...returned,
            comparisonPositions: [
              { ...current.comparisonPositions[0], positionShares: 40001 },
            ],
          },
          skipped,
        ),
        false,
      );
      // Even a large price move is not a new thesis. No verified receipt,
      // no suppression; unknown or changed shares below also force review.
      assert.equal(deferReturn(roundTrip(0.64)), true);
      assert.equal(deferReturn(roundTrip(0.57, 0.54)), true);
      assert.equal(
        deferReturn({
          ...returned,
          publicationHistory: current.publicationHistory,
        }),
        false,
      );
      assert.equal(
        deferReturn(returned, {
          ...exact,
          confirmedExactDuplicateOfNoteId: "other",
        }),
        false,
      );
      assert.equal(
        deferReturn({
          ...returned,
          comparisonPositions: [
            { ...current.comparisonPositions[0], positionShares: 40001 },
          ],
        }),
        false,
      );
      assert.equal(
        deferReturn({ ...returned, comparisonPositions: [] }),
        false,
      );
      assert.equal(
        deferReturn({ ...returned, comparisonPositionsUnavailable: true }),
        false,
      );
      assert.equal(
        deferReturn(returned, {
          ...exact,
          forceEligibleAt: later.now.toISOString(),
        }),
        false,
      );
      assert.equal(
        evaluateHolderResearchDecisionCache(later).reason,
        "confirmed_editorial_repeat",
      );
      const context = buildHolderResearchDecisionCacheRecord({
        candidate: exactCandidate,
        policy: p,
        model: p.model,
        output: { status: "CONTEXT", rationale: "prior" },
        researchQuestion: "What changed?",
        researchSummary: "No development",
        confirmedExactDuplicateOfNoteId: "delivered",
        now: new Date("2026-10-01T10:30Z"),
      });
      const marks = {
        ...current,
        market: {
          ...current.market,
          livePriceCheck: quote("2026-10-01T12:30Z"),
          sides: {
            ...current.market.sides,
            NO: { ...current.market.sides.NO, usd: 120000 },
          },
        },
        comparisonPositions: [{ ...position, observedAt: "2026-10-01T12:00Z" }],
      };
      const runContext = (candidate: typeof c) =>
        evaluateHolderResearchDecisionCache({
          ...later,
          candidate,
          cachedDecision: context,
          now: new Date("2026-10-01T12:30Z"),
        });
      assert.equal(runContext(marks).reason, "confirmed_editorial_repeat");
      // Reconstruct Dec 14 Fed Jan +25bps, normalized to this fixture's side.
      // Recorded ask, lead quantity and check times; other untracked balances
      // intentionally vary. A skipped decision must not renew its own clock.
      let replayCache: ReturnType<
        typeof buildHolderResearchDecisionCacheRecord
      > | null = null;
      const evaluated: number[] = [];
      for (const hour of [6, 9, 10, 11, 12, 13, 14]) {
        const hourAt = Date.UTC(2026, 11, 14, hour);
        const at = new Date(hourAt + 1_800_000 + 5000);
        const replay = {
          ...marks,
          market: {
            ...marks.market,
            livePriceCheck: quote(at.toISOString(), 0.78),
          },
          comparisonPositions: [
            {
              ...position,
              observedAt: new Date(hourAt).toISOString(),
              positionShares: 8672.396588,
            },
            {
              ...position,
              walletId: "other",
              strong: false,
              observedAt: new Date(hourAt).toISOString(),
              positionShares: 100000 + hour,
            },
          ],
        };
        const decision = evaluateHolderResearchDecisionCache({
          policy: p,
          candidate: replay,
          cachedDecision: replayCache,
          now: at,
          checkedBackground: true,
        });
        if (decision.action === "skip") continue;
        evaluated.push(hour);
        replayCache = buildHolderResearchDecisionCacheRecord({
          policy: p,
          candidate: replay,
          model: p.model,
          output: { status: "CONTEXT", rationale: "prior" },
          now: new Date(hourAt + 1_843_000),
          confirmedExactDuplicateOfNoteId: "delivered",
        });
      }
      assert.deepEqual(evaluated, [6, 13]);
      // Same thesis from a different discovery bucket. A rotating non-evidence
      // wallet must not reopen an otherwise unchanged exact-side review.
      const peer = {
        ...marks.comparisonPositions[0],
        walletId: "peer",
        strong: false,
      };
      const rotated = {
        ...marks,
        bucket: "sharp_side" as const,
        key: "different-route",
        comparisonPositions: [...marks.comparisonPositions, peer],
      };
      assert.equal(runContext(rotated).reason, "confirmed_editorial_repeat");
      assert.equal(
        runContext({
          ...rotated,
          comparisonPositions: [
            ...marks.comparisonPositions,
            { ...peer, strong: true },
          ],
        }).action,
        "analyze",
      );
      const incomplete = runContext({ ...marks, comparisonPositions: [] });
      assert.equal(incomplete.reason, "quantity_unavailable");
      assert.deepEqual(incomplete.meaningfulDeltaReasons, [
        "side_exposure_move:NO",
      ]);
      assert.equal(
        runContext({
          ...marks,
          comparisonPositions: [
            { ...marks.comparisonPositions[0], positionShares: 0 },
          ],
        }).reason,
        "meaningful_delta",
      );
      assert.equal(
        runContext({
          ...marks,
          comparisonPositions: [
            { ...marks.comparisonPositions[0], positionShares: 40001 },
          ],
        }).action,
        "analyze",
      );
      assert.equal(
        runContext({ ...marks, comparisonPositions: [] }).action,
        "analyze",
      );
      assert.equal(
        runContext({
          ...marks,
          market: {
            ...marks.market,
            livePriceCheck: quote("2026-10-01T12:30Z", 0.59),
          },
        }).action,
        "analyze",
      );
      assert.equal(
        evaluateHolderResearchDecisionCache({
          ...later,
          cachedDecision: context,
        }).action,
        "analyze",
      );
      assert.equal(
        parseHolderResearchCachedDecision(JSON.stringify(context))
          ?.researchQuestion,
        "What changed?",
      );
      const cheapLeg = {
        ...position,
        side: "YES" as const,
        strong: false,
        currentPrice: 0.05,
        positionShares: 10000,
      };
      const counterChanged = evaluateHolderResearchDecisionCache({
        ...later,
        cachedDecision: {
          ...exact,
          snapshot: {
            ...exact.snapshot,
            publicComparisonPositions: [position, cheapLeg],
          },
        },
        candidate: {
          ...current,
          comparisonPositions: [
            ...current.comparisonPositions,
            {
              ...cheapLeg,
              positionShares: 60000,
              observedAt: "2026-10-01T16:20Z",
            },
          ],
        },
      });
      assert.equal(counterChanged.action, "analyze");
      const bystander = {
        ...position,
        walletId: "unrelated",
        strong: false,
      };
      const changedList = {
        ...later,
        candidate: {
          ...current,
          comparisonPositions: [...current.comparisonPositions, bystander],
        },
      };
      assert.equal(
        evaluateHolderResearchDecisionCache(changedList).reason,
        "confirmed_editorial_repeat",
      );
      assert.equal(
        evaluateHolderResearchDecisionCache({
          ...changedList,
          checkedBackground: false,
        }).action,
        "analyze",
      );
      assert.equal(
        evaluateHolderResearchDecisionCache({
          ...later,
          candidate: {
            ...current,
            comparisonPositions: [
              ...current.comparisonPositions,
              { ...bystander, strong: true },
            ],
          },
        }).action,
        "analyze",
      );
      const formerLead = { ...bystander, walletId: "formerly-strong" };
      const delivered = current.publicationHistory?.items[0];
      assert.ok(delivered);
      const afterDowngrade = {
        ...current,
        publicationHistory: {
          status: "ok" as const,
          items: [
            {
              ...delivered,
              publishedAt: "2026-10-01T10:01Z",
              decisionSnapshot: {
                publicComparisonPositions: [
                  { ...formerLead, strong: true },
                  position,
                ],
              },
            },
          ],
        },
        comparisonPositions: [
          ...current.comparisonPositions,
          { ...formerLead, positionShares: 0, observedAt: "2026-10-01T17:00Z" },
        ],
      };
      assert.equal(
        evaluateHolderResearchDecisionCache({
          ...later,
          candidate: afterDowngrade,
          cachedDecision: {
            ...exact,
            snapshot: {
              ...exact.snapshot,
              publicComparisonPositions: [position, formerLead],
            },
          },
        }).action,
        "analyze",
        "a published lead's exit is material even after losing its rating",
      );
      const previous = evaluateHolderResearchDecisionCache({
        ...later,
        candidate: { ...current, comparisonPositions: [] },
      });
      assert.equal(previous.action, "analyze");
      const reviewed: HolderBackground = {
        role: "optional_context_not_holder_evidence",
        items: [],
      };
      const verified = { ...later, previous, reviewed };
      const recentUnknown = {
        ...later,
        now: new Date("2026-10-01T12:30Z"),
        cachedDecision: context,
        candidate: {
          ...marks,
          liveQuantitiesComplete: true,
          comparisonPositions: [],
        },
      };
      const missing = evaluateHolderResearchDecisionCache(recentUnknown);
      assert.equal(missing.reason, "quantity_unavailable");
      assert.equal(
        stillConfirmedAfterLiveCheck({
          ...recentUnknown,
          previous: missing,
          reviewed,
        }),
        true,
      );
      const recovered = {
        ...recentUnknown,
        candidate: {
          ...recentUnknown.candidate,
          publicationHistory: afterDowngrade.publicationHistory,
          comparisonPositions: [
            ...marks.comparisonPositions,
            {
              ...formerLead,
              positionShares: 0,
              observedAt: "2026-10-01T10:27Z",
            },
          ],
        },
      };
      const restored = evaluateHolderResearchDecisionCache(recovered);
      assert.equal(restored.action, "analyze");
      assert.ok(
        restored.meaningfulDeltaReasons.includes("recovered_delivery_change"),
      );
      assert.equal(
        stillConfirmedAfterLiveCheck({
          ...recovered,
          previous: missing,
          reviewed,
        }),
        false,
      );
      assert.equal(
        stillConfirmedAfterLiveCheck({
          ...recentUnknown,
          previous: missing,
          reviewed,
          candidate: {
            ...recentUnknown.candidate,
            comparisonPositions: [...marks.comparisonPositions, cheapLeg],
          },
        }),
        false,
      );
      assert.equal(stillConfirmedAfterLiveCheck(verified), true);
      assert.equal(
        stillConfirmedAfterLiveCheck({
          ...verified,
          candidate: { ...current, liveQuantitiesComplete: false },
        }),
        false,
      );
      assert.equal(
        stillConfirmedAfterLiveCheck({ ...verified, reviewed: undefined }),
        false,
      );
      assert.equal(
        stillConfirmedAfterLiveCheck({
          ...verified,
          candidate: { ...current, comparisonPositions: [] },
        }),
        false,
      );
      assert.equal(
        stillConfirmedAfterLiveCheck({
          ...verified,
          reviewed: {
            ...reviewed,
            items: [
              {
                title: "Update",
                summary: "New evidence",
                sourceUrl: "https://example.com/new",
                role: "external_source_summary",
                relation: "semantic",
                publishedAt: "2026-10-01T16:30Z",
              },
            ],
          },
        }),
        false,
      );
      assert.equal(
        stillConfirmedAfterLiveCheck({
          ...verified,
          candidate: {
            ...current,
            market: {
              ...current.market,
              livePriceCheck: quote("2026-10-01T17:30Z", 0.86),
            },
          },
        }),
        false,
      );
      for (const failOpen of [
        { ...later, checkedBackground: false },
        {
          ...later,
          candidate: {
            ...current,
            market: {
              ...current.market,
              livePriceCheck: quote("2026-10-01T17:30Z", 0.86),
            },
          },
        },
        {
          ...later,
          candidate: {
            ...current,
            market: {
              ...current.market,
              livePriceCheck: quote("2026-10-01T10:30Z"),
            },
          },
        },
        {
          ...later,
          cachedDecision: {
            ...exact,
            confirmedExactDuplicateOfNoteId: undefined,
          },
        },
        {
          ...later,
          cachedDecision: {
            ...exact,
            confirmedExactDuplicateOfNoteId: "sibling-note",
          },
        },
        {
          ...later,
          candidate: { ...current, comparisonPositions: c.comparisonPositions },
        },
        {
          ...later,
          candidate: {
            ...current,
            comparisonPositions: [
              {
                ...fixtureValue(current.comparisonPositions[0]),
                positionShares: 80_000,
              },
            ],
          },
        },
        {
          ...later,
          candidate: {
            ...current,
            market: { ...current.market, yesProbability: 0.99 },
          },
        },
        { ...later, now: new Date(fixtureValue(exact.forceEligibleAt)) },
      ])
        assert.notEqual(
          evaluateHolderResearchDecisionCache(failOpen).reason,
          "confirmed_editorial_repeat",
        );
      assert.equal(
        evalAt({ ...moved, comparisonPositions: [] }).action,
        "analyze",
      );
      assert.equal(
        evalAt({ ...moved, comparisonPositionsUnavailable: true }).action,
        "analyze",
      );
      const increased = {
        ...moved,
        comparisonPositions: [
          {
            ...position,
            positionShares: 60000,
            observedAt: "2026-10-01T11:00Z",
          },
        ],
      };
      const result = evalAt(increased);
      assert.equal(result.action, "analyze");
      const change = holderChangeBrief(
        applyHolderResearchPreviousDecisionContext(increased, result),
        p,
      );
      assert.equal(
        change.sinceLastCheck?.materialQuantityChanges[0]?.afterShares,
        60000,
      );
      assert.equal(change.sinceLastCheck?.sideProbabilityChangePp, -16);
      c.market.holders[0].discoveryActivity = {
        lastSeen: "2026-10-01T10:00Z",
        action: "BUY",
        at: "2026-10-01T12:00Z",
        usd: 1,
      };
      assert.equal(
        evalAt({ ...c, discovery: holderDiscovery(c, p) }).action,
        "skip",
      );
      c.market.holders[0].discoveryActivity.usd = 5500;
      assert.equal(
        evalAt({
          ...c,
          discovery: {
            unseen24h: false,
            freshSupport: true,
            increased: 1,
            reduced: 0,
            estimatedIncreaseUsd: 5500,
            latestIncreaseAt: "2026-10-01T12:00Z",
          },
        }).action,
        "analyze",
      );
      // BUY recorded after the 10:28 scan, before the 10:30 cache write.
      c.market.holders[0].discoveryActivity = {
        lastSeen: "2026-10-01T10:28Z",
        at: "2026-10-01T10:00Z",
        availableAt: "2026-10-01T10:29Z",
        action: "BUY",
        usd: 6752,
      };
      const late = { ...c, discovery: holderDiscovery(c, p) };
      assert.ok(
        evalAt(late).meaningfulDeltaReasons.includes("fresh_sharp_increase"),
      );
      const seenCache = buildHolderResearchDecisionCacheRecord({
        candidate: late,
        policy: p,
        model: p.model,
        output: { status: "SKIP", rationale: "seen" },
        now: new Date("2026-10-01T10:30Z"),
      });
      assert.equal(alreadyReviewedBuy(late, seenCache), true);
      const recentBuys = new Set([late.thesisKey]),
        priorBuys = new Map([[late.thesisKey, JSON.stringify(seenCache)]]);
      assert.equal(
        freshHolderLead(
          { ...late, hasMaterialActivitySincePublication: false },
          recentBuys,
          priorBuys,
        ),
        false,
      );
      assert.equal(
        freshHolderLead(
          { ...late, hasMaterialActivitySincePublication: true },
          recentBuys,
          priorBuys,
        ),
        true,
      );
      assert.equal(
        alreadyReviewedBuy(
          {
            ...late,
            market: {
              ...late.market,
              holders: late.market.holders.map((h) => ({
                ...h,
                discoveryActivity: h.discoveryActivity
                  ? { ...h.discoveryActivity, usd: 9000 }
                  : undefined,
              })),
            },
          },
          seenCache,
        ),
        false,
      );
      assert.equal(
        evaluateHolderResearchDecisionCache({
          candidate: late,
          policy: p,
          cachedDecision: seenCache,
          now: new Date("2026-10-01T10:40Z"),
        }).action,
        "skip",
      );
    },
  },
  {
    name: "Jev can research a fresh single sports side without publishing it, and cached siblings do not consume event slots",
    run: () => {
      const p = policy({
        preTriageActionabilityEnabled: true,
        singleGameSportsClusterOnly: true,
        minScore: 0,
        selectionEventDiversityEnabled: true,
        selectionEventSoftCapPerEvent: 1,
      });
      const c = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Sports",
          eventTitle: "Team Alpha vs. Team Bravo",
          marketTitle: "Team Alpha",
          closeTime: new Date(Date.now() + 4 * 3_600_000).toISOString(),
          holders: [holder("NO", { positionUsd: 32000 })],
        }),
        p,
      ).find((x) => x.bucket === "sharp_side");
      assert.ok(c);
      c.discovery = {
        unseen24h: true,
        freshSupport: false,
        increased: 0,
        reduced: 0,
        latestIncreaseAt: null,
        estimatedIncreaseUsd: null,
      };
      const second = {
        ...c,
        key: c.key + "2",
        market: { ...c.market, marketId: "sibling" },
      };
      const opts = { candidates: [c, second], baseline: [], policy: p };
      const raw = selectHolderResearchJevShortlist({
        ...opts,
        lookahead: true,
      });
      assert.equal(raw.length, 2);
      assert.equal(selectHolderResearchJevShortlist(opts).length, 1);
      assert.deepEqual(
        capHolderResearchJevEvents(raw.slice(1), [], p),
        raw.slice(1),
      );
      const many = Array.from({ length: 32 }, (_, n) => ({
        ...c,
        key: "a" + n,
        market: { ...c.market, marketId: "same-event-" + n },
      }));
      const outside = {
        ...second,
        key: "z",
        market: { ...second.market, eventId: "other-event" },
      };
      assert.deepEqual(
        selectHolderResearchJevShortlist({
          ...opts,
          policy: { ...p, maxCandidatesPerRun: 2 },
          lookahead: true,
          baseline: [c],
          candidates: [...many, outside],
        }).map((x) => x.key),
        ["z"],
      );
      const lead = fixtureValue(raw[0]);
      assert.equal(lead.researchOnly, "sports_lead");
      const nominated = {
        ...lead,
        jevPreTriage: { model: "jev", selectedAt: new Date().toISOString() },
      };
      assert.equal(
        buildHolderResearchDecisionFeaturesV2(nominated, p).gates
          .jevHorizonReviewSelected,
        false,
      );
      assert.match(
        JSON.stringify(
          buildHolderResearchTriageCandidatePromptJson(nominated, p),
        ),
        /"jevHorizonReviewSelected":false/,
      );
      assert.equal(
        buildHolderResearchCandidatePromptJson(nominated, p).horizonReview,
        null,
      );
      assert.doesNotMatch(
        String(
          buildHolderResearchExternalSearchInputV2(nominated, p, "news_timing")
            .instruction,
        ),
        /distant-horizon/,
      );
      assert.equal(
        applyHolderResearchPublishQualityGate({
          candidate: lead,
          policy: p,
          output: publishOutput(lead),
        }).status,
        "CONTEXT",
      );
      assert.equal(
        selectHolderResearchJevShortlist({
          ...opts,
          candidates: [{ ...c, discovery: undefined }],
        }).length,
        0,
      );
    },
  },
  {
    name: "legacy caller also preserves the structured brief and verifies citations before any display cap",
    run: async () => {
      const p = {
        ...policy(),
        externalSearchEnabled: true,
        forceExternalSearchForInvestigations: true,
      };
      const summary =
        "Dated supporting observation. ".repeat(95) +
        "However the exact-contract exception contradicts this thesis.";
      const title = "Long original source title ".repeat(12);
      const result = await runExternalResearch({
        candidate: sharpMinorityCandidate(p),
        policy: p,
        dryRun: false,
        researchNeed: "resolution_context",
        useV2: false,
        apiKey: "test-only",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              id: "test-response",
              model: "grok-test",
              status: "completed",
              citations: ["https://example.com/verified"],
              output_text: JSON.stringify({
                status: "ok",
                verdict: "mixed",
                timing: "unknown",
                summary,
                citations: ["a", "b", "c"]
                  .map((id) => ({
                    title: id,
                    url: `https://example.com/${id}`,
                    publishedAt: null,
                  }))
                  .concat([
                    {
                      title,
                      url: "https://example.com/verified#passage",
                      publishedAt: null,
                    },
                  ]),
                freshFact: null,
                comparableOdds: null,
              }),
            }),
            { headers: { "x-request-id": "test-request" } },
          ),
      });
      assert.equal(result.status, "ok");
      assert.equal(result.summary, summary);
      assert.equal(result.citations.length, 1);
      assert.equal(result.citations[0]?.title, title.trim());
      assert.equal(result.citations[0]?.url, "https://example.com/verified");
      assert.equal(result.diagnostics?.rawCitationCount, 4);
      assert.equal(result.diagnostics?.verifiedCitationCount, 1);
      assert.equal(result.diagnostics?.model, "grok-test");
      assert.equal(result.diagnostics?.requestId, "test-request");
      assert.ok(
        result.diagnostics?.schemaIssues.some(
          (issue) => issue.path === "summary",
        ),
      );
      const canonical = parseHolderResearchExternalResearchV2(result);
      const final = buildHolderResearchCandidatePromptJsonV2(
        sharpMinorityCandidate(p),
        p,
        canonical,
      );
      assert.ok(JSON.stringify(final).includes(summary));
      const originalFetch = globalThis.fetch;
      const originalKey = env.openRouterKey;
      try {
        env.openRouterKey = "test-only";
        const candidate = sharpMinorityCandidate(p);
        globalThis.fetch = (async (_url, init) => {
          const body = JSON.parse(String(init?.body));
          assert.ok(
            body.messages.some((message: { content: string }) =>
              message.content.includes(summary),
            ),
          );
          return new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: "stop",
                  message: {
                    content: JSON.stringify(publishOutput(candidate)),
                  },
                },
              ],
              usage: { cost: 0.001 },
            }),
          );
        }) as typeof fetch;
        const decision =
          await holderResearchModelTestHooks.callHolderResearchModel({
            candidate,
            policy: p,
            externalResearch: result,
            useV2: false,
          });
        assert.equal(
          (decision.modelMeta.external_research as { summary: string }).summary,
          summary,
        );
      } finally {
        globalThis.fetch = originalFetch;
        env.openRouterKey = originalKey;
      }
      assert.equal(
        resolveVerifiedExternalSourceUrl(
          "https://example.com/verified?different=article",
          result.foundSources,
        ),
        null,
      );
    },
  },
  {
    name: "failed search preserves provider sources and exact completion/schema diagnostics",
    run: async () => {
      const p = {
        ...policy(),
        externalSearchEnabled: true,
        forceExternalSearchForInvestigations: true,
      };
      for (const example of [
        {
          http: 500,
          payload: {
            error: {
              code: "upstream_error",
              message: "never log this raw body",
            },
          },
          error: /HTTP 500/,
        },
        {
          http: 200,
          payload: {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
          },
          error: /incomplete/,
        },
        {
          http: 200,
          payload: { status: "completed", output_text: "{broken" },
          error: /invalid_structured_research_json/,
        },
        {
          http: 200,
          payload: {
            status: "completed",
            output_text: JSON.stringify({
              status: "ok",
              verdict: "mixed",
              timing: "unknown",
              summary: "Claim with a non-provider source.",
              citations: [
                {
                  title: "Forged",
                  url: "https://example.com/forged",
                  publishedAt: null,
                },
              ],
              freshFact: null,
              comparableOdds: null,
            }),
          },
          error: /search_sources_not_verified/,
        },
      ]) {
        const result = await runExternalResearch({
          candidate: sharpMinorityCandidate(p),
          policy: p,
          dryRun: false,
          researchNeed: "market_context",
          useV2: true,
          apiKey: "test-only",
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                id: "diagnostic-response",
                citations: ["https://example.com/discovered"],
                ...example.payload,
              }),
              { status: example.http },
            ),
        });
        assert.equal(result.status, "error");
        assert.match(result.error ?? "", example.error);
        assert.doesNotMatch(result.error ?? "", /never log/);
        assert.deepEqual(result.foundSources, [
          "https://example.com/discovered",
        ]);
        assert.equal(result.diagnostics?.responseId, "diagnostic-response");
        assert.equal(result.diagnostics?.httpStatus, example.http);
        assert.equal(result.diagnostics?.foundSourceCount, 1);
      }
    },
  },
  {
    name: "V1 triage receives contract and opposing holder without inventing entry or bankroll",
    run: () => {
      const p = policy({ promptHoldersLimit: 2 });
      const candidate = sharpMinorityCandidate(p, {
        marketDescription:
          "Only the official second-round result before the deadline counts.",
        resolutionSource: "Official election commission",
        holders: [
          holder("NO", { walletUsdLikeBalance: 0, ownerUsdLikeBalance: null }),
          holder("YES", { positionUsd: 8_000, resolvedWinRateEdge30d: 0.22 }),
        ],
      });
      const input = buildHolderResearchTriageCandidatePromptJson(
        candidate,
        p,
        new Date("2026-01-02T00:00:00.000Z"),
      );
      assert.equal(input.currentDate, "2026-01-02T00:00:00.000Z");
      assert.match(JSON.stringify(input.mkt), /second-round/);
      const holders = input.holders as Array<Record<string, unknown>>;
      assert.deepEqual(
        holders.map((entry) => entry.side),
        ["NO", "YES"],
      );
      assert.equal(holders[0]?.entry, null);
      assert.equal(holders[0]?.positionSnapshotAt, null);
      assert.equal(holders[1]?.edgeZ30d, 2.1);
      const cash = holders[0]?.observedCash as Record<string, unknown>;
      assert.equal(cash.walletUsdLike, 0);
      assert.equal(cash.ownerUsdLike, null);
      assert.match(String(cash.scope), /not total wealth/);
      const final = buildHolderResearchCandidatePromptJson(candidate, p);
      assert.deepEqual(
        (final.holders as Array<Record<string, unknown>>).map(
          (entry) => entry.side,
        ),
        ["NO", "YES"],
      );
    },
  },
  {
    name: "cross-candidate related holdings are restored with one bounded existing query",
    run: async () => {
      const p = policy({ maxHolderContextPositionsPerHolder: 2 });
      const first = sharpMinorityCandidate(p, {
        marketId: "polymarket:first",
        holders: [holder("NO", { positionUsd: 10_000 })],
      });
      const second = sharpMinorityCandidate(p, {
        marketId: "polymarket:second",
        holders: [holder("NO", { positionUsd: 20_000 })],
      });
      let queries = 0;
      const db = {
        query: async () => {
          queries++;
          return { rows: [] };
        },
      } as unknown as import("pg").PoolClient;
      const result = await enrichHolderResearchHolderContext(
        db,
        [first, second, second],
        p,
      );
      assert.equal(queries, 1);
      assert.deepEqual(
        result[0]?.market.holders[0]?.relatedOpenPositions.map(
          (position) => position.marketId,
        ),
        ["polymarket:second"],
      );
      assert.deepEqual(
        result[1]?.market.holders[0]?.relatedOpenPositions.map(
          (position) => position.marketId,
        ),
        ["polymarket:first"],
      );
      assert.equal(
        result[0]?.market.holders[0]?.relatedOpenPositions[0]?.snapshotAt,
        null,
      );
      assert.equal(first.market.holders[0]?.relatedOpenPositions.length, 0);
      first.market.eventId = second.market.eventId = "event-A";
      const other = sharpMinorityCandidate(p, {
        marketId: "other",
        eventId: "event-B",
        holders: [holder("NO", { positionUsd: 100000 })],
      });
      const [enriched] = await enrichHolderResearchHolderContext(
        db,
        [first, other, second, second],
        { ...p, maxHolderContextPositionsPerHolder: 1 },
      );
      const actor = enriched.market.holders[0];
      const portfolio = holderEventExposure(actor, "event-A");
      assert.equal(portfolio?.selectedShareOfShownUsd, 0.3333);
      assert.equal(portfolio?.otherLegs.length, 1);
      assert.equal(holderEventExposure(actor, null), undefined);
      assert.equal(holderEventExposure(actor, "event-B"), undefined);
    },
  },
  {
    name: "opposing evidence is a caveat not a buy target or automatic V2 veto",
    run: () => {
      const p = policy({ publishMinScore: 0 });
      const candidate = sharpMinorityCandidate(p, {
        holders: [holder("NO"), holder("YES", { positionUsd: 20_000 })],
        livePriceCheck: {
          blockersBySide: { YES: [], NO: [] },
          checkedAt: new Date().toISOString(),
          fresh: true,
          sideBuyPrices: { YES: 0.55, NO: 0.45 },
          tokenIds: ["yes", "no"],
          yesProbability: 0.55,
        },
      });
      candidate.evidence.push({
        id: `holder:${holder("YES").walletId}:YES`,
        kind: "holder",
        title: "Opposing holder",
        summary: "A strong opposite-side position.",
        relevance: 0.8,
      });
      const payload = buildHolderResearchCandidatePromptJsonV2(
        candidate,
        p,
        parseHolderResearchExternalResearchV2({}),
      );
      const evidence = payload.evidence as Array<{
        id: string;
        side: "YES" | "NO" | null;
      }>;
      const selectedId = evidence.find((entry) => entry.side === "NO")?.id;
      const opposingId = evidence.find((entry) => entry.side === "YES")?.id;
      assert.ok(selectedId);
      assert.ok(opposingId);
      const output = parseHolderResearchFinalOutputV2({
        version: "holder_research_v2",
        verdict: "publish",
        evidence_assessment: "adequate",
        reason_codes: ["holder_evidence"],
        rationale:
          "The specific selected-side thesis survives the stated disagreement.",
        evidence_ids: [selectedId, opposingId],
        copy: {
          headline: "Credible trader backs the less obvious outcome",
          why_now:
            "The observed position supports a specific alternative to the consensus.",
          caveats: ["A strong opposing holder disagrees."],
        },
      });
      const externalResearch = parseHolderResearchExternalResearchV2({
        status: "ok",
        verdict: "supports_opposite_side",
        timing: "unknown",
        summary:
          "A dated report favors the other outcome but does not resolve the contract.",
        citations: [
          {
            title: "Contrary report",
            url: "https://example.com/contrary",
            publishedAt: null,
          },
        ],
      });
      const adapted = adaptHolderResearchFinalOutputV2({
        candidate,
        output,
        externalResearch,
        policy: p,
      });
      assert.equal(adapted.status, "PUBLISH");
      assert.equal(adapted.public_context_risk, "conflicts_holder");
      const targets = buildHolderResearchWalletTargets(
        candidate,
        adapted.evidence_ids,
        p,
      );
      assert.deepEqual(
        targets.map((target) => target.meta.side),
        ["NO"],
      );
      assert.equal(
        adaptHolderResearchFinalOutputV2({
          candidate,
          output: { ...output, evidence_ids: [opposingId] },
          externalResearch,
          policy: p,
        }).status,
        "CONTEXT",
      );
      for (const assessment of [
        "mixed",
        "contradicted",
        "insufficient",
      ] as const)
        assert.equal(
          adaptHolderResearchFinalOutputV2({
            candidate,
            output: { ...output, evidence_assessment: assessment },
            externalResearch,
            policy: p,
          }).status,
          "CONTEXT",
        );
    },
  },
  {
    name: "final background retains indirect leads without promoting them to verified facts",
    run: () => {
      const background: HolderBackground = {
        role: "optional_context_not_holder_evidence",
        items: [
          {
            role: "prior_hunch_analysis",
            title: "Prior thesis",
            summary: "An earlier interpretation, not an independent fact.",
            publishedAt: "2026-01-01T00:00:00Z",
            sourceUrl: null,
            relation: "exact",
          },
          {
            role: "external_source_summary",
            title: "Unverified news",
            summary: "Do not promote this into public fact.",
            publishedAt: "2026-01-01T00:00:00Z",
            sourceUrl: "https://example.com/unverified",
            relation: "semantic",
          },
        ],
      };
      const context = withHolderResearchBackground({}, background, "final")
        .backgroundContext as { items: Array<{ role: string; use: string }> };
      assert.equal(context.items.length, 2);
      assert.equal(context.items[0]?.role, "prior_hunch_analysis");
      assert.match(context.items[0]?.use ?? "", /not independent news/);
      assert.equal(context.items[1]?.role, "external_source_summary");
      assert.match(
        context.items[1]?.use ?? "",
        /not verified by this research/,
      );
      assert.match(context.items[1]?.use ?? "", /May inform hypotheses/);
      for (const prompt of [
        buildHolderResearchSystemPrompt(),
        buildHolderResearchSystemPromptV2(),
      ]) {
        assert.match(prompt, /indirect cross-topic mechanisms/);
        assert.match(prompt, /not established causation/);
        assert.match(
          prompt,
          /validated externalResearch citations for public outside facts/,
        );
      }
    },
  },
  {
    name: "V1 and V2 receive cross-topic background even when search fails or cites another source",
    run: () => {
      const background: HolderBackground = {
        role: "optional_context_not_holder_evidence",
        items: [
          {
            role: "external_source_summary",
            title: "Economic pressure and negotiation incentives",
            summary:
              "A possible economic mechanism to examine, not evidence of an agreement.",
            sourceUrl: "https://example.com/economic-pressure",
            publishedAt: "2026-09-24T00:00:00Z",
            relation: "topic",
            confirmation: "developing",
            sourceTier: "wire",
          },
          {
            role: "external_source_summary",
            title: "Geopolitical risk and demand for liquidity",
            summary:
              "Possible cross-asset context, not proof that Bitcoin met a contract threshold.",
            sourceUrl: null,
            publishedAt: null,
            relation: "semantic",
            confirmation: "unconfirmed",
          },
        ],
      };
      const originalBackground = structuredClone(background);
      const candidate = sharpMinorityCandidate();
      for (const status of [
        "ok",
        "no_evidence",
        "error",
        "skipped",
        "not_requested",
      ]) {
        const research = parseHolderResearchExternalResearchV2({
          status,
          verdict: "unknown",
          timing: "unknown",
          summary: "No conclusion about the background leads.",
          citations: [
            {
              title: "An unrelated search source",
              url: "https://example.com/other",
              publishedAt: "2026-09-24T00:00:00Z",
            },
          ],
        });
        for (const original of [
          {
            ...buildHolderResearchCandidatePromptJson(candidate, policy()),
            externalResearch: research,
          },
          buildHolderResearchCandidatePromptJsonV2(
            candidate,
            policy(),
            research,
          ),
        ]) {
          const originalJson = JSON.stringify(original);
          const attached = withHolderResearchBackground(
            original,
            background,
            "final",
            verifiedHolderBackgroundSourceUrls(research),
          );
          const context = attached.backgroundContext as Omit<
            HolderBackground,
            "items"
          > & {
            items: Array<HolderBackground["items"][number] & { use: string }>;
          };
          assert.equal(context.items.length, 2);
          for (const [index, item] of context.items.entries()) {
            const { use, ...document } = item;
            assert.deepEqual(document, background.items[index]);
            assert.match(use, /not verified by this research/);
            assert.match(use, /not establish public facts/);
          }
          assert.equal(attached.externalResearch, original.externalResearch);
          assert.equal(JSON.stringify(original), originalJson);
          assert.throws(
            () =>
              assertHolderResearchEvidenceIdsAllowed(
                ["https://example.com/economic-pressure"],
                candidate.evidence.map((item) => item.id),
              ),
            /unknown evidence ids/,
          );
        }
      }
      assert.deepEqual(background, originalBackground);
      const original = { marker: "unchanged" };
      assert.equal(
        withHolderResearchBackground(original, undefined, "final"),
        original,
      );
      assert.equal(
        withHolderResearchBackground(
          original,
          { ...background, items: [] },
          "final",
        ),
        original,
      );
    },
  },
  {
    name: "24h relative YES returns never become probability points or a price-against gate",
    run: () => {
      const now = new Date("2026-09-06T12:30:00Z");
      const baseline = {
        yes: 0.2,
        no: 0.8,
        yesAt: "2026-09-05T12:00:00Z",
        noAt: "2026-09-05T12:00:00Z",
      };
      const movement = buildHolderResearchPriceMovement({
        baseline,
        yesProbabilityNow: 0.22,
        now,
      });
      assert.ok(
        Math.abs((movement.yesDeltaProbability24h ?? NaN) - 0.02) < 1e-9,
      );
      assert.ok(Math.abs((movement.yesRelativeReturn24h ?? NaN) - 0.1) < 1e-9);
      assert.ok(Math.abs((movement.noRelativeReturn24h ?? NaN) + 0.025) < 1e-9);
      const p = policy();
      const m = market({ yesProbability: 0.22 });
      m.marketMovementContext = {
        ...m.marketMovementContext,
        yesProbabilityNow: 0.22,
        yesDeltaProbability24h: movement.yesDeltaProbability24h,
        priceBaseline: baseline,
        priceMovement: movement,
      };
      const candidate = buildHolderResearchCandidatesFromMarket(m, p).find(
        (c) => c.side === "NO",
      );
      assert.ok(candidate);
      assert.equal(
        buildHolderResearchQualityAssessment(candidate, p).priceContext,
        "flat",
      );
      const features = buildHolderResearchDecisionFeaturesV2(candidate, p, now);
      assert.ok(
        Math.abs((features.timing.priceChange24hForSide ?? NaN) + 0.02) < 1e-9,
      );
      assert.equal(features.timing.priceChangeUnit, "probability");
      candidate.market.marketMovementContext.previousDecisionYesProbability = 0.21;
      const priceState = buildMarketPriceState({
        now,
        yesTop: { bestBid: 0.29, bestAsk: 0.31, ts: now },
        noTop: { bestBid: 0.69, bestAsk: 0.71, ts: now },
      });
      const live = applyHolderResearchLivePriceChecks([candidate], {
        checkedAt: now,
        marketStates: new Map([
          [m.marketId, { fresh: true, priceState, tokenIds: ["yes", "no"] }],
        ]),
      })[0];
      assert.ok(live);
      assert.ok(
        Math.abs(
          (live.market.marketMovementContext.yesDeltaProbability24h ?? NaN) -
            0.1,
        ) < 1e-9,
      );
      assert.ok(
        Math.abs(
          (live.market.marketMovementContext.yesChangeSincePreviousDecision ??
            NaN) - 0.09,
        ) < 1e-9,
      );
      assert.equal(
        live.market.marketMovementContext.yesProbabilityNow,
        live.market.yesProbability,
      );
      assert.equal(
        buildHolderResearchQualityAssessment(live, p).priceContext,
        "against_signal",
      );
      const stale = applyHolderResearchLivePriceChecks([candidate], {
        checkedAt: now,
        marketStates: new Map([
          [m.marketId, { fresh: false, priceState, tokenIds: [] }],
        ]),
      })[0];
      assert.ok(stale);
      assert.equal(
        stale.market.marketMovementContext.yesDeltaProbability24h,
        null,
      );
      const cached = buildHolderResearchDecisionCacheRecord({
        candidate,
        output: { status: "CONTEXT", rationale: "prior" },
        model: "test",
        policy: p,
        now,
      });
      delete cached.snapshot.priceMovementVersion;
      assert.equal(
        evaluateHolderResearchDecisionCache({
          candidate,
          cachedDecision: cached,
          policy: p,
          now,
        }).action,
        "analyze",
      );
      cached.status = "PUBLISH";
      cached.nextEligibleAt = "2026-09-07T12:30:00Z";
      assert.equal(
        evaluateHolderResearchDecisionCache({
          candidate,
          cachedDecision: cached,
          policy: p,
          now,
        }).action,
        "analyze",
      );
    },
  },
  {
    name: "telegram market identity keeps parent context for compact child labels",
    run: () => {
      const presentation = {
        positions: {
          YES: { canonicalLabel: "YES", shortLabel: "YES" },
          NO: { canonicalLabel: "NO", shortLabel: "NO" },
        },
        predicate: "Bitcoin reaches $70K in July",
        source: "derived",
        subject: "Bitcoin",
      };
      const identity = buildTelegramMarketIdentityV1({
        asOf: new Date("2026-07-17T00:00:00.000Z"),
        eventId: "polymarket:btc-july",
        eventTitle: "What price will Bitcoin hit in July?",
        marketId: "polymarket:btc-70k",
        marketTitle: "↑ 70,000",
        presentation,
        selectedSide: "NO",
        venue: "polymarket",
      });
      assert.ok(identity);
      assert.equal(identity.subject, "What price will Bitcoin hit in July?");
      assert.equal(
        identity.predicate,
        "What price will Bitcoin hit in July?: ↑ 70,000",
      );
      assert.equal(identity.selectedSide, "NO");
      assert.equal(
        buildTelegramMarketIdentityV1({
          asOf: new Date("2026-07-17T00:00:00.000Z"),
          eventId: null,
          eventTitle: null,
          marketId: "polymarket:btc-70k",
          marketTitle: "↑ 70,000",
          presentation,
          selectedSide: "NO",
          venue: "polymarket",
        }),
        null,
      );
    },
  },
  {
    name: "signal price snapshot is strict, side-oriented, and bounded by freshness",
    run: () => {
      const now = new Date("2026-07-17T00:10:00.000Z");
      const tops = {
        YES: {
          ask: 0.18,
          asOf: "2026-07-17T00:09:59.000Z",
          bid: 0.16,
          tokenId: "yes-token",
        },
        NO: {
          ask: 0.84,
          asOf: "2026-07-17T00:09:58.000Z",
          bid: 0.82,
          tokenId: "no-token",
        },
      };
      const built = buildSignalPriceSnapshotV1({
        marketId: "polymarket:btc-70k",
        maxAgeMs: 10 * 60_000,
        now,
        selectedSide: "NO",
        tops,
        venue: "polymarket",
      });
      assert.equal(built.ok, true);
      if (!built.ok) return;
      assert.equal(built.value.displaySide, "NO");
      assert.equal(built.value.displayPrice, 0.83);
      assert.equal(built.value.NO.ask, 0.84);
      assert.equal(built.value.asOf, "2026-07-17T00:09:58.000Z");

      const stale = buildSignalPriceSnapshotV1({
        marketId: "polymarket:btc-70k",
        maxAgeMs: 10 * 60_000,
        now,
        selectedSide: "NO",
        tops: {
          ...tops,
          NO: { ...tops.NO, asOf: "2026-07-16T23:59:59.000Z" },
        },
        venue: "polymarket",
      });
      assert.deepEqual(stale, { ok: false, reason: "stale_price_snapshot" });

      const crossed = buildSignalPriceSnapshotV1({
        marketId: "polymarket:btc-70k",
        maxAgeMs: 10 * 60_000,
        now,
        selectedSide: "NO",
        tops: { ...tops, NO: { ...tops.NO, ask: 0.8, bid: 0.82 } },
        venue: "polymarket",
      });
      assert.deepEqual(crossed, {
        ok: false,
        reason: "price_side_mismatch",
      });
    },
  },
  {
    name: "research update contract uses selected-side deltas and deterministic priority",
    run: () => {
      const currentPriceResult = buildSignalPriceSnapshotV1({
        marketId: "polymarket:btc-70k",
        maxAgeMs: 10 * 60_000,
        now: new Date("2026-07-17T00:10:00.000Z"),
        selectedSide: "NO",
        tops: {
          YES: {
            ask: 0.18,
            asOf: "2026-07-17T00:09:58.000Z",
            bid: 0.16,
            tokenId: "yes-token",
          },
          NO: {
            ask: 0.84,
            asOf: "2026-07-17T00:09:58.000Z",
            bid: 0.82,
            tokenId: "no-token",
          },
        },
        venue: "polymarket",
      });
      assert.equal(currentPriceResult.ok, true);
      if (!currentPriceResult.ok) return;
      const previous = {
        evidenceHolders: [
          { positionUsd: 12_000, side: "NO" as const, walletId: "wallet-1" },
        ],
        sides: {
          YES: { sharpHolders: 1, usd: 2_000, wallets: 1 },
          NO: { sharpHolders: 1, usd: 12_000, wallets: 1 },
        },
        yesProbability: 0.25,
      };
      const current = {
        evidenceHolders: [
          { positionUsd: 20_000, side: "NO" as const, walletId: "wallet-1" },
        ],
        sides: {
          YES: { sharpHolders: 1, usd: 2_000, wallets: 1 },
          NO: { sharpHolders: 2, usd: 20_000, wallets: 2 },
        },
        yesProbability: 0.17,
      };
      const materiality = {
        minMeaningfulHolderPctDelta: 0.1,
        minMeaningfulHolderUsdDelta: 1_000,
        minMeaningfulOddsDelta: 0.02,
        minMeaningfulSidePctDelta: 0.1,
        minMeaningfulSideUsdDelta: 1_000,
        strongPriceMoveCents: 5,
      };
      const input = {
        baselineAsOf: "2026-07-16T23:00:00.000Z",
        baselineNoteId: "00000000-0000-4000-8000-000000000001",
        current,
        currentPrice: currentPriceResult.value,
        holderWalletId: "wallet-1",
        materiality,
        previous,
        selectedSide: "NO" as const,
        thesisKey: "holder_research:v2:polymarket:btc-70k:NO",
      };
      const first = buildHolderResearchUpdateV1(input);
      const second = buildHolderResearchUpdateV1(input);
      assert.equal(first.ok, true);
      assert.deepEqual(second, first);
      if (!first.ok) return;
      assert.equal(first.value.primaryReason.kind, "price_moved_with_thesis");
      if (first.value.primaryReason.kind !== "price_moved_with_thesis") return;
      assert.equal(first.value.primaryReason.delta, 0.08);
      assert.equal(first.value.ctaIntent, "buy");
      assert.equal(first.value.reasons.length, 3);
      assert.equal(first.value.fingerprint.length, 64);
    },
  },
  {
    name: "research update contract fails closed for unsupported-only deltas",
    run: () => {
      const currentPriceResult = buildSignalPriceSnapshotV1({
        marketId: "polymarket:test",
        maxAgeMs: 10 * 60_000,
        now: new Date("2026-07-17T00:10:00.000Z"),
        selectedSide: "YES",
        tops: {
          YES: {
            ask: 0.51,
            asOf: "2026-07-17T00:09:59.000Z",
            bid: 0.49,
            tokenId: "yes-token",
          },
          NO: null,
        },
        venue: "polymarket",
      });
      assert.equal(currentPriceResult.ok, true);
      if (!currentPriceResult.ok) return;
      const snapshot = {
        evidenceHolders: [],
        sides: {
          YES: { sharpHolders: 1, usd: 10_000, wallets: 1 },
          NO: { sharpHolders: 0, usd: 0, wallets: 0 },
        },
        yesProbability: 0.5,
      };
      const result = buildHolderResearchUpdateV1({
        baselineAsOf: "2026-07-16T23:00:00.000Z",
        baselineNoteId: "00000000-0000-4000-8000-000000000001",
        candidateMeaningfulReasons: ["fresh_flow"],
        current: snapshot,
        currentPrice: currentPriceResult.value,
        materiality: {
          minMeaningfulHolderPctDelta: 0.1,
          minMeaningfulHolderUsdDelta: 1_000,
          minMeaningfulOddsDelta: 0.02,
          minMeaningfulSidePctDelta: 0.1,
          minMeaningfulSideUsdDelta: 1_000,
          strongPriceMoveCents: 5,
        },
        previous: snapshot,
        selectedSide: "YES",
        thesisKey: "holder_research:v2:polymarket:test:YES",
      });
      assert.deepEqual(result, {
        ok: false,
        reason: "unsupported_update_reason",
      });
    },
  },
  {
    name: "typed signal evidence keeps representative, cluster, and external scopes separate",
    run: () => {
      const p = policy();
      const candidate = sharpMinorityCandidate(p);
      if (!candidate.side) throw new Error("fixture side missing");
      const now = new Date("2026-01-01T12:00:00.000Z");
      const features = buildHolderResearchDecisionFeaturesV2(candidate, p, now);
      const actor = buildHolderResearchActorSummary({
        candidate,
        evidenceIds: candidate.evidence.map((evidence) => evidence.id),
        policy: p,
      });
      const rows = buildHolderResearchSignalEvidence({
        actor: { ...actor, mode: "sharp_cluster" },
        candidate,
        externalResearch: {
          status: "ok",
          verdict: "supports_holder_side",
          timing: "after_holder",
          summary: "Comparable market odds support the selected side.",
          citations: [],
          comparableOdds: {
            side: candidate.side,
            probabilityMin: 0.56,
            probabilityMax: 0.6,
            asOf: now.toISOString(),
            sources: [{ title: "Example book", url: "https://example.com" }],
          },
        },
        externalSearchWindowHours: 24,
        features,
        now,
      });

      const edge = rows.find((row) => row.kind === "pricing_edge");
      const capital = rows.find((row) => row.kind === "capital");
      const odds = rows.find((row) => row.kind === "outside_odds");
      assert.equal(edge?.scope, "representative_wallet");
      assert.equal(edge?.context?.zScore, 2.1);
      assert.equal(edge?.context?.stakeUsd, 6_000);
      assert.equal(capital?.scope, "wallet_cluster");
      assert.equal(capital?.measurement.kind, "scalar");
      assert.equal(odds?.scope, "external_market");
      assert.equal(
        rows.some((row) => row.id.includes("00000000")),
        false,
      );
      assert.equal(
        rows.some((row) => row.source.label.includes("0x")),
        false,
      );
    },
  },
  {
    name: "V2 decision features keep side facts symmetric and nullable",
    run: () => {
      const p = policy();
      const candidate = sharpMinorityCandidate(p);
      const features = buildHolderResearchDecisionFeaturesV2(
        candidate,
        p,
        new Date("2026-01-01T12:00:00.000Z"),
      );
      assert.equal(features.version, 2);
      assert.equal(features.identity.side, "NO");
      assert.equal(
        features.selectedSide?.trackedUsd,
        candidate.market.sides.NO.usd,
      );
      assert.equal(
        features.oppositeSide?.trackedUsd,
        candidate.market.sides.YES.usd,
      );
      assert.equal(features.timing.firstActivityAt, null);
      assert.equal(features.timing.firstActivityAgeHours, null);

      const withoutMetrics = {
        ...candidate,
        market: {
          ...candidate.market,
          sides: {
            ...candidate.market.sides,
            NO: {
              ...candidate.market.sides.NO,
              bestEdge: null,
              bestZScore: null,
              bestSampleCount: null,
              bestResolvedStakeUsd: null,
              bestTrades30d: null,
            },
          },
          holders: candidate.market.holders.map((entry) => ({
            ...entry,
            resolvedWinRateEdge30d: null,
            resolvedEdgeZScore30d: null,
            resolvedEdgeSampleCount30d: null,
            resolvedStakeUsd30d: null,
            trades30d: null,
          })),
        },
      };
      const nullable = buildHolderResearchDecisionFeaturesV2(withoutMetrics, p);
      assert.equal(nullable.selectedSide?.bestEdge30d, null);
      assert.equal(nullable.selectedSide?.bestZ30d, null);
      assert.equal(nullable.selectedSide?.resolvedSamples30d, null);
      assert.equal(nullable.selectedSide?.exposureWeightedEdge30d, null);
    },
  },
  {
    name: "V2 observation pool is pre-quota, bounded, deduplicated, and keeps required candidates",
    run: () => {
      const p = policy();
      const base = sharpMinorityCandidate(p);
      const candidates = Array.from({ length: 5 }, (_, index) => ({
        ...base,
        key: `candidate-${index + 1}`,
        thesisKey: `holder_research:v2:market-${index + 1}:NO`,
        score: 0.95 - index * 0.1,
        cooldownUntil:
          index === 4 ? "2027-01-01T00:00:00.000Z" : base.cooldownUntil,
        market: {
          ...base.market,
          marketId: `market-${index + 1}`,
          eventId: `event-${index + 1}`,
        },
      }));
      const highestRanked = candidates[0];
      const required = candidates[4];
      assert.ok(highestRanked);
      assert.ok(required);
      const duplicateThesis = {
        ...highestRanked,
        key: "candidate-duplicate",
        score: 0.2,
      };

      const pool = buildHolderResearchObservationPool({
        candidates: [...candidates, duplicateThesis],
        requiredCandidates: [required],
        policy: p,
        limit: 3,
      });

      assert.equal(pool.length, 3);
      const opposite = {
        ...highestRanked,
        key: "other-side",
        thesisKey: "other-side",
        side: "YES" as const,
        score: 0.01,
      };
      const rotated = (hour: number) =>
        buildHolderResearchObservationPool({
          candidates: [...candidates, opposite],
          requiredCandidates: [highestRanked],
          policy: p,
          limit: 2,
          bookRotationAt: new Date(hour * 3600000),
        }).map((r) => r.candidate.market.marketId);
      assert.deepEqual(rotated(0), ["market-1", "market-2"]);
      assert.deepEqual(rotated(1), ["market-1", "market-3"]);
      const replay = holderReplayPool(
        [...candidates, opposite],
        [...pool.map((e) => e.candidate), opposite, opposite],
        p,
      );
      assert.equal(replay.length, 4);
      assert.equal(replay.at(-1)?.candidate.key, opposite.key);
      assert.deepEqual(
        pool.map((entry) => entry.candidateRank),
        [1, 2, 5],
      );
      assert.ok(
        pool.some((entry) => entry.candidate.thesisKey === required.thesisKey),
      );
      assert.equal(
        new Set(pool.map((entry) => entry.candidate.thesisKey)).size,
        pool.length,
      );
    },
  },
  {
    name: "Jev horizon review requires an actual live row, not cached holder exposure",
    run: async () => {
      const p = policy();
      const candidate = sharpMinorityCandidate(p);
      const snapshotAt = new Date();
      const queryFor = (present: boolean, shares: string | null = "100") =>
        ({
          query: async (sql: string) => ({
            rows:
              present && sql.includes("from wallet_position_snapshots ws")
                ? candidate.market.holders.map((entry) => ({
                    wallet_id: entry.walletId,
                    venue: candidate.market.venue,
                    market_id: candidate.market.marketId,
                    outcome_side: entry.side,
                    shares,
                    size_usd: "10000",
                    price: "0.5",
                    snapshot_at: snapshotAt,
                    metadata: null,
                    best_bid: "0.49",
                    best_ask: "0.51",
                    last_price: "0.5",
                    resolved_outcome: null,
                    resolved_outcome_pct: null,
                  }))
                : [],
          }),
        }) as unknown as import("pg").PoolClient;

      const [missing] = await enrichHolderResearchLivePositions(
        queryFor(false),
        [candidate],
        p,
      );
      assert.ok(missing);
      assert.equal(missing.liveQuantitiesComplete, false);
      assert.ok(missing.market.holders.some((entry) => entry.positionUsd > 0));
      assert.ok(
        missing.market.holders.every(
          (entry) => entry.livePositionConfirmedAt == null,
        ),
      );

      const [confirmed] = await enrichHolderResearchLivePositions(
        queryFor(true),
        [candidate],
        p,
      );
      assert.ok(confirmed);
      assert.ok(
        confirmed.market.holders.every(
          (entry) => entry.livePositionConfirmedAt === snapshotAt.toISOString(),
        ),
      );
      const originalAt = new Date(snapshotAt.getTime() - 3600000).toISOString();
      const withOldQuantity = {
        ...candidate,
        market: {
          ...candidate.market,
          holders: candidate.market.holders.map((holder) => ({
            ...holder,
            positionShares: 40000,
            positionSnapshotAt: originalAt,
            discoveryActivity: {
              lastSeen: null,
              action: "BUY" as const,
              usd: 20000,
              at: originalAt,
            },
          })),
        },
      };
      const [usdOnly] = await enrichHolderResearchLivePositions(
        queryFor(true, null),
        [withOldQuantity],
        p,
      );
      assert.ok(usdOnly);
      assert.equal(usdOnly.liveQuantitiesComplete, false);
      const [reduced] = await enrichHolderResearchLivePositions(
        queryFor(true, "20000"),
        [withOldQuantity],
        p,
      );
      assert.equal(reduced.discovery?.freshSupport, false);
      assert.equal(reduced.discovery?.reduced, 1);
      assert.equal(reduced.discovery?.increased, 0);
      assert.ok(
        holderResearchPublicPositions(usdOnly, p).every(
          (position) => position.observedAt === originalAt,
        ),
      );
      const [zero] = await enrichHolderResearchLivePositions(
        queryFor(true, "0"),
        [withOldQuantity],
        p,
      );
      assert.ok(zero);
      assert.equal(zero.market.holders.length, 0);
      assert.ok(
        holderResearchPublicPositions(zero, p).every(
          (position) =>
            position.positionShares === 0 &&
            position.observedAt === snapshotAt.toISOString(),
        ),
      );
      let checkedCount = 0;
      const countingDb = {
        query: async (_sql: string, params?: readonly unknown[]) => {
          const keys = JSON.parse(String(params?.[0] ?? "[]")) as unknown;
          checkedCount = Array.isArray(keys) ? keys.length : 0;
          return { rows: [] };
        },
      } as unknown as import("pg").PoolClient;
      const restricted = { ...p, maxLiveChecksPerRun: 1 };
      await enrichHolderResearchLivePositions(
        countingDb,
        [candidate],
        restricted,
      );
      assert.equal(checkedCount, 1);
      await assert.rejects(
        enrichHolderResearchLivePositions(
          {
            query: async () => {
              throw new Error("live_position_db_failed");
            },
          } as unknown as import("pg").PoolClient,
          [candidate],
          p,
        ),
        /live_position_db_failed/,
      );
    },
  },
  {
    name: "V2 first activity enrichment uses exact hourly wallet-market-side pairs",
    run: async () => {
      const p = policy();
      const candidate = sharpMinorityCandidate(p);
      let capturedSql = "";
      let capturedParams: readonly unknown[] | undefined;
      const firstActivityAt = "2026-01-01T12:00:00.000Z";
      const primaryHolder = candidate.market.holders[0];
      assert.ok(primaryHolder);
      const db = {
        query: async (sql: string, params?: readonly unknown[]) => {
          capturedSql = sql;
          capturedParams = params;
          return {
            rows: [
              {
                wallet_id: primaryHolder.walletId,
                market_id: candidate.market.marketId,
                outcome_side: candidate.side,
                first_activity_at: firstActivityAt,
                latest_activity_at: "2026-01-02T11:00:00.000Z",
              },
            ],
          };
        },
      } as unknown as import("pg").PoolClient;
      const observedAt = new Date("2026-01-02T12:00:00.000Z");

      const [enriched] = await enrichHolderResearchFirstObservedActivity(
        db,
        [candidate],
        p,
        observedAt,
      );

      assert.ok(enriched);
      assert.equal(enriched?.market.firstObservedActivityAt, firstActivityAt);
      assert.equal(
        enriched?.market.latestSharpSideActivityAt,
        "2026-01-02T11:00:00.000Z",
      );
      assert.equal(
        enriched?.market.holders.find(
          (entry) => entry.walletId === primaryHolder.walletId,
        )?.latestSupportingActivityAt,
        "2026-01-02T11:00:00.000Z",
      );
      const features = buildHolderResearchDecisionFeaturesV2(
        enriched,
        p,
        observedAt,
      );
      assert.equal(features.timing.firstActivityAt, firstActivityAt);
      assert.equal(features.timing.firstActivityAgeHours, 24);
      assert.match(
        capturedSql,
        /unnest\(\$1::uuid\[\], \$2::text\[\], \$3::text\[\]\)/i,
      );
      assert.match(capturedSql, /activity\.wallet_id = requested\.wallet_id/i);
      assert.match(capturedSql, /activity\.market_id = requested\.market_id/i);
      assert.match(
        capturedSql,
        /activity\.outcome_side = requested\.outcome_side/i,
      );
      assert.match(capturedSql, /interval '30 days'/i);
      assert.match(
        capturedSql,
        /last_change_action in \('OPENED', 'INCREASED'\)/i,
      );
      assert.match(capturedSql, /last_change_action is null/i);
      assert.deepEqual(capturedParams, [
        [primaryHolder.walletId],
        [candidate.market.marketId],
        [candidate.side],
        observedAt.toISOString(),
      ]);
    },
  },
  {
    name: "V2 exposure-weighted edge uses only positive sharp holders",
    run: () => {
      const p = policy();
      const candidate = sharpMinorityCandidate(p, {
        sides: {
          YES: side("YES", { usd: 120_000, wallets: 5 }),
          NO: side("NO", {
            usd: 40_000,
            wallets: 3,
            sharpHolders: 2,
            sharpUsd: 40_000,
            bestEdge: 0.2,
            bestZScore: 2.2,
            bestSampleCount: 30,
            bestResolvedStakeUsd: 12_000,
            bestTrades30d: 30,
          }),
        },
        holders: [
          holder("NO", {
            walletId: "00000000-0000-4000-8000-000000000021",
            positionUsd: 10_000,
            resolvedWinRateEdge30d: 0.2,
          }),
          holder("NO", {
            walletId: "00000000-0000-4000-8000-000000000022",
            positionUsd: 30_000,
            resolvedWinRateEdge30d: 0.1,
          }),
          holder("NO", {
            walletId: "00000000-0000-4000-8000-000000000023",
            positionUsd: 100_000,
            resolvedWinRateEdge30d: 0.9,
            mmSuspected: true,
          }),
        ],
      });
      const features = buildHolderResearchDecisionFeaturesV2(candidate, p);
      assert.equal(features.selectedSide?.exposureWeightedEdge30d, 0.125);
      const telemetry = buildHolderResearchObservationRankingTelemetryV2(
        candidate,
        p,
      );
      assert.equal(telemetry.selectedStakeWeightedEdge30d, 0.15);
      assert.equal(telemetry.exposureWeightedEdgeDifference30d, null);
    },
  },
  {
    name: "V2 model payloads redact wallet identifiers and raw win rate",
    run: () => {
      const p = policy();
      const candidate = sharpMinorityCandidate(p, {
        holders: [
          holder("NO", {
            walletId: "00000000-0000-4000-8000-000000000099",
            address: "0x1234567890123456789012345678901234567890",
            label: "0x1234567890123456789012345678901234567890",
            relatedOpenPositions: [
              {
                marketId: "polymarket:related-1",
                marketTitle: "Related one",
                eventTitle: null,
                side: "YES",
                positionUsd: 1_000,
                yesProbability: 0.4,
                snapshotAt: null,
              },
              {
                marketId: "polymarket:related-2",
                marketTitle: "Related two",
                eventTitle: null,
                side: "NO",
                positionUsd: 2_000,
                yesProbability: 0.6,
                snapshotAt: null,
              },
              {
                marketId: "polymarket:related-3",
                marketTitle: "Related three",
                eventTitle: null,
                side: "YES",
                positionUsd: 3_000,
                yesProbability: 0.5,
                snapshotAt: null,
              },
            ],
          }),
        ],
      });
      const external = parseHolderResearchExternalResearchV2({
        status: "no_evidence",
        verdict: "unknown",
        timing: "unknown",
        summary: "No outside evidence was required.",
        citations: [],
      });
      const triagePayload = buildHolderResearchTriageCandidatePromptJsonV2(
        candidate,
        p,
      );
      const finalPayload = buildHolderResearchCandidatePromptJsonV2(
        candidate,
        p,
        external,
      );
      const serialized = JSON.stringify({ triagePayload, finalPayload });
      assert.doesNotMatch(serialized, /00000000-0000-4000-8000-000000000099/);
      assert.doesNotMatch(
        serialized,
        /0x1234567890123456789012345678901234567890/i,
      );
      assert.doesNotMatch(
        serialized,
        /walletId|walletUsdLikeBalance|ownerUsdLikeBalance|winRate30d/,
      );
      assert.match(serialized, /evidence_1/);
      const finalHolders = finalPayload.holders as Array<{
        relatedPositions: unknown[];
      }>;
      assert.ok(finalHolders.length <= 4);
      assert.ok(
        finalHolders.every((entry) => entry.relatedPositions.length <= 2),
      );
    },
  },
  {
    name: "V1 and V2 prompts share outcome reasoning without V2 model priority",
    run: () => {
      const p = policy();
      const candidate = sharpMinorityCandidate(p);
      const v1Triage =
        buildHolderResearchTriageSystemPrompt() +
        buildHolderResearchTriageUserPrompt({
          candidates: [
            buildHolderResearchTriageCandidatePromptJson(candidate, p),
          ],
          maxInvestigate: 1,
          calibrationMemo: ["Legacy narrative calibration memo."],
        });
      const v2Triage =
        buildHolderResearchTriageSystemPromptV2() +
        buildHolderResearchTriageUserPromptV2({
          candidates: [
            buildHolderResearchTriageCandidatePromptJsonV2(candidate, p),
          ],
          maxInvestigate: 1,
        });
      assert.doesNotMatch(v2Triage, /numeric priority|priority.*0\.\.1/i);
      for (const prompt of [v1Triage, v2Triage]) {
        assert.match(prompt, /not.*publication|publication-ready/i);
        assert.match(
          prompt,
          /Missing same-type history.*unknown, not negative/i,
        );
      }

      const external = parseHolderResearchExternalResearchV2({
        status: "no_evidence",
        verdict: "unknown",
        timing: "unknown",
        summary: "No evidence.",
        citations: [],
      });
      const v1Final =
        buildHolderResearchSystemPrompt() +
        buildHolderResearchUserPrompt({
          candidateJson: buildHolderResearchCandidatePromptJson(candidate, p),
          allowedEvidenceIds: candidate.evidence.map((entry) => entry.id),
        });
      const v2Final =
        buildHolderResearchSystemPromptV2() +
        buildHolderResearchUserPromptV2({
          candidateJson: buildHolderResearchCandidatePromptJsonV2(
            candidate,
            p,
            external,
          ),
          allowedEvidenceIds: listHolderResearchPromptEvidenceIdsV2(
            candidate,
            p,
          ),
        });
      for (const prompt of [v1Final, v2Final]) {
        assert.match(
          prompt,
          /meaningfulDeltaReasons.*not before\/after evidence/i,
        );
        assert.match(
          prompt,
          /Mixed inputs can support an adequate final thesis/i,
        );
        assert.match(prompt, /not.*trader's stated belief/i);
        assert.match(
          prompt,
          /Never turn no_evidence or error search status into a public sentence/i,
        );
        assert.doesNotMatch(
          prompt,
          /supports_opposite_side cannot be publish/i,
        );
      }
    },
  },
  {
    name: "V2 triage and research schemas fail closed without numeric priority",
    run: () => {
      const parsed = parseHolderResearchTriageModelContentV2(
        JSON.stringify({
          version: "holder_research_triage_v2",
          decisions: [
            {
              key: "candidate-a",
              action: "investigate",
              reason_codes: ["strong_actor", "research_needed"],
              research_need: "news_timing",
              reason: "Strong actor with an unanswered timing question.",
            },
          ],
        }),
        ["candidate-a"],
      );
      assert.equal(parsed.decisions[0]?.research_need, "news_timing");
      assert.equal("priority" in (parsed.decisions[0] ?? {}), false);
      assert.throws(() =>
        parseHolderResearchTriageOutputV2(
          {
            version: "holder_research_triage_v2",
            decisions: [
              {
                key: "unknown",
                action: "investigate",
                reason_codes: [],
                research_need: "none",
                reason: "This key was not supplied by the caller.",
              },
            ],
          },
          ["candidate-a"],
        ),
      );
      const malformed = parseHolderResearchExternalResearchV2({ nope: true });
      assert.equal(malformed.status, "error");
      assert.equal(malformed.verdict, "unknown");
      assert.match(
        buildHolderResearchExternalSearchSystemPromptV2(),
        /JSON object/,
      );
      assert.match(
        buildHolderResearchExternalSearchSystemPromptV2(),
        /status=ok\|no_evidence.*verdict=supports_holder_side.*timing=before_holder/s,
      );
      assert.match(
        buildHolderResearchExternalSearchSystemPromptV2(),
        /exact exchange, trading pair, candle\/price field, market-creation boundary and deadline/,
      );
    },
  },
  {
    name: "uncited external claims fail closed while cited evidence is preserved",
    run: () => {
      const uncited = normalizeHolderResearchExternalResearchV2(
        parseHolderResearchExternalResearchV2({
          status: "ok",
          verdict: "supports_holder_side",
          timing: "before_holder",
          summary: "Outside odds and news support the holder side.",
          citations: [],
          comparableOdds: {
            side: "YES",
            probabilityMin: 0.6,
            probabilityMax: 0.65,
            asOf: "2026-01-02T00:00:00.000Z",
            sources: [
              {
                title: "Uncited model source",
                url: "https://example.com/odds",
              },
            ],
          },
        }),
      );
      assert.deepEqual(uncited, {
        status: "no_evidence",
        verdict: "unknown",
        timing: "unknown",
        summary: "No cited external evidence was available.",
        citations: [],
        comparableOdds: null,
      });

      const cited = parseHolderResearchExternalResearchV2({
        status: "ok",
        verdict: "supports_holder_side",
        timing: "after_holder",
        summary: "A dated report supports the holder side.",
        citations: [
          {
            title: "Dated report",
            url: "https://example.com/report",
            publishedAt: "2026-01-02T00:00:00.000Z",
          },
        ],
        comparableOdds: null,
      });
      assert.deepEqual(normalizeHolderResearchExternalResearchV2(cited), cited);
    },
  },
  {
    name: "external research keeps validated citations when optional fields are malformed",
    run: () => {
      const parsed = parseHolderResearchExternalResearchV2({
        status: "ok",
        verdict: "supports_holder_side",
        timing: "unknown",
        summary: "A dated report provides relevant context.",
        citations: [
          {
            title: "Relevant report",
            url: "https://example.com/report",
            publishedAt: "2026-09-24", // Provider omitted the time.
            extra: "ignored",
          },
          { title: "Bad source", url: "not-a-url", publishedAt: null },
        ],
        freshFact: {
          fact: "A concrete event was reported during the review window.",
          sourceUrl: "https://example.com/report",
          eventAt: "2026-09-24", // Not enough to prove the 72h exception.
          matchesExactContract: true,
          supportsSelectedSide: true,
          trackerUpdateOnly: false,
        },
        comparableOdds: { side: "NO", probabilityMin: "0.4" },
        extra: "ignored",
      });
      assert.equal(parsed.status, "ok");
      assert.deepEqual(parsed.citations, [
        {
          title: "Relevant report",
          url: "https://example.com/report",
          publishedAt: null,
        },
      ]);
      assert.equal(parsed.freshFact, null);
      assert.equal(parsed.comparableOdds, null);
      const urlOnly = parseHolderResearchExternalResearchV2({
        status: "ok",
        verdict: "unknown",
        timing: "unknown",
        summary: "A source was found without reliable timing.",
        citations: ["https://example.com/source"],
      });
      assert.equal(urlOnly.citations[0]?.url, "https://example.com/source");
      const missingLabels = parseHolderResearchExternalResearchV2({
        summary:
          "The cited report supplies context, but its direction is unclear.",
        citations: ["https://example.com/source"],
        freshFact: {
          fact: "A concrete event was reported in the current review window.",
          sourceUrl: "https://example.com/source",
          eventAt: "2026-09-24T08:00:00.000Z",
          matchesExactContract: true,
          supportsSelectedSide: true,
          trackerUpdateOnly: false,
        },
      });
      assert.equal(missingLabels.status, "ok");
      assert.equal(missingLabels.verdict, "unknown");
      assert.equal(missingLabels.timing, "unknown");
      assert.equal(missingLabels.freshFact, null);
      assert.equal(
        parseHolderResearchExternalResearchV2({ status: "ok" }).status,
        "error",
      );
    },
  },
  {
    name: "V2 triage filters deterministic order instead of model ranking",
    run: () => {
      const p = policy();
      const first = sharpMinorityCandidate(p);
      const second = {
        ...first,
        key: `${first.key}:second`,
        thesisKey: `${first.thesisKey}:second`,
      };
      const third = {
        ...first,
        key: `${first.key}:third`,
        thesisKey: `${first.thesisKey}:third`,
      };
      const eligible = [
        {
          candidate: first,
          decision: {
            key: first.key,
            action: "investigate" as const,
            reason_codes: ["strong_actor" as const],
            research_need: "none" as const,
            reason: "First deterministic candidate remains first.",
            legacyPriority: 0.1,
          },
        },
        {
          candidate: second,
          decision: {
            key: second.key,
            action: "investigate" as const,
            reason_codes: ["strong_actor" as const],
            research_need: "none" as const,
            reason: "Second candidate has no V2 model priority.",
            legacyPriority: 0.9,
          },
        },
        {
          candidate: third,
          decision: {
            key: third.key,
            action: "investigate" as const,
            reason_codes: ["strong_actor" as const],
            research_need: "none" as const,
            reason: "Third candidate remains subject to the final-call cap.",
            legacyPriority: 0.8,
          },
        },
      ];
      assert.deepEqual(
        selectHolderResearchTriageInvestigations(eligible, {
          limit: 2,
          useV2: true,
        }).map((entry) => entry.candidate.key),
        [first.key, second.key],
      );
      assert.deepEqual(
        selectHolderResearchTriageInvestigations(eligible, {
          limit: 2,
          useV2: false,
        }).map((entry) => entry.candidate.key),
        [second.key, third.key],
      );
      const originalDecision = eligible[0]?.decision;
      if (!originalDecision) throw new Error("missing triage fixture");
      const legacyWatch = {
        candidate: first,
        decision: {
          ...originalDecision,
          action: "watch" as const,
          legacyPriority: 1,
        },
      };
      assert.deepEqual(
        selectHolderResearchTriageInvestigations(
          [legacyWatch, ...eligible.slice(1)],
          { limit: 3, useV2: false },
        ).map((entry) => entry.candidate.key),
        [second.key, third.key, first.key],
      );
    },
  },
  {
    name: "V2 external research input is bounded to market question and timing",
    run: () => {
      const p = policy();
      const candidate = sharpMinorityCandidate(p);
      const input = buildHolderResearchExternalSearchInputV2(
        candidate,
        p,
        "news_timing",
        new Date("2026-01-02T00:00:00.000Z"),
      );
      assert.deepEqual(Object.keys(input).sort(), [
        "contract",
        "currentDate",
        "freshEvidenceWindowHours",
        "instruction",
        "market",
        "researchNeed",
        "timing",
      ]);
      assert.equal(input.currentDate, "2026-01-02T00:00:00.000Z");
      const serialized = JSON.stringify(input);
      assert.doesNotMatch(
        serialized,
        /score|edge|pnl|exposure|wallet|balance/i,
      );
      assert.doesNotMatch(serialized, /positionSnapshotAt/);
    },
  },
  {
    name: "V2 final adapter preserves backend side and maps prompt evidence",
    run: () => {
      const p = policy({ publishMinScore: 0 });
      const candidate = sharpMinorityCandidate(p);
      const evidenceId = listHolderResearchPromptEvidenceIdsV2(candidate, p)[0];
      assert.ok(evidenceId);
      const output = parseHolderResearchFinalOutputV2({
        version: "holder_research_v2",
        verdict: "publish",
        evidence_assessment: "adequate",
        reason_codes: ["holder_evidence"],
        rationale: "The selected-side holder evidence is timely and adequate.",
        evidence_ids: [evidenceId],
        copy: {
          headline: "Strong holder positioning deserves a closer look",
          why_now:
            "The position remains active while the market is still actionable.",
          caveats: ["Outside evidence is limited."],
        },
      });
      const adapted = adaptHolderResearchFinalOutputV2({
        candidate,
        output,
        externalResearch: {
          status: "no_evidence",
          verdict: "unknown",
          timing: "unknown",
          summary: "No evidence.",
          citations: [],
        },
        policy: p,
      });
      assert.equal(adapted.direction, candidate.direction);
      assert.equal(adapted.summary, output.copy?.why_now);
      assert.equal(adapted.bucket, candidate.bucket);
      assert.equal(adapted.status, "CONTEXT");
      assert.ok(
        candidate.evidence.some((entry) =>
          adapted.evidence_ids.includes(entry.id),
        ),
      );

      const freshCandidate = {
        ...candidate,
        market: {
          ...candidate.market,
          livePriceCheck: {
            blockersBySide: { YES: [], NO: [] },
            checkedAt: "2026-01-02T00:00:00.000Z",
            fresh: true,
            sideBuyPrices: { YES: 0.55, NO: 0.45 },
            tokenIds: ["yes-token", "no-token"],
            yesProbability: 0.55,
          },
        },
      };
      const publishable = adaptHolderResearchFinalOutputV2({
        candidate: freshCandidate,
        output,
        externalResearch: {
          status: "no_evidence",
          verdict: "unknown",
          timing: "unknown",
          summary: "No evidence.",
          citations: [],
        },
        policy: p,
      });
      assert.equal(publishable.status, "PUBLISH");

      const publiclyExplained = adaptHolderResearchFinalOutputV2({
        candidate: freshCandidate,
        output,
        externalResearch: {
          status: "ok",
          verdict: "already_public",
          timing: "before_holder",
          summary: "Public reporting already explains the price move.",
          citations: [
            {
              title: "Prior report",
              url: "https://example.com/prior-report",
              publishedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
        policy: p,
      });
      assert.equal(publiclyExplained.status, "PUBLISH");
      assert.equal(
        publiclyExplained.public_context_risk,
        "fully_explains_move",
      );

      const uncitedClaimOutput = parseHolderResearchFinalOutputV2({
        ...output,
        copy: {
          headline: "Outside news supports the tracked holder position",
          why_now: "Bookmaker odds now support the selected holder side.",
          caveats: [],
        },
      });
      const holderOnly = adaptHolderResearchFinalOutputV2({
        candidate: freshCandidate,
        output: uncitedClaimOutput,
        externalResearch: {
          status: "ok",
          verdict: "supports_holder_side",
          timing: "after_holder",
          summary: "Outside odds support the selected side.",
          citations: [],
        },
        policy: p,
      });
      assert.equal(holderOnly.status, "PUBLISH");
      assert.doesNotMatch(
        [holderOnly.headline, holderOnly.summary, holderOnly.rationale].join(
          " ",
        ),
        /news|bookmaker|odds/i,
      );

      const contradicted = adaptHolderResearchFinalOutputV2({
        candidate,
        output,
        externalResearch: {
          status: "ok",
          verdict: "supports_opposite_side",
          timing: "after_holder",
          summary: "Outside evidence supports the opposite side.",
          citations: [],
        },
        policy: p,
      });
      assert.notEqual(contradicted.status, "PUBLISH");
    },
  },
  {
    name: "V2 evidence aliases validate before mapping to internal evidence IDs",
    run: () => {
      assert.doesNotThrow(() =>
        assertHolderResearchEvidenceIdsAllowed(
          ["evidence_1"],
          ["evidence_1", "evidence_2"],
        ),
      );
      assert.throws(
        () =>
          assertHolderResearchEvidenceIdsAllowed(
            ["holder:internal-wallet:YES"],
            ["evidence_1"],
          ),
        /unknown evidence ids/,
      );
    },
  },
  {
    name: "V2 model QA corpus keeps 40 deterministic blockers out of 50 publications",
    run: () => {
      const p = policy({
        maxPublishHorizonHours: 24 * 30,
        minPublishEntryPrice: 0.1,
        publishMinScore: 0,
        sportsOutrightPublishMode: "context_only",
      });
      const livePriceCheck = (input: {
        fresh?: boolean;
        no?: number;
        yes?: number;
      }) => ({
        blockersBySide: { YES: [], NO: [] },
        checkedAt: "2026-01-02T00:00:00.000Z",
        fresh: input.fresh ?? true,
        sideBuyPrices: {
          YES: input.yes ?? 0.55,
          NO: input.no ?? 0.45,
        },
        tokenIds: ["yes-token", "no-token"],
        yesProbability: input.yes ?? 0.55,
      });
      let published = 0;
      let context = 0;
      for (let index = 0; index < 50; index += 1) {
        const scenario = index % 5;
        const marketOverrides: Partial<HolderResearchMarketInput> =
          scenario === 0
            ? { livePriceCheck: livePriceCheck({}) }
            : scenario === 1
              ? { livePriceCheck: null }
              : scenario === 2
                ? { livePriceCheck: livePriceCheck({ fresh: false }) }
                : scenario === 3
                  ? {
                      closeTime: new Date(
                        Date.now() + 40 * 24 * 3_600_000,
                      ).toISOString(),
                      livePriceCheck: livePriceCheck({}),
                    }
                  : {
                      category: "Sports",
                      eventTitle: "World Cup Winner",
                      marketTitle: `Country ${index}`,
                      closeTime: new Date(
                        Date.now() + 20 * 24 * 3_600_000,
                      ).toISOString(),
                      livePriceCheck: livePriceCheck({}),
                    };
        const candidate = sharpMinorityCandidate(p, marketOverrides);
        const evidenceId = listHolderResearchPromptEvidenceIdsV2(
          candidate,
          p,
        )[0];
        assert.ok(evidenceId);
        const adapted = adaptHolderResearchFinalOutputV2({
          candidate,
          output: parseHolderResearchFinalOutputV2({
            version: "holder_research_v2",
            verdict: "publish",
            evidence_assessment: "adequate",
            reason_codes: ["holder_evidence"],
            rationale: "The selected-side evidence supports publication.",
            evidence_ids: [evidenceId],
            copy: {
              headline: "Holder positioning merits attention now",
              why_now:
                "The position remains active while the market is actionable.",
              caveats: [],
            },
          }),
          externalResearch: {
            status: "no_evidence",
            verdict: "unknown",
            timing: "unknown",
            summary: "No external evidence.",
            citations: [],
          },
          policy: p,
        });
        if (adapted.status === "PUBLISH") published += 1;
        if (adapted.status === "CONTEXT") context += 1;
      }
      assert.equal(published, 10);
      assert.equal(context, 40);
    },
  },
  {
    name: "V2 observation payload is redacted and supply health is deterministic",
    run: async () => {
      const p = policy();
      const candidate = sharpMinorityCandidate(p);
      let payload: unknown = null;
      const db = {
        query: async (_sql: string, params?: unknown[]) => {
          payload = JSON.parse(String(params?.[0] ?? "[]")) as unknown;
          return { rows: [], rowCount: 1 };
        },
      } as unknown as import("pg").PoolClient;
      const written = await persistHolderResearchCandidateObservations(db, {
        runId: "holder_research:test",
        observedAt: new Date("2026-01-02T00:00:00.000Z"),
        observations: [{ candidate, candidateRank: 7 }],
        policy: p,
      });
      assert.equal(written.written, 1);
      const [observation] = payload as Array<{
        candidate_rank: number;
        shadow_rank: number;
      }>;
      assert.ok(observation);
      assert.equal(observation.candidate_rank, 7);
      assert.equal(observation.shadow_rank, 1);
      const serialized = JSON.stringify(payload);
      assert.doesNotMatch(serialized, /walletId|0xyes|0xno|winRate30d/);
      assert.match(serialized, /shadow_rank/);

      const healthy = summarizeHolderResearchSupply([
        { day: "2026-01-01", candidates: 3 },
        { day: "2026-01-02", candidates: 4 },
        { day: "2026-01-03", candidates: 5 },
        { day: "2026-01-04", candidates: 3 },
        { day: "2026-01-05", candidates: 4 },
        { day: "2026-01-06", candidates: 0 },
        { day: "2026-01-07", candidates: 0 },
      ]);
      assert.equal(healthy.medianCandidatesPerDay, 3);
      assert.equal(healthy.consecutiveZeroDays, 2);
      assert.equal(healthy.coverageDays, 7);
      assert.equal(healthy.status, "healthy");
      assert.equal(healthy.healthy, true);
      const unhealthy = summarizeHolderResearchSupply([
        { day: "2026-01-01", candidates: 4 },
        { day: "2026-01-02", candidates: 3 },
        { day: "2026-01-03", candidates: 3 },
        { day: "2026-01-04", candidates: 3 },
        { day: "2026-01-05", candidates: 0 },
        { day: "2026-01-06", candidates: 0 },
        { day: "2026-01-07", candidates: 0 },
      ]);
      assert.equal(unhealthy.consecutiveZeroDays, 3);
      assert.equal(unhealthy.coverageDays, 7);
      assert.equal(unhealthy.status, "degraded");
      assert.equal(unhealthy.healthy, false);

      const warmingUp = summarizeHolderResearchSupply([
        { day: "2026-01-01", candidates: 5 },
        { day: "2026-01-02", candidates: 4 },
        { day: "2026-01-03", candidates: 3 },
      ]);
      assert.equal(warmingUp.coverageDays, 3);
      assert.equal(warmingUp.status, "warming_up");
      assert.equal(warmingUp.healthy, false);
    },
  },
  {
    name: "V2 supply and calibration require a fresh checked price",
    run: async () => {
      const queries: string[] = [];
      const db = {
        query: async (sql: string) => {
          queries.push(sql);
          return { rows: [] };
        },
      } as unknown as import("pg").PoolClient;

      await loadHolderResearchSupplyHealth(
        db,
        new Date("2026-01-07T00:00:00.000Z"),
      );
      await loadHolderResearchObservationCalibration(db);

      assert.equal(queries.length, 2);
      const supplyQuery = queries[0];
      const calibrationQuery = queries[1];
      assert.ok(supplyQuery);
      assert.ok(calibrationQuery);
      assert.match(
        supplyQuery,
        /decision_features #>> '\{market,priceCheckedAt\}'[^\n]+is not null/i,
      );
      assert.match(supplyQuery, /timezone\('UTC'/i);
      assert.match(supplyQuery, /utc_today - 1/i);
      assert.match(
        calibrationQuery,
        /decision_features #>> '\{market,priceCheckedAt\}'[\s\S]+is not null/i,
      );
    },
  },
  {
    name: "V2 observation calibration uses ROI and excess over frozen entry",
    run: () => {
      const samples = Array.from({ length: 30 }, (_, index) => ({
        thesisKey: `holder_research:v2:market-${index}:YES`,
        tradeKey: `holder_research:v2:market-${index}:YES:market-${index}:YES`,
        observedAt: "2026-01-01T00:00:00.000Z",
        marketId: `market-${index}`,
        side: "YES" as const,
        bucket: "sharp_side",
        marketSegment: "politics_geo",
        actorStrength: "cluster",
        entryPrice: 0.2,
        hoursToClose: 48,
        payout: index < 12 ? 1 : 0,
        roi: index < 12 ? 4 : -1,
        excessProbability: index < 12 ? 0.8 : -0.2,
      }));
      const report = buildHolderResearchObservationCalibrationReport(samples);
      assert.equal(report.overall.samples, 30);
      assert.equal(report.overall.actualWins, 12);
      assert.ok(Math.abs(report.overall.expectedWins - 6) < 1e-12);
      assert.equal(report.overall.meanRoi, 1);
      assert.equal(report.overall.totalPnlPerDollar, 30);
      assert.equal(report.overall.positivePattern, true);
      assert.equal(report.byPriceBand["0.20-0.40"]?.samples, 30);
      assert.equal(report.byHorizon["1-7d"]?.samples, 30);
      assert.equal(report.byActor.cluster?.samples, 30);
      const sample = samples[0];
      assert.ok(sample);
      const fractional = buildHolderResearchObservationCalibrationReport([
        { ...sample, payout: 0.25, roi: 0.25, excessProbability: 0.05 },
      ]);
      assert.equal(fractional.overall.fractionalSamples, 1);
      assert.equal(fractional.overall.actualWins, 0);
      assert.equal(fractional.overall.expectedWins, 0);
      assert.equal(fractional.overall.meanRoi, 0.25);
      assert.equal(report.byBucket.sharp_side?.samples, 30);
    },
  },
  {
    name: "holder research performance quote math handles YES and NO prices",
    run: () => {
      const yes = resolveHolderResearchSignalQuote(
        { best_bid: 0.3, best_ask: 0.34, last_price: 0.32 },
        "YES",
      );
      assert.equal(yes.buyPrice, 0.34);
      assert.equal(yes.buyPriceSource, "yes_ask");
      assert.equal(yes.markPrice, 0.3);
      assert.equal(yes.markPriceSource, "yes_bid");

      const no = resolveHolderResearchSignalQuote(
        { best_bid: 0.3, best_ask: 0.34, last_price: 0.32 },
        "NO",
      );
      assert.equal(no.buyPrice, 0.7);
      assert.equal(no.buyPriceSource, "no_from_yes_bid");
      assert.equal(no.markPrice, 0.6599999999999999);
      assert.equal(no.markPriceSource, "no_from_yes_ask");
    },
  },
  {
    name: "holder research performance outcome uses explicit resolution before terminal price",
    run: () => {
      assert.deepEqual(
        resolveHolderResearchFinalYesProbability({
          resolved_outcome: "NO",
          resolved_outcome_pct: null,
          best_bid: 0.999,
          best_ask: 1,
          last_price: 1,
        }),
        { finalYesProbability: 0, source: "resolved_outcome" },
      );
      assert.deepEqual(
        resolveHolderResearchFinalYesProbability({
          resolved_outcome: null,
          resolved_outcome_pct: 2500,
          best_bid: 0.999,
          best_ask: 1,
          last_price: 1,
        }),
        { finalYesProbability: 0.25, source: "resolved_outcome_pct" },
      );
      assert.deepEqual(
        resolveHolderResearchFinalYesProbability({
          resolved_outcome: null,
          resolved_outcome_pct: null,
          best_bid: 0.58,
          best_ask: 0.62,
          last_price: 0.6,
        }),
        { finalYesProbability: null, source: "missing" },
      );
    },
  },
  {
    name: "holder research performance audit applies minimum confidence filter",
    run: async () => {
      const queries: Array<{ params: unknown[]; sql: string }> = [];
      const db = {
        query: async (sql: string, params?: unknown[]) => {
          queries.push({ params: params ?? [], sql });
          return { rows: [] };
        },
      } as unknown as import("./db.js").DbQuery;

      const result = await auditHolderResearchSignalPerformance(db, {
        includeOpen: true,
        includeResolved: true,
        limit: 10,
        lookbackHours: 168,
        minConfidence: 0.7,
        persist: false,
      });

      assert.equal(result.considered, 0);
      assert.match(queries[0]?.sql ?? "", /n\.confidence >=/);
      assert.equal(queries[0]?.params.includes(0.7), true);
    },
  },
  {
    name: "holder research performance audit eligibility filters are opt-in",
    run: async () => {
      const queries: Array<{ params: unknown[]; sql: string }> = [];
      const db = {
        query: async (sql: string, params?: unknown[]) => {
          queries.push({ params: params ?? [], sql });
          return { rows: [] };
        },
      } as unknown as import("./db.js").DbQuery;

      await auditHolderResearchSignalPerformance(db, {
        includeOpen: true,
        includeResolved: true,
        limit: 10,
        lookbackHours: 168,
        persist: false,
      });
      assert.doesNotMatch(queries[0]?.sql ?? "", /n\.status = 'active'/);
      assert.deepEqual(await settledHolderNoteIds(db, 168, 0), []);
      assert.equal(queries.length, 1);
      await settledHolderNoteIds(db, 168, 500);
      assert.deepEqual(queries[1]?.params, [168, 20]);
      assert.match(queries[1]?.sql ?? "", /telegram_message_id is not null/);
      assert.doesNotMatch(
        queries[0]?.sql ?? "",
        /n\.direction in \('up', 'down'\)/,
      );

      queries.length = 0;
      await auditHolderResearchSignalPerformance(db, {
        activeOnly: true,
        directionalOnly: true,
        includeOpen: true,
        includeResolved: true,
        limit: 10,
        lookbackHours: 168,
        persist: false,
      });
      assert.match(queries[0]?.sql ?? "", /n\.status = 'active'/);
      assert.match(queries[0]?.sql ?? "", /n\.direction in \('up', 'down'\)/);
    },
  },
  {
    name: "holder research performance audit prefers note-time price over older signal snapshot",
    run: async () => {
      const updates: Array<Record<string, unknown>> = [];
      let tradeFallbackQueried = false;
      const db = {
        query: async (sql: string, params?: unknown[]) => {
          if (/from\s+ai_notes\s+n/i.test(sql)) {
            return {
              rows: [
                {
                  note_id: "00000000-0000-4000-8000-000000000091",
                  direction: "up",
                  confidence: 0.82,
                  created_at: new Date("2026-01-01T00:00:00.000Z"),
                  metrics: {
                    bucket: "sharp_side",
                    market: { yesProbability: 0.32 },
                    signalPriceSnapshotV1: {
                      version: 1,
                      marketId: "polymarket:perf",
                      asOf: "2026-01-01T00:00:00.000Z",
                      YES: { ask: 0.56, bid: 0.54, mark: 0.55 },
                      NO: { ask: 0.46, bid: 0.44, mark: 0.45 },
                    },
                    signalSnapshot: {
                      version: 1,
                      recordedAt: "2026-01-01T00:00:00.000Z",
                      marketId: "polymarket:perf",
                      eventId: "polymarket:event",
                      venue: "polymarket",
                      side: "YES",
                      direction: "up",
                      marketStatus: "ACTIVE",
                      acceptingOrders: true,
                      tokens: { yes: "yes-token", no: "no-token" },
                      quote: {
                        buyPrice: 0.35,
                        buyPriceSource: "yes_ask",
                      },
                    },
                  },
                  model_meta: {
                    execution_priority: "high_conviction",
                    primary_holder_credentials: { mode: "single_holder" },
                  },
                  target_meta: { side: "YES", bucket: "sharp_side" },
                  market_id: "polymarket:perf",
                  event_id: "polymarket:event",
                  venue: "polymarket",
                  market_status: "CLOSED",
                  market_title: "Test winner",
                  event_title: "Test event",
                  category: "Politics",
                  close_time: new Date("2026-01-01T03:00:00.000Z"),
                  expiration_time: null,
                  best_bid: 0.999,
                  best_ask: 1,
                  last_price: 1,
                  resolved_outcome: "YES",
                  resolved_outcome_pct: null,
                  accepting_orders: false,
                  yes_token_id: "yes-token",
                  no_token_id: "no-token",
                },
              ],
            };
          }
          if (/from\s+jsonb_to_recordset/i.test(sql)) {
            tradeFallbackQueried = true;
            return { rows: [] };
          }
          if (/update\s+ai_notes/i.test(sql)) {
            updates.push(
              JSON.parse(String(params?.[1])) as Record<string, unknown>,
            );
            return { rows: [], rowCount: 1 };
          }
          return { rows: [] };
        },
      } as unknown as import("./db.js").DbQuery;

      const result = await auditHolderResearchSignalPerformance(db, {
        lookbackHours: 168,
        limit: 10,
        persist: true,
        includeOpen: true,
        includeResolved: true,
      });
      assert.equal(tradeFallbackQueried, false);
      assert.equal(result.evaluated, 1);
      assert.equal(result.written, 1);
      assert.equal(result.correct, 1);
      assert.equal(updates[0]?.entryPrice, 0.56);
      assert.equal(updates[0]?.executionPriority, "high_conviction");
      assert.equal(updates[0]?.entryPriceSource, "signal_snapshot");
      assert.equal(updates[0]?.pnlPerDollar, (1 - 0.56) / 0.56);
      assert.equal(
        result.aggregates.byExecutionPriority.high_conviction.notes,
        1,
      );
    },
  },
  {
    name: "holder research performance audit falls back to Polymarket clob side token trade",
    run: async () => {
      let fallbackPayload: unknown = null;
      const db = {
        query: async (sql: string, params?: unknown[]) => {
          if (/from\s+ai_notes\s+n/i.test(sql)) {
            return {
              rows: [
                {
                  note_id: "00000000-0000-4000-8000-000000000092",
                  direction: "down",
                  confidence: 0.72,
                  created_at: new Date("2026-01-01T00:00:00.000Z"),
                  metrics: {
                    bucket: "sharp_minority",
                    market: { yesProbability: 0.52 },
                  },
                  model_meta: {
                    primary_holder_credentials: { mode: "single_holder" },
                  },
                  target_meta: { side: "NO", bucket: "sharp_minority" },
                  market_id: "polymarket:perf-no",
                  event_id: "polymarket:event",
                  venue: "polymarket",
                  market_status: "CLOSED",
                  market_title: "Mexico",
                  event_title: "World Cup: Czechia vs. Mexico",
                  category: "Sports",
                  close_time: new Date("2026-01-01T03:00:00.000Z"),
                  expiration_time: null,
                  best_bid: 1,
                  best_ask: 1,
                  last_price: 1,
                  resolved_outcome: "YES",
                  resolved_outcome_pct: null,
                  accepting_orders: false,
                  yes_token_id: null,
                  no_token_id: null,
                  market_token_yes: null,
                  market_token_no: null,
                  clob_token_ids: JSON.stringify([
                    "clob-yes-token",
                    "clob-no-token",
                  ]),
                },
              ],
            };
          }
          if (/from\s+jsonb_to_recordset/i.test(sql)) {
            fallbackPayload = params?.[0];
            return {
              rows: [
                {
                  note_id: "00000000-0000-4000-8000-000000000092",
                  price: 0.48,
                  ts: new Date("2026-01-01T00:10:00.000Z"),
                  distance_minutes: 10,
                },
              ],
            };
          }
          return { rows: [], rowCount: 0 };
        },
      } as unknown as import("./db.js").DbQuery;

      const result = await auditHolderResearchSignalPerformance(db, {
        lookbackHours: 168,
        limit: 10,
        persist: false,
        includeOpen: true,
        includeResolved: true,
      });
      assert.match(String(fallbackPayload), /clob-no-token/);
      assert.match(String(fallbackPayload), /note_id/);
      assert.match(String(fallbackPayload), /token_id/);
      assert.doesNotMatch(String(fallbackPayload), /noteId/);
      assert.equal(result.items[0]?.entryPrice, 0.48);
      assert.equal(result.items[0]?.entryPriceSource, "nearest_trade");
      assert.equal(result.items[0]?.entryApproxDistanceMinutes, 10);
      assert.equal(result.items[0]?.outcome, "wrong");
    },
  },
  {
    name: "holder research performance calibration skips tiny resolved samples",
    run: () => {
      const memo = buildHolderResearchCalibrationMemoFromItems(
        [
          performanceItem({ tradeKey: "trade:1" }),
          performanceItem({ tradeKey: "trade:2" }),
        ],
        policy({
          calibrationMemoEnabled: true,
          performanceCalibrationMinSamples: 3,
          performanceCalibrationMinResolvedSamples: 3,
        }),
      );
      assert.deepEqual(memo, []);
    },
  },
  {
    name: "holder research performance calibration distinguishes observed loss from proven edge",
    run: () => {
      const memo = buildHolderResearchCalibrationMemoFromItems(
        Array.from({ length: 15 }, (_, index) =>
          performanceItem({
            tradeKey: `trade:${index}`,
            outcome: index < 6 ? "correct" : "wrong",
            pnlPerDollar: index < 6 ? 1 : -1,
            excessProbability: index < 6 ? 0.5 : -0.5,
          }),
        ),
        policy({
          calibrationMemoEnabled: true,
          performanceCalibrationMinSamples: 5,
          performanceCalibrationMinResolvedSamples: 5,
        }),
      );
      assert.equal(memo.length, 1);
      assert.match(memo[0] ?? "", /mean ROI -20\.0%/);
      assert.match(memo[0] ?? "", /not proof of negative edge/);
    },
  },
  {
    name: "holder research performance calibration dedupes chats by frozen trade key",
    run: () => {
      const memo = buildHolderResearchCalibrationMemoFromItems(
        Array.from({ length: 6 }, (_, index) =>
          performanceItem({
            noteId: `note:${index}`,
            tradeKey: index < 3 ? "same-trade" : `trade:${index}`,
          }),
        ),
        policy({
          calibrationMemoEnabled: true,
          performanceCalibrationMinSamples: 5,
          performanceCalibrationMinResolvedSamples: 5,
        }),
      );
      assert.deepEqual(memo, []);
    },
  },
  {
    name: "holder research calibration does not prompt on the legacy ten-trade threshold",
    run: () => {
      const memo = buildHolderResearchCalibrationMemoFromItems(
        Array.from({ length: 10 }, (_, index) =>
          performanceItem({
            tradeKey: `legacy-positive:${index}`,
            outcome: "correct",
            pnlPerDollar: 1,
            excessProbability: 0.5,
          }),
        ),
        policy({
          performanceCalibrationMinSamples: 5,
          performanceCalibrationMinResolvedSamples: 5,
        }),
      );
      assert.deepEqual(memo, []);
    },
  },
  {
    name: "holder research positive calibration requires ROI and excess significance",
    run: () => {
      const memo = buildHolderResearchCalibrationMemoFromItems(
        Array.from({ length: 30 }, (_, index) =>
          performanceItem({
            tradeKey: `positive:${index}`,
            outcome: index < 24 ? "correct" : "wrong",
            pnlPerDollar: index < 24 ? 1 : -1,
            excessProbability: index < 24 ? 0.5 : -0.5,
          }),
        ),
        policy({
          performanceCalibrationMinSamples: 5,
          performanceCalibrationMinResolvedSamples: 5,
        }),
      );
      assert.equal(memo.length, 1);
      assert.match(memo[0] ?? "", /Observed positive pattern/);
      assert.match(memo[0] ?? "", /actual wins versus 15\.0 expected/);
    },
  },
  {
    name: "holder research CLI parses triage overrides separately from synthesis budget",
    run: () => {
      const args = parseHolderResearchRunArgs([
        "--max-agent-calls=2",
        "--triage-batch-size=6",
        "--triage-max-batches=2",
        "--triage-model=openai/gpt-5.4-mini",
        "--include-performance-report",
      ]);
      assert.equal(args.maxAgentCalls, 2);
      assert.equal(args.triageBatchSize, 6);
      assert.equal(args.triageMaxBatches, 2);
      assert.equal(args.triageModel, "openai/gpt-5.4-mini");
      assert.equal(args.includePerformanceReport, true);
    },
  },
  {
    name: "market taxonomy keeps coarse type and adds granular segment",
    run: () => {
      const game = {
        category: "Sports",
        eventTitle: "Bills vs. Packers",
        marketTitle: "Spread -2.5",
      };
      for (const league of ["nfl", "cfb", "nhl", "ufc"]) {
        assert.equal(
          classifyMarketTaxonomy({ ...game, seriesKey: league + "-2026" })
            .marketSegment,
          "sports_" + league + "_game",
        );
      }
      for (const seriesKey of [null, "nfl-other", "nhl-playoffs"]) {
        assert.equal(
          classifyMarketTaxonomy({ ...game, seriesKey }).marketSegment,
          "sports_other_game",
        );
      }
      assert.equal(
        classifyMarketTaxonomy({
          ...game,
          eventTitle: "Super Bowl Winner",
          seriesKey: "nfl",
          marketTitle: "Bills",
        }).marketSegment,
        "sports_outright",
      );
      assert.deepEqual(
        classifyMarketTaxonomy({
          category: "Sports",
          eventTitle: "World Cup Winner",
          marketTitle: "Brazil",
        }),
        {
          marketSegment: "sports_outright",
          marketType: "sports_outright",
        },
      );
      assert.equal(
        classifyMarketTaxonomy({
          category: "Sports",
          eventTitle: "FIFA World Cup: Portugal vs Spain",
          marketTitle: "Match Winner",
        }).marketSegment,
        "sports_soccer_game",
      );
      assert.deepEqual(
        classifyMarketTaxonomy({
          category: "Esports",
          eventTitle: "Dota 2: Liquid vs Falcons BO3",
          marketTitle: "Game 1 Winner",
        }),
        {
          marketSegment: "sports_esports_game",
          marketType: "single_game_sports",
        },
      );
      assert.equal(
        classifyMarketTaxonomy({
          category: "Sports",
          eventTitle: "FIFAe World Cup: Falcons vs Liquid",
          marketTitle: "Game 1 Winner",
        }).marketSegment,
        "sports_esports_game",
      );
      assert.equal(
        classifyMarketTaxonomy({
          category: "Sports",
          eventTitle: "EA Sports FC esports World Cup",
          marketTitle: "Valorant BO3 winner",
        }).marketSegment,
        "sports_esports_game",
      );
      assert.equal(
        classifyMarketTaxonomy({
          category: "Sports",
          eventTitle: "Lexus Eastbourne Open: Maria vs Valentova",
        }).marketSegment,
        "sports_tennis_game",
      );
      assert.equal(
        classifyMarketTaxonomy({
          eventTitle: "Bitcoin above $100K by Friday?",
        }).marketSegment,
        "crypto_btc",
      );
      assert.equal(
        classifyMarketTaxonomy({
          eventTitle: "Fed cuts rates in July?",
        }).marketSegment,
        "macro_rates",
      );
      assert.equal(
        classifyMarketTaxonomy({
          eventTitle: "Gold above $2500?",
        }).marketSegment,
        "macro_commodities",
      );
      assert.equal(
        classifyMarketTaxonomy({
          eventTitle: "MSFT above $500?",
        }).marketSegment,
        "macro_equities",
      );
      assert.equal(
        classifyMarketTaxonomy({
          eventTitle: "OpenAI releases GPT-6 this year?",
        }).marketSegment,
        "tech_ai",
      );
      assert.equal(
        classifyMarketTaxonomy({
          eventTitle: "Biden mentions Taylor Swift in an X post?",
        }).marketSegment,
        "mentions",
      );
    },
  },
  {
    name: "holder taxonomy preselection keeps only exact required wallet-market pairs",
    run: () => {
      const selected = selectWalletTaxonomyExactPairs({
        asOf: new Date("2026-07-14T00:00:00.000Z"),
        requirements: [
          {
            walletId: "00000000-0000-4000-8000-000000000001",
            marketType: "politics_geo",
            marketSegment: "politics_geo",
          },
          {
            walletId: "00000000-0000-4000-8000-000000000002",
            marketType: "single_game_sports",
            marketSegment: "sports_soccer_game",
          },
        ],
        candidatePairs: [
          {
            wallet_id: "00000000-0000-4000-8000-000000000001",
            market_id: "politics:1",
            market_category: "Politics",
            event_category: null,
            series_key: null,
            series_title: null,
            event_title: "Election winner",
            market_title: "Candidate A",
            close_time: null,
            expiration_time: null,
          },
          {
            wallet_id: "00000000-0000-4000-8000-000000000001",
            market_id: "sports:1",
            market_category: "Sports",
            event_category: null,
            series_key: null,
            series_title: null,
            event_title: "Spain vs Portugal",
            market_title: "Spain wins",
            close_time: null,
            expiration_time: null,
          },
          {
            wallet_id: "00000000-0000-4000-8000-000000000002",
            market_id: "sports:1",
            market_category: "Sports",
            event_category: null,
            series_key: null,
            series_title: null,
            event_title: "Spain vs Portugal",
            market_title: "Spain wins",
            close_time: null,
            expiration_time: null,
          },
        ],
      });
      assert.deepEqual(selected, [
        {
          walletId: "00000000-0000-4000-8000-000000000001",
          marketId: "politics:1",
        },
        {
          walletId: "00000000-0000-4000-8000-000000000002",
          marketId: "sports:1",
        },
      ]);
    },
  },
  {
    name: "holder taxonomy bounded loader uses hourly preselection then zipped exact pairs",
    run: async () => {
      const walletId = "00000000-0000-4000-8000-000000000001";
      const queries: Array<{ sql: string; params: unknown[] }> = [];
      const client = {
        query: async (sql: string, params: unknown[]) => {
          queries.push({ sql, params });
          if (sql.includes("from wallet_activity_hourly")) {
            return {
              rows: [
                {
                  wallet_id: walletId,
                  market_id: "politics:1",
                  market_category: "Politics",
                  event_category: null,
                  series_key: null,
                  series_title: null,
                  event_title: "Election winner",
                  market_title: "Candidate A",
                  close_time: null,
                  expiration_time: null,
                },
                {
                  wallet_id: walletId,
                  market_id: "sports:1",
                  market_category: "Sports",
                  event_category: null,
                  series_key: null,
                  series_title: null,
                  event_title: "Spain vs Portugal",
                  market_title: "Spain wins",
                  close_time: null,
                  expiration_time: null,
                },
              ],
              rowCount: 2,
            };
          }
          return { rows: [], rowCount: 0 };
        },
      };

      const result = await loadWalletMarketTaxonomyMetricsMaps(
        client as never,
        {
          walletIds: [walletId],
          asOf: new Date("2026-07-14T00:00:00.000Z"),
          requirements: [
            {
              walletId,
              marketType: "politics_geo",
              marketSegment: "politics_geo",
            },
          ],
        },
      );

      assert.equal(queries.length, 2);
      assert.match(queries[0]?.sql ?? "", /wallet_activity_hourly/);
      assert.match(
        queries[1]?.sql ?? "",
        /unnest\(\$1::uuid\[\], \$2::text\[\]\)/,
      );
      assert.deepEqual(queries[1]?.params[0], [walletId]);
      assert.deepEqual(queries[1]?.params[1], ["politics:1"]);
      assert.equal(result.diagnostics.hourlyCandidatePairs, 2);
      assert.equal(result.diagnostics.selectedExactPairs, 1);
      assert.equal(result.diagnostics.rawRowsReturned, 0);
    },
  },
  {
    name: "position rollup backfill is dry-run by default and requires explicit execute",
    run: () => {
      assert.deepEqual(parseWalletPositionRollupBackfillArgs([]), {
        batch: 250,
        limit: null,
        execute: false,
      });
      assert.deepEqual(
        parseWalletPositionRollupBackfillArgs([
          "--batch=40",
          "--limit",
          "100",
          "--execute",
        ]),
        { batch: 40, limit: 100, execute: true },
      );
    },
  },
  {
    name: "position exposure refresh writes versioned atomic open-position rollup",
    run: async () => {
      const sql: string[] = [];
      const client = {
        query: async (query: string) => {
          sql.push(query);
          return { rows: [], rowCount: 0 };
        },
      };
      await refreshWalletPositionExposure(client as never, {
        walletIds: ["00000000-0000-4000-8000-000000000001"],
        asOf: new Date("2026-07-14T00:00:00.000Z"),
      });
      const upsert = sql.find((query) =>
        query.includes("insert into wallet_position_exposure"),
      );
      assert.ok(upsert);
      assert.match(upsert, /jsonb_agg/);
      assert.match(upsert, /'marketId', market_id/);
      assert.match(upsert, /open_positions_version/);
      assert.match(upsert, /open_positions = excluded\.open_positions/);
    },
  },
  {
    name: "sharp holder requires exposure, edge, z-score, samples, stake, and trades",
    run: () => {
      const p = policy();
      assert.equal(isSharpHolder(holder("YES"), p), true);
      assert.equal(
        isSharpHolder(
          holder("YES", {
            resolvedEdgeSampleCount30d: p.minResolvedEdgeSampleCount30d - 1,
          }),
          p,
        ),
        false,
      );
      assert.equal(
        isSharpHolder(
          holder("YES", { positionUsd: p.minHolderPositionUsd - 1 }),
          p,
        ),
        false,
      );
      assert.equal(
        isSharpHolder(holder("YES", { mmSuspected: true }), p),
        false,
      );
    },
  },
  {
    name: "sharp-side evidence uses one holder with coherent qualifying credentials",
    run: () => {
      const p = policy();
      const coherentWalletId = "00000000-0000-0000-0000-000000000091";
      const candidates = buildHolderResearchCandidatesFromMarket(
        market({
          sides: {
            YES: side("YES", { usd: 80_000, wallets: 4 }),
            NO: side("NO", {
              usd: 30_000,
              wallets: 2,
              sharpHolders: 1,
              sharpUsd: 15_000,
              bestEdge: 0.16,
              bestZScore: 2.2,
              bestSampleCount: 24,
              bestResolvedStakeUsd: 8_000,
              bestTrades30d: 20,
            }),
          },
          holders: [
            holder("NO", {
              walletId: "00000000-0000-0000-0000-000000000090",
              resolvedWinRateEdge30d: 0.9,
              resolvedEdgeZScore30d: 0.2,
              resolvedEdgeSampleCount30d: 2,
              resolvedStakeUsd30d: 50,
              trades30d: 2,
            }),
            holder("NO", {
              walletId: coherentWalletId,
              resolvedWinRateEdge30d: 0.16,
              resolvedEdgeZScore30d: 2.2,
              resolvedEdgeSampleCount30d: 24,
              resolvedStakeUsd30d: 8_000,
              trades30d: 20,
            }),
          ],
        }),
        p,
      );
      const sharpSide = candidates.find(
        (candidate) =>
          candidate.bucket === "sharp_side" && candidate.side === "NO",
      );
      assert.ok(sharpSide);
      assert.equal(
        sharpSide.evidence.some(
          (evidence) => evidence.id === `holder:${coherentWalletId}:NO`,
        ),
        true,
      );
    },
  },
  {
    name: "sharp minority candidate clears conservative publish threshold",
    run: () => {
      const p = policy();
      const candidates = buildHolderResearchCandidatesFromMarket(market(), p);
      const sharpMinority = candidates.find(
        (candidate) => candidate.bucket === "sharp_minority",
      );
      assert.ok(sharpMinority);
      assert.equal(sharpMinority.side, "NO");
      assert.equal(sharpMinority.score >= p.publishMinScore, true);
      assert.equal(
        sharpMinority.evidence.some((ev) => ev.kind === "holder"),
        true,
      );
    },
  },
  {
    name: "near-certain odds suppress non-timing holder research candidates",
    run: () => {
      const candidates = buildHolderResearchCandidatesFromMarket(
        market({ yesProbability: 0.995 }),
        policy(),
      );
      assert.equal(candidates.length, 0);
    },
  },
  {
    name: "holder research loader keeps holder 30d pnl and full contract rules",
    run: async () => {
      const p = policy();
      let querySql = "";
      let queryParams: unknown[] = [];
      const client = {
        query: async (sql: unknown, params?: unknown[]) => {
          if (String(sql).includes("from unnest($1::text[]) as requested"))
            return { rows: [], rowCount: 0 };
          querySql = String(sql ?? "");
          queryParams = Array.isArray(params) ? params : [];
          return {
            command: "SELECT",
            fields: [],
            oid: 0,
            rowCount: 1,
            rows: [
              {
                market_id: "polymarket:pnl-market",
                event_id: "polymarket:pnl-event",
                venue: "polymarket",
                market_title: "Pnl market",
                market_slug: null,
                market_description:
                  "Rule clause. ".repeat(300) + "TAIL_MARKET_EXCEPTION",
                event_title: "Pnl event",
                event_slug: null,
                event_description:
                  "Event clause. ".repeat(200) + "TAIL_EVENT_EXCEPTION",
                series_key: null,
                series_title: null,
                resolution_source:
                  "Official source. ".repeat(80) + "TAIL_RESOLUTION_SOURCE",
                category: null,
                close_time: null,
                expiration_time: null,
                best_bid: "0.30",
                best_ask: "0.32",
                last_price: null,
                volume_24h: null,
                liquidity: null,
                yes_usd: "0",
                no_usd: "25000",
                yes_wallets: "0",
                no_wallets: "1",
                yes_sharp_holders: "0",
                no_sharp_holders: "1",
                yes_sharp_usd: "0",
                no_sharp_usd: "25000",
                yes_best_edge: null,
                no_best_edge: "0.16",
                yes_best_z_score: null,
                no_best_z_score: "2.1",
                yes_best_sample_count: null,
                no_best_sample_count: "24",
                yes_best_resolved_stake_usd: null,
                no_best_resolved_stake_usd: "6000",
                yes_best_trades_30d: null,
                no_best_trades_30d: "18",
                largest_holder_usd: "25000",
                recent_activity_usd: "0",
                recent_activity_at: null,
                cross_market_wallet_count: "0",
                top_holders: [
                  {
                    address: "0xabc",
                    chain: "polygon",
                    label: null,
                    ownerAddress: null,
                    ownerUsdLikeBalance: null,
                    pnl30dUsd: 12_345,
                    positionUsd: 25_000,
                    resolvedEdgeSampleCount30d: 24,
                    resolvedEdgeZScore30d: 2.1,
                    resolvedStakeUsd30d: 6_000,
                    resolvedWinRateEdge30d: 0.16,
                    side: "NO",
                    trades30d: 18,
                    volume30dUsd: 90_000,
                    walletId: "00000000-0000-4000-8000-000000000061",
                    walletKind: "safe",
                    walletUsdLikeBalance: null,
                    winRate30d: 0.65,
                  },
                ],
              },
            ],
          };
        },
      };

      const markets = await loadHolderResearchCandidateMarkets(
        client as unknown as Parameters<
          typeof loadHolderResearchCandidateMarkets
        >[0],
        p,
        { whaleUsd: 100_000, whaleUsdSolana: 50_000 },
      );
      assert.equal(markets[0]?.holders[0]?.pnl30dUsd, 12_345);
      assert.ok(
        markets[0]?.marketDescription?.endsWith("TAIL_MARKET_EXCEPTION"),
      );
      assert.ok(markets[0]?.eventDescription?.endsWith("TAIL_EVENT_EXCEPTION"));
      assert.ok(
        markets[0]?.resolutionSource?.endsWith("TAIL_RESOLUTION_SOURCE"),
      );
      assert.match(querySql, /candidate_wallets as materialized/);
      assert.match(querySql, /from wallet_intel_selector_snapshot sel/);
      assert.match(querySql, /join lateral/);
      assert.match(querySql, /ranked_side_credentials as/);
      assert.match(
        querySql,
        /row_number\(\) over \(\s*partition by op\.market_id, op\.side/,
      );
      assert.doesNotMatch(
        querySql,
        /max\(metrics_resolved_(?:win_rate_edge|edge_z_score|edge_sample_count)/,
      );
      assert.match(querySql, /when w\.chain = 'solana' then \$13::numeric/);
      assert.match(querySql, /else \$12::numeric/);
      assert.doesNotMatch(
        querySql,
        /from wallet_position_snapshots ws\s+where ws\.snapshot_at/s,
      );
      assert.equal(
        queryParams[10],
        Math.min(5_000, Math.max(1_000, p.maxCandidatePool * 25)),
      );
      assert.equal(queryParams[11], 100_000);
      assert.equal(queryParams[12], 50_000);
      assert.equal(queryParams[13], p.minMeaningfulHolderUsdDelta);
      assert.equal(queryParams[14], p.jevPreTriageEnabled && p.triageEnabled);
      assert.equal(queryParams[15], p.minMeaningfulHolderPctDelta);
      assert.equal(queryParams[18], p.maxPublishHorizonHours);
      assert.match(
        querySql,
        /has_unseen_side,false\) desc[\s\S]*limit \$10::integer/,
      );
      assert.ok(
        querySql.indexOf("limit $11::integer") <
          querySql.indexOf("join wallets w"),
      );
      assert.match(
        querySql,
        /wa\.outcome_side = sc\.side and wa\.venue = sc\.venue/,
      );
      assert.match(
        querySql,
        /coalesce\(th\.has_fresh_support,false\) desc[\s\S]*limit \$10::integer/,
      );
    },
  },
  {
    name: "selection honors quotas, cooldowns, and one candidate per market",
    run: () => {
      const p = policy({
        maxAgentCallsPerRun: 2,
        maxCandidatesPerRun: 2,
        quotaSharpMinority: 1,
        quotaSharpSide: 1,
        quotaCleanDisagreement: 0,
      });
      const first = buildHolderResearchCandidatesFromMarket(market(), p);
      const second = buildHolderResearchCandidatesFromMarket(
        market({
          marketId: "polymarket:second",
          sides: {
            YES: side("YES", { usd: 80_000, wallets: 4 }),
            NO: side("NO", {
              usd: 30_000,
              wallets: 2,
              sharpHolders: 1,
              sharpUsd: 12_000,
              bestEdge: 0.17,
              bestZScore: 2.3,
              bestSampleCount: 30,
              bestResolvedStakeUsd: 8_000,
              bestTrades30d: 21,
            }),
          },
          holders: [
            holder("NO", { walletId: "00000000-0000-0000-0000-000000000003" }),
          ],
        }),
        p,
      );
      const cooled = first.map((candidate) => ({
        ...candidate,
        cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
      }));
      const result = selectHolderResearchCandidates([...cooled, ...second], p);
      assert.equal(result.selected.length, 1);
      assert.equal(result.selected[0]?.market.marketId, "polymarket:second");
      assert.equal(
        result.skipped.some((entry) => entry.reason === "cooldown"),
        true,
      );
    },
  },
  {
    name: "zero-quota weak concentration candidate is not selected by refill",
    run: () => {
      const p = policy({
        quotaConcentrationRisk: 0,
        publishMinScore: 0.9,
        maxAgentCallsPerRun: 1,
        maxCandidatesPerRun: 1,
      });
      const concentrationOnly = buildHolderResearchCandidatesFromMarket(
        market({
          sides: {
            YES: side("YES", { usd: 90_000, wallets: 1 }),
            NO: side("NO", { usd: 0, wallets: 0 }),
          },
          holders: [holder("YES", { positionUsd: 85_000 })],
          yesProbability: 0.7,
        }),
        p,
      ).filter((candidate) => candidate.bucket === "concentration_risk");
      assert.equal(concentrationOnly.length, 1);
      const selected = selectHolderResearchCandidates(concentrationOnly, p);
      assert.equal(selected.selected.length, 0);
    },
  },
  {
    name: "candidate ranking prefers sharp-side evidence over weaker sports minority singles",
    run: () => {
      const p = policy({
        maxAgentCallsPerRun: 1,
        maxCandidatesPerRun: 1,
        quotaSharpMinority: 1,
        quotaSharpSide: 1,
      });
      const sharpSide = buildHolderResearchCandidatesFromMarket(
        market({
          marketId: "polymarket:sharp-side",
          sides: {
            YES: side("YES", {
              usd: 90_000,
              wallets: 3,
              sharpHolders: 2,
              sharpUsd: 45_000,
              bestEdge: 0.18,
              bestZScore: 2.4,
              bestSampleCount: 30,
              bestResolvedStakeUsd: 10_000,
              bestTrades30d: 24,
            }),
            NO: side("NO", { usd: 35_000, wallets: 2 }),
          },
          holders: [
            holder("YES", {
              positionUsd: 28_000,
              walletId: "00000000-0000-0000-0000-000000000021",
            }),
            holder("YES", {
              positionUsd: 24_000,
              walletId: "00000000-0000-0000-0000-000000000022",
            }),
          ],
        }),
        p,
      ).find((candidate) => candidate.bucket === "sharp_side");
      assert.ok(sharpSide);

      const weakSportsMinority = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Sports",
          closeTime: new Date(Date.now() + 2 * 3_600_000).toISOString(),
          eventTitle: "Mexico vs. Czechia",
          marketId: "polymarket:weak-sports-minority",
          marketTitle: "Mexico",
          sides: {
            YES: side("YES", { usd: 95_000, wallets: 4 }),
            NO: side("NO", {
              usd: 30_000,
              wallets: 1,
              sharpHolders: 1,
              sharpUsd: 10_000,
              bestEdge: 0.11,
              bestZScore: 1.7,
              bestSampleCount: 12,
              bestResolvedStakeUsd: 2_000,
              bestTrades30d: 12,
            }),
          },
          holders: [
            holder("NO", {
              positionUsd: 10_000,
              pnl30dUsd: -1_000,
              walletId: "00000000-0000-0000-0000-000000000023",
            }),
          ],
        }),
        p,
      ).find((candidate) => candidate.bucket === "sharp_minority");
      assert.ok(weakSportsMinority);

      const selected = selectHolderResearchCandidates(
        [{ ...weakSportsMinority, score: sharpSide.score + 0.05 }, sharpSide],
        p,
      );
      assert.equal(selected.selected[0]?.key, sharpSide.key);
    },
  },
  {
    name: "pre-triage actionability blocks support-only and high-price candidates",
    run: () => {
      const p = policy({
        maxAgentCallsPerRun: 1,
        maxCandidatesPerRun: 1,
        quotaRecentFlow: 10,
        livePriceMaxBuyPrice: 0.95,
      });
      const recentFlow = buildHolderResearchCandidatesFromMarket(
        market({
          recentActivityUsd: p.minRecentActivityUsd * 2,
          recentActivityAt: new Date().toISOString(),
        }),
        p,
      ).find((candidate) => candidate.bucket === "recent_flow");
      assert.ok(recentFlow);
      const recentFlowActionability = buildHolderResearchCandidateActionability(
        recentFlow,
        p,
      );
      assert.equal(recentFlowActionability.supportOnly, true);
      assert.equal(recentFlowActionability.isPrimaryResearchCandidate, false);
      assert.deepEqual(
        recentFlowActionability.likelyFinalGateBlockers.includes(
          "support_only_bucket",
        ),
        true,
      );
      const selectedSupport = selectHolderResearchCandidates([recentFlow], p);
      assert.equal(selectedSupport.selected.length, 0);

      const highPrice = buildHolderResearchCandidatesFromMarket(
        market({ yesProbability: 0.04 }),
        p,
      ).find((candidate) => candidate.bucket === "sharp_minority");
      assert.ok(highPrice);
      assert.equal(highPrice.side, "NO");
      const highPriceActionability = buildHolderResearchCandidateActionability(
        highPrice,
        p,
      );
      assert.equal(highPriceActionability.estimatedActionPrice, 0.96);
      assert.equal(
        highPriceActionability.likelyFinalGateBlockers.includes(
          "action_price_too_high",
        ),
        true,
      );
      assert.equal(highPriceActionability.isPrimaryResearchCandidate, false);
      assert.equal(policy().livePriceMaxBuyPrice, 0.97);
      assert.equal(
        buildHolderResearchCandidateActionability(
          highPrice,
          policy(),
        ).likelyFinalGateBlockers.includes("action_price_too_high"),
        false,
      );

      const liveBlocked = buildHolderResearchCandidatesFromMarket(
        market({
          livePriceCheck: {
            blockersBySide: {
              YES: [],
              NO: ["terminal_price"],
            },
            checkedAt: new Date().toISOString(),
            fresh: true,
            sideBuyPrices: {
              YES: 0.01,
              NO: 0.99,
            },
            tokenIds: ["yes-token", "no-token"],
            yesProbability: 0.01,
          },
        }),
        p,
      ).find((candidate) => candidate.bucket === "sharp_minority");
      assert.ok(liveBlocked);
      assert.equal(liveBlocked.side, "NO");
      const liveBlockedActionability =
        buildHolderResearchCandidateActionability(liveBlocked, p);
      assert.equal(
        liveBlockedActionability.likelyFinalGateBlockers.includes(
          "live_price_terminal",
        ),
        true,
      );
      assert.equal(liveBlockedActionability.isPrimaryResearchCandidate, false);

      const staleLiveBlocked = buildHolderResearchCandidatesFromMarket(
        market({
          livePriceCheck: {
            blockersBySide: {
              YES: ["live_price_stale"],
              NO: ["live_price_stale"],
            },
            checkedAt: new Date().toISOString(),
            fresh: false,
            sideBuyPrices: {
              YES: 0.4,
              NO: 0.6,
            },
            tokenIds: ["yes-token", "no-token"],
            yesProbability: 0.4,
          },
        }),
        p,
      ).find((candidate) => candidate.bucket === "sharp_minority");
      assert.ok(staleLiveBlocked);
      const staleLiveBlockedActionability =
        buildHolderResearchCandidateActionability(staleLiveBlocked, p);
      assert.equal(
        staleLiveBlockedActionability.likelyFinalGateBlockers.includes(
          "live_price_stale",
        ),
        true,
      );
      assert.equal(
        staleLiveBlockedActionability.isPrimaryResearchCandidate,
        false,
      );
    },
  },
  {
    name: "single-game sports strict mode blocks weak singles but allows clusters",
    run: () => {
      const p = policy();
      const weakSports = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Sports",
          eventTitle: "Alpha vs Beta",
          marketTitle: "Alpha wins",
          sides: {
            YES: side("YES", { usd: 90_000, wallets: 4 }),
            NO: side("NO", {
              usd: 32_000,
              wallets: 1,
              sharpHolders: 1,
              sharpUsd: 11_000,
              bestEdge: 0.12,
              bestZScore: 1.7,
              bestSampleCount: 12,
              bestResolvedStakeUsd: 2_000,
              bestTrades30d: 12,
            }),
          },
          holders: [
            holder("NO", {
              pnl30dUsd: 0,
              positionUsd: 11_000,
              resolvedWinRateEdge30d: 0.1,
              resolvedEdgeSampleCount30d: 12,
            }),
          ],
        }),
        p,
      ).find((candidate) => candidate.bucket === "sharp_minority");
      assert.ok(weakSports);
      const weakActionability = buildHolderResearchCandidateActionability(
        weakSports,
        p,
      );
      assert.equal(
        weakActionability.likelyFinalGateBlockers.includes(
          "single_game_sports_weak_single",
        ),
        true,
      );

      const clusterSports = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Sports",
          eventTitle: "Gamma vs Delta",
          marketId: "polymarket:sports-cluster",
          marketTitle: "Gamma wins",
          sides: {
            YES: side("YES", {
              usd: 95_000,
              wallets: 3,
              sharpHolders: 2,
              sharpUsd: 55_000,
              bestEdge: 0.19,
              bestZScore: 2.5,
              bestSampleCount: 28,
              bestResolvedStakeUsd: 8_000,
              bestTrades30d: 22,
            }),
            NO: side("NO", { usd: 20_000, wallets: 2 }),
          },
          holders: [
            holder("YES", {
              walletId: "00000000-0000-0000-0000-000000000031",
              positionUsd: 30_000,
            }),
            holder("YES", {
              walletId: "00000000-0000-0000-0000-000000000032",
              positionUsd: 25_000,
            }),
          ],
        }),
        p,
      ).find((candidate) => candidate.bucket === "sharp_side");
      assert.ok(clusterSports);
      const clusterActionability = buildHolderResearchCandidateActionability(
        clusterSports,
        p,
      );
      assert.equal(clusterActionability.isPrimaryResearchCandidate, true);
      assert.deepEqual(clusterActionability.likelyFinalGateBlockers, []);
    },
  },
  {
    name: "expiry boost ranks only otherwise primary candidates",
    run: () => {
      const p = policy({
        maxAgentCallsPerRun: 1,
        maxCandidatesPerRun: 1,
        quotaSharpMinority: 1,
      });
      const near = buildHolderResearchCandidatesFromMarket(
        market({
          marketId: "polymarket:near",
          closeTime: new Date(Date.now() + 24 * 3_600_000).toISOString(),
        }),
        p,
      ).find((candidate) => candidate.bucket === "sharp_minority");
      const far = buildHolderResearchCandidatesFromMarket(
        market({
          marketId: "polymarket:far",
          closeTime: new Date(Date.now() + 60 * 24 * 3_600_000).toISOString(),
        }),
        p,
      ).find((candidate) => candidate.bucket === "sharp_minority");
      assert.ok(near);
      assert.ok(far);
      const selected = selectHolderResearchCandidates(
        [
          { ...far, score: 0.8 },
          { ...near, score: 0.8 },
        ],
        p,
      );
      assert.equal(selected.selected[0]?.market.marketId, "polymarket:near");
      assert.ok(
        buildHolderResearchCandidateActionability(near, p).expiryBoost > 0,
      );

      const longDatedPolitics = { ...far, score: 0.8 };
      const actionability = buildHolderResearchCandidateActionability(
        longDatedPolitics,
        p,
      );
      assert.equal(actionability.isPrimaryResearchCandidate, true);
      assert.equal(actionability.expiryBoost, 0);
    },
  },
  {
    name: "support facts attach to selected directional candidates",
    run: () => {
      const p = policy({
        maxAgentCallsPerRun: 1,
        maxCandidatesPerRun: 1,
        quotaRecentFlow: 0,
      });
      const candidates = buildHolderResearchCandidatesFromMarket(
        market({
          recentActivityUsd: p.minRecentActivityUsd * 2,
          recentActivityAt: new Date().toISOString(),
        }),
        p,
      );
      assert.ok(
        candidates.some((candidate) => candidate.bucket === "recent_flow"),
      );
      const selected = selectHolderResearchCandidates(candidates, p);
      assert.equal(selected.selected.length, 1);
      assert.ok(
        selected.selected[0]?.evidence.some((evidence) =>
          evidence.id.startsWith("support:recent_flow:"),
        ),
      );
      const diagnostics = buildHolderResearchSelectionDiagnostics(
        candidates,
        selected.selected,
        p,
      );
      assert.equal(diagnostics.supportOnly >= 1, true);
      assert.equal(diagnostics.selectedForTriage, 1);
      assert.equal(diagnostics.expiryBoosted >= 0, true);
    },
  },
  {
    name: "event diversity soft cap prefers other events but still refills when needed",
    run: () => {
      const p = policy({
        maxAgentCallsPerRun: 3,
        maxCandidatesPerRun: 3,
        quotaSharpSide: 10,
        selectionEventSoftCapPerEvent: 2,
      });
      const sameEventCandidates = [1, 2, 3].map((index) => {
        const candidate = buildHolderResearchCandidatesFromMarket(
          market({
            eventId: "polymarket:event-a",
            marketId: `polymarket:event-a-${index}`,
            marketTitle: `Team ${index}`,
            sides: {
              YES: side("YES", {
                usd: 95_000,
                wallets: 3,
                sharpHolders: 2,
                sharpUsd: 50_000,
                bestEdge: 0.19,
                bestZScore: 2.5,
                bestSampleCount: 28,
                bestResolvedStakeUsd: 8_000,
                bestTrades30d: 22,
              }),
              NO: side("NO", { usd: 20_000, wallets: 2 }),
            },
            holders: [
              holder("YES", {
                walletId: `00000000-0000-0000-0000-00000000004${index}`,
                positionUsd: 30_000,
              }),
              holder("YES", {
                walletId: `00000000-0000-0000-0000-00000000005${index}`,
                positionUsd: 25_000,
              }),
            ],
          }),
          p,
        ).find((candidate) => candidate.bucket === "sharp_side");
        assert.ok(candidate);
        return { ...candidate, score: 0.99 - index * 0.01 };
      });
      const otherEvent = buildHolderResearchCandidatesFromMarket(
        market({
          eventId: "polymarket:event-b",
          marketId: "polymarket:event-b-1",
          marketTitle: "Other team",
          sides: {
            YES: side("YES", {
              usd: 80_000,
              wallets: 3,
              sharpHolders: 2,
              sharpUsd: 45_000,
              bestEdge: 0.18,
              bestZScore: 2.4,
              bestSampleCount: 25,
              bestResolvedStakeUsd: 7_000,
              bestTrades30d: 20,
            }),
            NO: side("NO", { usd: 25_000, wallets: 2 }),
          },
          holders: [
            holder("YES", {
              walletId: "00000000-0000-0000-0000-000000000061",
              positionUsd: 28_000,
            }),
            holder("YES", {
              walletId: "00000000-0000-0000-0000-000000000062",
              positionUsd: 22_000,
            }),
          ],
        }),
        p,
      ).find((candidate) => candidate.bucket === "sharp_side");
      assert.ok(otherEvent);

      const selected = selectHolderResearchCandidates(
        [...sameEventCandidates, { ...otherEvent, score: 0.7 }],
        p,
      );
      assert.deepEqual(
        selected.selected.map((candidate) => candidate.market.eventId),
        ["polymarket:event-a", "polymarket:event-b", "polymarket:event-a"],
      );

      const onlySameEvent = selectHolderResearchCandidates(
        sameEventCandidates,
        p,
      );
      assert.deepEqual(
        onlySameEvent.selected.map((candidate) => candidate.market.eventId),
        ["polymarket:event-a", "polymarket:event-a", "polymarket:event-a"],
      );
    },
  },
  {
    name: "external search input is redacted but keeps public market context",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          marketDescription:
            "This market resolves Yes if the official public dataset reaches the threshold before the deadline.",
          resolutionSource: "Official public dataset",
          sides: {
            YES: side("YES", {
              usd: 32_000,
              wallets: 2,
              sharpHolders: 1,
              sharpUsd: 10_000,
              bestEdge: 0.16,
              bestZScore: 2.1,
              bestSampleCount: 24,
              bestResolvedStakeUsd: 6_000,
              bestTrades30d: 18,
            }),
            NO: side("NO", { usd: 120_000, wallets: 5 }),
          },
          holders: [
            holder("YES", {
              address: "0xabc",
              ownerAddress: "0xowner",
              walletUsdLikeBalance: 50_000,
              ownerUsdLikeBalance: 75_000,
              relatedOpenPositions: [
                {
                  marketId: "polymarket:other",
                  marketTitle: "Other hidden bet",
                  eventTitle: "Other event",
                  side: "NO",
                  positionUsd: 12_000,
                  yesProbability: 0.4,
                  snapshotAt: new Date(
                    "2026-01-01T00:00:00.000Z",
                  ).toISOString(),
                },
              ],
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);

      const externalInput = buildHolderResearchExternalSearchInput(candidate);
      const serializedExternal = JSON.stringify(externalInput);
      assert.match(
        serializedExternal,
        /official public dataset reaches the threshold/i,
      );
      assert.match(serializedExternal, /Official public dataset/);
      assert.doesNotMatch(serializedExternal, /0xabc/i);
      assert.doesNotMatch(serializedExternal, /0xowner/i);
      assert.doesNotMatch(serializedExternal, /walletId/i);
      assert.doesNotMatch(serializedExternal, /walletUsdLikeBalance/i);
      assert.doesNotMatch(serializedExternal, /ownerUsdLikeBalance/i);
      assert.doesNotMatch(serializedExternal, /Other hidden bet/i);
      assert.match(serializedExternal, /one short sentence/i);
      assert.match(serializedExternal, /selected-outcome hypothesis/i);
      assert.match(
        serializedExternal,
        new RegExp(HOLDER_RESEARCH_EXTERNAL_SEARCH_SPORTS_WORDING),
      );
      assert.doesNotMatch(serializedExternal, /public context/i);

      const externalSystemPrompt =
        buildHolderResearchExternalSearchSystemPrompt();
      assert.match(
        externalSystemPrompt,
        new RegExp(HOLDER_RESEARCH_EXTERNAL_SEARCH_SPORTS_WORDING),
      );
      assert.match(
        externalSystemPrompt,
        /both supporting and contrary dated facts/i,
      );
      assert.match(externalSystemPrompt, /not decide.*publication/i);
      assert.match(externalSystemPrompt, /inline \[\[N\]\]\(URL\) citation/);
      assert.deepEqual(
        extractCitations({
          citations: ["https://unused.example/article"],
          output: [
            {
              content: [
                {
                  type: "output_text",
                  text: "A cited claim.",
                  annotations: [
                    {
                      type: "url_citation",
                      url: "https://used.example/article",
                      title: "1",
                      start_index: 0,
                      end_index: 13,
                    },
                    {
                      type: "url_citation",
                      url: "https://unused.example/article",
                      title: "2",
                    },
                  ],
                },
              ],
            },
          ],
        }),
        [
          {
            title: "https://used.example/article",
            url: "https://used.example/article",
            publishedAt: null,
          },
        ],
      );
      assert.deepEqual(
        extractCitations({ citations: ["https://unused.example/article"] }),
        [],
      );
      assert.deepEqual(
        extractMarkdownCitations(
          "A supported claim [[1]](https://used.example/article) and an unsupported one [[2]](https://invented.example/article).",
          { citations: ["https://used.example/article"] },
        ),
        [
          {
            title: "https://used.example/article",
            url: "https://used.example/article",
            publishedAt: null,
          },
        ],
      );
      assert.deepEqual(
        extractMarkdownCitations(
          "An unverified claim [[1]](https://invented.example/article).",
          { citations: [] },
        ),
        [],
      );

      const internalInput = buildHolderResearchCandidatePromptJson(
        candidate,
        p,
      );
      const serializedInternal = JSON.stringify(internalInput);
      assert.match(serializedInternal, /0xabc/i);
      assert.doesNotMatch(serializedInternal, /0xowner/i);
      assert.doesNotMatch(serializedInternal, /ownerAddress/i);
      assert.doesNotMatch(serializedInternal, /walletUsdLikeBalance/i);
      assert.doesNotMatch(serializedInternal, /ownerUsdLikeBalance/i);
      assert.doesNotMatch(serializedInternal, /relatedOpenPositions/i);
      assert.match(serializedInternal, /Other hidden bet/i);
    },
  },
  {
    name: "decision snapshot ignores balance-only noise",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);
      const previous = buildHolderResearchDecisionSnapshot(candidate);
      const balanceOnly = {
        ...candidate,
        market: {
          ...candidate.market,
          holders: candidate.market.holders.map((entry) => ({
            ...entry,
            walletUsdLikeBalance: (entry.walletUsdLikeBalance ?? 0) + 1_000_000,
            ownerUsdLikeBalance: (entry.ownerUsdLikeBalance ?? 0) + 1_000_000,
          })),
        },
      };
      const current = buildHolderResearchDecisionSnapshot(balanceOnly);
      assert.deepEqual(
        diffHolderResearchDecisionSnapshots(previous, current, p),
        [],
      );
    },
  },
  {
    name: "meaningful delta rules detect odds, exposure, holder, flow, and related-position changes",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);
      const previous = buildHolderResearchDecisionSnapshot(candidate);

      const oddsMoved = buildHolderResearchDecisionSnapshot({
        ...candidate,
        market: { ...candidate.market, yesProbability: 0.6 },
      });
      assert.deepEqual(
        diffHolderResearchDecisionSnapshots(previous, oddsMoved, p),
        ["odds_move"],
      );

      const sideMoved = buildHolderResearchDecisionSnapshot({
        ...candidate,
        market: {
          ...candidate.market,
          sides: {
            ...candidate.market.sides,
            NO: { ...candidate.market.sides.NO, usd: 57_000 },
          },
        },
      });
      assert.ok(
        diffHolderResearchDecisionSnapshots(previous, sideMoved, p).includes(
          "side_exposure_move:NO",
        ),
      );

      const holderMoved = buildHolderResearchDecisionSnapshot({
        ...candidate,
        market: {
          ...candidate.market,
          holders: candidate.market.holders.map((entry) => ({
            ...entry,
            positionUsd: entry.positionUsd + 5_000,
          })),
        },
      });
      assert.ok(
        diffHolderResearchDecisionSnapshots(previous, holderMoved, p).includes(
          "holder_position_move:NO",
        ),
      );

      const freshFlow = buildHolderResearchDecisionSnapshot({
        ...candidate,
        market: {
          ...candidate.market,
          recentActivityUsd: p.minRecentActivityUsd,
          recentActivityAt: "2026-01-01T01:00:00.000Z",
        },
      });
      assert.ok(
        diffHolderResearchDecisionSnapshots(
          previous,
          freshFlow,
          p,
          "2026-01-01T00:00:00.000Z",
        ).includes("fresh_flow"),
      );

      const relatedMoved = buildHolderResearchDecisionSnapshot({
        ...candidate,
        market: {
          ...candidate.market,
          holders: candidate.market.holders.map((entry) => ({
            ...entry,
            relatedOpenPositions: [
              {
                marketId: "polymarket:related",
                marketTitle: "Related market",
                eventTitle: "Related event",
                side: "YES",
                positionUsd: p.minHolderPositionUsd,
                yesProbability: 0.4,
                snapshotAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          })),
        },
      });
      assert.ok(
        diffHolderResearchDecisionSnapshots(previous, relatedMoved, p).includes(
          "related_position_changed",
        ),
      );
    },
  },
  {
    name: "decision cache ignores model failures but keeps editorial skips",
    run: async () => {
      const p = policy({ decisionCacheEnabled: true, dryRun: false });
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);
      const stored = new Map<string, string>();
      const redis = {
        get: async (key: string) => stored.get(key) ?? null,
        set: async (key: string, value: string) => {
          stored.set(key, value);
          return "OK";
        },
      };
      const decisionCache = {
        enabled: true,
        status: "ok" as const,
        checked: 0,
        skipped: 0,
        rechecked: 0,
        written: 0,
        errors: 0,
        dryRun: false,
      };
      await maybeWriteDecisionCache({
        redis,
        policy: p,
        callModel: true,
        candidate,
        output: {
          status: "SKIP",
          rationale:
            "Model synthesis failed; candidate skipped without publishing.",
        },
        modelMeta: { mode: "openrouter_error" },
        decisionCache,
      });
      assert.equal(stored.size, 0);
      assert.equal(decisionCache.written, 0);

      const previousPublicThesis = {
        noteId: "20000000-0000-4000-8000-000000000001",
        marketId: candidate.market.marketId,
        side: candidate.side === "YES" ? ("NO" as const) : ("YES" as const),
        publishedAt: "2026-10-12T12:00:00Z",
        title: "Previous public thesis",
        summary: "Previously supported the other side.",
        sideLabel: null,
        priceSnapshot: null,
        decisionSnapshot: null,
        externalResearch: null,
      };
      await maybeWriteDecisionCache({
        redis,
        policy: p,
        callModel: true,
        candidate: {
          ...candidate,
          publicationHistory: { status: "ok", items: [previousPublicThesis] },
        },
        output: {
          status: "CONTEXT",
          rationale: "side_change_no_verified_change",
        },
        modelMeta: {
          mode: "openrouter_v1",
          external_research: { status: "error", error: "request_timeout" },
        },
        decisionCache,
      });
      assert.equal(stored.size, 0, "reversal search failure retries next run");
      assert.equal(decisionCache.written, 0);

      await maybeWriteDecisionCache({
        redis,
        policy: p,
        callModel: true,
        candidate,
        output: { status: "SKIP", rationale: "Insufficient holder evidence." },
        modelMeta: { mode: "openrouter_v1" },
        decisionCache,
      });
      assert.equal(stored.size, 1);
      assert.equal(decisionCache.written, 1);
      const cached = parseHolderResearchCachedDecision([...stored.values()][0]);
      assert.equal(cached?.status, "SKIP");
      assert.equal(cached?.rationale, "Insufficient holder evidence.");

      await maybeWriteDecisionCache({
        redis,
        policy: p,
        callModel: true,
        candidate,
        output: { status: "PUBLISH", rationale: "Model wants to publish." },
        modelMeta: { mode: "openrouter_v1" },
        decisionCache,
      });
      assert.equal(stored.size, 1);
      assert.equal(decisionCache.written, 1);
    },
  },
  {
    name: "publish recommendation clears an older editorial cache without caching provisional publication",
    run: async () => {
      const p = policy({ decisionCacheEnabled: true, dryRun: false });
      const candidate = sharpMinorityCandidate(p);
      const stored = new Map<string, string>();
      const stats = {
        enabled: true,
        status: "ok" as const,
        checked: 0,
        skipped: 0,
        rechecked: 0,
        written: 0,
        errors: 0,
        dryRun: false,
      };
      const redis = {
        get: async (key: string) => stored.get(key) ?? null,
        set: async (key: string, value: string) => {
          stored.set(key, value);
        },
        del: async (key: string) => stored.delete(key),
      };
      await maybeWriteDecisionCache({
        redis,
        policy: p,
        callModel: true,
        candidate,
        output: { status: "CONTEXT", rationale: "Old research." },
        decisionCache: stats,
      });
      assert.equal(stored.size, 1);
      await maybeWriteDecisionCache({
        redis,
        policy: p,
        callModel: true,
        candidate,
        output: { status: "PUBLISH", rationale: "New thesis." },
        decisionCache: stats,
      });
      assert.equal(stored.size, 0);
      assert.equal(stats.written, 1);
    },
  },
  {
    name: "category horizons agree in selection features and final V1/V2 prompt gates",
    run: () => {
      const p = getIntelPolicyDefaults("holder_research");
      const closeTime = new Date(
        Date.now() + 35 * 24 * 3_600_000,
      ).toISOString();
      for (const test of [
        {
          marketTitle: "Fed interest rate decision in October",
          category: "Economics",
          expected: 1440,
          blocked: false,
        },
        {
          marketTitle: "Will the US and Iran reach a ceasefire?",
          category: "Politics",
          expected: 1440,
          blocked: false,
        },
        {
          marketTitle: "Will Bitcoin reach $100000?",
          category: "Crypto",
          expected: 720,
          blocked: true,
        },
      ]) {
        const c = sharpMinorityCandidate(p, {
          marketTitle: test.marketTitle,
          category: test.category,
          closeTime,
        });
        const features = buildHolderResearchDecisionFeaturesV2(c, p);
        assert.equal(
          features.market.publicationHorizon.maxHours,
          test.expected,
        );
        assert.equal(
          features.gates.blockers.includes("publish_horizon_too_long"),
          test.blocked,
        );
        const v1 = buildHolderResearchCandidatePromptJson(c, p) as {
          quality: { publicationHorizon: { maxHours: number } };
        };
        assert.equal(v1.quality.publicationHorizon.maxHours, test.expected);
      }
    },
  },
  {
    name: "cooled unchanged publications can reach research without displacing fresh candidates or bypassing cooldown",
    run: () => {
      const p = policy({
        minScore: 0,
        selectionEventDiversityEnabled: false,
        maxCandidatesPerRun: 6,
        maxAgentCallsPerRun: 4,
      });
      const fresh = sharpMinorityCandidate(p, { marketId: "polymarket:fresh" });
      fresh.score = 0.7;
      const repeat = sharpMinorityCandidate(p, {
        marketId: "polymarket:repeat",
      });
      repeat.score = 0.99;
      repeat.market.previousNote = {
        noteId: "previous",
        createdAt: new Date(Date.now() - 48 * 3_600_000).toISOString(),
        title: "Prior thesis",
        inputDigest: repeat.inputDigest,
        cooldownUntil: null,
        walletTargets: [],
        decisionSnapshot: buildHolderResearchDecisionSnapshot(repeat),
      };
      repeat.meaningfulDeltaReasons = [];
      const selected = selectHolderResearchCandidates(
        [repeat, fresh],
        p,
      ).selected;
      assert.equal(selected[0]?.key, fresh.key);
      assert.ok(selected.some((item) => item.key === repeat.key));
      const freshSecond = sharpMinorityCandidate(p, {
        marketId: "polymarket:fresh-second",
      });
      freshSecond.score = 0.65;
      const otherBucketRepeat = { ...repeat, bucket: "sharp_side" as const };
      const acrossQuotas = selectHolderResearchCandidates(
        [otherBucketRepeat, fresh, freshSecond],
        {
          ...p,
          maxAgentCallsPerRun: 2,
          quotaSharpMinority: 1,
          quotaSharpSide: 1,
        },
      ).selected;
      assert.deepEqual(
        acrossQuotas.map((item) => item.key),
        [fresh.key, freshSecond.key],
      );
      repeat.cooldownUntil = new Date(Date.now() + 3_600_000).toISOString();
      assert.ok(
        !selectHolderResearchCandidates([repeat, fresh], p).selected.some(
          (item) => item.key === repeat.key,
        ),
      );
      repeat.cooldownUntil = null;
      repeat.market.closeTime = new Date(
        Date.now() + 98 * 24 * 3_600_000,
      ).toISOString();
      const horizonPolicy = { ...p, maxPublishHorizonHours: 720 };
      assert.ok(
        selectHolderResearchJevShortlist({
          candidates: [repeat],
          baseline: [],
          policy: horizonPolicy,
        }).some((item) => item.key === repeat.key),
      );
    },
  },
  {
    name: "decision cache suppresses skip/context before cooldown and bypasses on delta or force",
    run: () => {
      const p = policy({
        skipCooldownHours: 12,
        contextCooldownHours: 6,
        forceRecheckAfterHours: 48,
      });
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);
      const checkedAt = new Date("2026-01-01T00:00:00.000Z");
      const cachedSkip = buildHolderResearchDecisionCacheRecord({
        candidate,
        output: { status: "SKIP", rationale: "Weak evidence." },
        model: p.model,
        policy: p,
        now: checkedAt,
      });
      const beforeCooldown = evaluateHolderResearchDecisionCache({
        candidate,
        cachedDecision: cachedSkip,
        policy: p,
        now: new Date("2026-01-01T01:00:00.000Z"),
      });
      assert.equal(beforeCooldown.action, "skip");
      assert.equal(beforeCooldown.reason, "decision_cache");

      for (const change of [
        { model: "openai/gpt-5.6-sol" },
        { reasoningEffort: "low" as const },
        { triageModel: "openai/gpt-5.6-luna" },
        { triageReasoningEffort: "medium" as const },
        { maxPublishHorizonHours: 1440 },
        { maxPublishHorizonHoursByCategory: { politics_geo: 1440 } },
        { selectionClusterBonus: 0.18 },
        { eventPublicationHistoryEnabled: false },
      ]) {
        const changed = evaluateHolderResearchDecisionCache({
          candidate,
          cachedDecision: cachedSkip,
          policy: { ...p, ...change },
          now: new Date("2026-01-01T01:00:00.000Z"),
        });
        assert.equal(changed.reason, "force_recheck");
        assert.deepEqual(changed.meaningfulDeltaReasons, []);
        const published = evaluateHolderResearchDecisionCache({
          candidate,
          cachedDecision: { ...cachedSkip, status: "PUBLISH" },
          policy: { ...p, ...change },
          now: new Date("2026-01-01T01:00:00.000Z"),
        });
        assert.equal(published.action, "analyze");
        assert.equal(published.reason, "no_cache");
        assert.equal(published.cachedDecision, null);
      }
      const currentSignature = cachedSkip.modelConfigSignature;
      assert.ok(currentSignature);
      const oldContract = {
        ...cachedSkip,
        modelConfigSignature: currentSignature.replace(
          "holder_decision_contract_v10",
          "holder_decision_contract_v8",
        ),
      };
      assert.equal(
        evaluateHolderResearchDecisionCache({
          candidate,
          cachedDecision: oldContract,
          policy: p,
          now: new Date("2026-01-01T01:00:00.000Z"),
        }).reason,
        "force_recheck",
      );
      assert.equal(
        evaluateHolderResearchDecisionCache({
          candidate,
          cachedDecision: { ...oldContract, status: "PUBLISH" },
          policy: p,
          now: new Date("2026-01-01T01:00:00.000Z"),
        }).action,
        "analyze",
      );
      const legacyCache = { ...cachedSkip, model: "openai/gpt-5.5" };
      delete legacyCache.modelConfigSignature;
      assert.equal(
        evaluateHolderResearchDecisionCache({
          candidate,
          cachedDecision: legacyCache,
          policy: p,
          now: new Date("2026-01-01T01:00:00.000Z"),
        }).action,
        "analyze",
      );
      assert.equal(
        evaluateHolderResearchDecisionCache({
          candidate,
          cachedDecision: legacyCache,
          policy: {
            ...p,
            model: "openai/gpt-5.5",
            triageModel: "openai/gpt-5.4-mini",
            reasoningEffort: null,
            triageReasoningEffort: null,
          },
          now: new Date("2026-01-01T01:00:00.000Z"),
        }).action,
        "skip",
      );

      const movedCandidate = {
        ...candidate,
        market: { ...candidate.market, yesProbability: 0.61 },
      };
      const delta = evaluateHolderResearchDecisionCache({
        candidate: movedCandidate,
        cachedDecision: cachedSkip,
        policy: p,
        now: new Date("2026-01-01T01:00:00.000Z"),
      });
      assert.equal(delta.action, "analyze");
      assert.equal(delta.reason, "meaningful_delta");
      assert.deepEqual(delta.meaningfulDeltaReasons, ["odds_move"]);

      const forced = evaluateHolderResearchDecisionCache({
        candidate,
        cachedDecision: cachedSkip,
        policy: p,
        now: new Date("2026-01-03T01:00:00.000Z"),
      });
      assert.equal(forced.action, "analyze");
      assert.equal(forced.reason, "force_recheck");

      const cachedContext = buildHolderResearchDecisionCacheRecord({
        candidate,
        output: { status: "CONTEXT", rationale: "Useful context only." },
        model: p.model,
        policy: p,
        now: checkedAt,
      });
      const contextBeforeCooldown = evaluateHolderResearchDecisionCache({
        candidate,
        cachedDecision: cachedContext,
        policy: p,
        now: new Date("2026-01-01T01:00:00.000Z"),
      });
      assert.equal(contextBeforeCooldown.action, "skip");
      assert.equal(contextBeforeCooldown.cachedStatus, "CONTEXT");
    },
  },
  {
    name: "public chronology and observed quantity changes reopen editorial cache without USD repricing",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);
      const before = {
        walletId: "comparison-holder",
        side: "YES" as const,
        positionShares: 1000000,
        currentPrice: 0.15,
        observedAt: "2026-01-01T00:00:00Z",
        strong: true,
      };
      candidate.publicationHistory = { status: "ok", items: [] };
      candidate.comparisonPositions = [before];
      const cached = buildHolderResearchDecisionCacheRecord({
        candidate,
        output: { status: "CONTEXT", rationale: "No verified change" },
        model: p.model,
        policy: p,
        now: new Date("2026-01-01T00:30:00Z"),
      });
      const evaluate = () =>
        evaluateHolderResearchDecisionCache({
          candidate,
          cachedDecision: cached,
          policy: p,
          now: new Date("2026-01-01T01:30:00Z"),
        });
      candidate.comparisonPositions = [
        {
          ...before,
          positionShares: 1250000,
          currentPrice: 0.12,
          observedAt: "2026-01-01T01:00:00Z",
        },
      ];
      assert.ok(
        evaluate().meaningfulDeltaReasons.includes(
          "holder_quantity_changed:YES",
        ),
      );
      candidate.comparisonPositions = [
        {
          ...before,
          positionShares: 1250000,
          currentPrice: 0.12,
          observedAt: "2026-01-01T00:20:00Z",
        },
      ];
      assert.ok(
        evaluate().meaningfulDeltaReasons.includes(
          "holder_quantity_changed:YES",
        ),
      ); // delayed ingestion predates cache write
      candidate.comparisonPositions = [
        { ...before, currentPrice: 0.12, observedAt: "2026-01-01T01:00:00Z" },
      ];
      assert.equal(evaluate().action, "skip");
      candidate.comparisonPositions = [
        {
          ...before,
          positionShares: 0,
          strong: false,
          observedAt: "2026-01-01T01:00:00Z",
        },
      ];
      assert.ok(
        evaluate().meaningfulDeltaReasons.includes(
          "holder_quantity_changed:YES",
        ),
      );
      candidate.comparisonPositions = [];
      assert.equal(evaluate().action, "skip");
      candidate.publicationHistory.items = [
        { noteId: "new-public-note" } as never,
      ];
      assert.ok(
        evaluate().meaningfulDeltaReasons.includes("public_baseline_changed"),
      );
    },
  },
  {
    name: "comparison snapshots stay bounded and optional quantity failure preserves usable history",
    run: async () => {
      const p = policy();
      const candidate = sharpMinorityCandidate(p);
      const makePrior = (
        walletId: string,
        strong: boolean,
        positionShares = 100000,
      ) => ({
        walletId,
        side: "NO",
        strong,
        positionShares,
        currentPrice: 0.5,
        observedAt: "2026-01-01",
      });
      let keys: Array<{ wallet_id: string }> = [];
      const db = {
        query: async (sql: string, params: unknown[]) => {
          if (sql.includes("from unnest"))
            return {
              rows: [
                {
                  marketId: candidate.market.marketId,
                  noteId: "public",
                  side: "YES",
                  decisionSnapshot: {
                    publicComparisonPositions: [
                      makePrior("prior-strong", true),
                      makePrior("older-exited", false, 0),
                      makePrior("older-weak", false),
                    ],
                  },
                },
              ],
            };
          keys = JSON.parse(String(params[0]));
          throw Error("quantity_lookup_unavailable");
        },
      } as unknown as import("pg").PoolClient;
      await assert.rejects(
        enrichHolderPublicComparison(db, [candidate], p),
        /quantity_lookup_unavailable/,
      );
      assert.equal(candidate.publicationHistory?.status, "ok");
      assert.equal(candidate.comparisonPositionsUnavailable, true);
      assert.ok(keys.some((key) => key.wallet_id === "prior-strong"));
      assert.ok(!keys.some((key) => key.wallet_id.startsWith("older-")));
      let writes = 0;
      await maybeWriteDecisionCache({
        redis: {
          get: async () => null,
          set: async () => {
            writes++;
            return "OK";
          },
        },
        policy: { ...p, decisionCacheEnabled: true, dryRun: false },
        callModel: true,
        candidate,
        output: { status: "CONTEXT", rationale: "No quantity available" },
        decisionCache: {
          enabled: true,
          status: "ok",
          checked: 0,
          skipped: 0,
          rechecked: 0,
          written: 0,
          errors: 0,
          dryRun: false,
        },
      });
      assert.equal(writes, 0);
    },
  },
  {
    name: "decision cache does not recheck non-actionable candidates from generic flow alone",
    run: () => {
      const p = policy({
        skipCooldownHours: 12,
        forceRecheckAfterHours: 48,
      });
      const previous = buildHolderResearchCandidatesFromMarket(
        market({
          recentActivityUsd: p.minRecentActivityUsd,
          recentActivityAt: "2026-01-01T00:00:00.000Z",
        }),
        p,
      ).find((item) => item.bucket === "recent_flow");
      assert.ok(previous);
      const cachedSkip = buildHolderResearchDecisionCacheRecord({
        candidate: previous,
        output: { status: "SKIP", rationale: "Support context only." },
        model: p.model,
        policy: p,
        now: new Date("2026-01-01T00:30:00.000Z"),
      });
      const current = {
        ...previous,
        market: {
          ...previous.market,
          recentActivityUsd: p.minRecentActivityUsd * 2,
          recentActivityAt: "2026-01-01T02:00:00.000Z",
        },
      };
      const evaluation = evaluateHolderResearchDecisionCache({
        candidate: current,
        cachedDecision: cachedSkip,
        policy: p,
        now: new Date("2026-01-01T02:10:00.000Z"),
      });
      assert.equal(evaluation.action, "skip");
      assert.equal(evaluation.reason, "decision_cache");
      assert.deepEqual(evaluation.meaningfulDeltaReasons, []);
    },
  },
  {
    name: "market flow and related positions alone do not prove a publishable holder update",
    run: () => {
      const p = policy({ contextCooldownHours: 6 });
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);
      const checkedAt = new Date("2026-01-01T00:30:00.000Z");
      const previousSnapshot = buildHolderResearchDecisionSnapshot(candidate);
      const relatedPosition = {
        marketId: "polymarket:related",
        marketTitle: "Related market",
        eventTitle: "Related event",
        side: "YES" as const,
        positionUsd: p.minHolderPositionUsd * 2,
        yesProbability: 0.4,
        snapshotAt: "2026-01-01T02:00:00.000Z",
      };
      const current = {
        ...candidate,
        market: {
          ...candidate.market,
          recentActivityUsd: p.minRecentActivityUsd * 2,
          recentActivityAt: "2026-01-01T02:00:00.000Z",
          holders: candidate.market.holders.map((entry) => ({
            ...entry,
            relatedOpenPositions: [relatedPosition],
          })),
        },
      };
      assert.deepEqual(
        diffHolderResearchDecisionSnapshots(
          previousSnapshot,
          buildHolderResearchDecisionSnapshot(current),
          p,
          checkedAt.toISOString(),
        ),
        ["fresh_flow", "related_position_changed"],
      );
      const cachedContext = buildHolderResearchDecisionCacheRecord({
        candidate,
        output: { status: "CONTEXT", rationale: "No new holder action." },
        model: p.model,
        policy: p,
        now: checkedAt,
      });
      const evaluation = evaluateHolderResearchDecisionCache({
        candidate: current,
        cachedDecision: cachedContext,
        policy: p,
        now: new Date("2026-01-01T02:10:00.000Z"),
      });
      assert.equal(evaluation.action, "skip");
      assert.deepEqual(evaluation.meaningfulDeltaReasons, []);

      const withPreviousNote = {
        ...current,
        market: {
          ...current.market,
          previousNote: {
            noteId: "00000000-0000-4000-8000-000000000001",
            createdAt: checkedAt.toISOString(),
            title: "Existing holder signal",
            inputDigest: null,
            cooldownUntil: null,
            decisionSnapshot: previousSnapshot,
            walletTargets: [],
          },
        },
      };
      const [cooled] = applyHolderResearchCooldowns([withPreviousNote], p);
      assert.ok(cooled);
      assert.deepEqual(cooled.meaningfulDeltaReasons, []);
      assert.ok(isUnchangedHolderResearchPublication(cooled));
      const siblingPair = ["first", "second"].map((marketId) =>
        sharpMinorityCandidate(p, { marketId, eventId: "fresh-event" }),
      );
      assert.deepEqual(
        planHolderResearchBallot([...siblingPair, cooled], [], {
          ...p,
          maxCandidatesPerRun: 2,
          selectionEventDiversityEnabled: true,
        }).baseline,
        siblingPair,
      );
      const withReduction = {
        ...withPreviousNote,
        market: {
          ...withPreviousNote.market,
          holders: withPreviousNote.market.holders.map((h) =>
            h.side === withPreviousNote.side
              ? {
                  ...h,
                  discoveryActivity: {
                    action: "SELL" as const,
                    usd: 50_000,
                    at: new Date(checkedAt.getTime() + 3_600_000).toISOString(),
                    lastSeen: new Date(
                      checkedAt.getTime() + 7_200_000,
                    ).toISOString(),
                  },
                }
              : h,
          ),
        },
      };
      assert.equal(
        isUnchangedHolderResearchPublication(
          fixtureValue(applyHolderResearchCooldowns([withReduction], p)[0]),
        ),
        false,
      );
      assert.equal(
        selectHolderResearchCandidates([cooled], p).selected.length,
        1,
      );

      const priceMoved = {
        ...current,
        market: { ...current.market, yesProbability: 0.61 },
      };
      const materialEvaluation = evaluateHolderResearchDecisionCache({
        candidate: priceMoved,
        cachedDecision: cachedContext,
        policy: p,
        now: new Date("2026-01-01T02:10:00.000Z"),
      });
      assert.equal(materialEvaluation.reason, "meaningful_delta");
      assert.deepEqual(materialEvaluation.meaningfulDeltaReasons, [
        "odds_move",
      ]);
    },
  },
  {
    name: "holder research wallet targets come from selected holder evidence",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          sides: {
            YES: side("YES", {
              usd: 32_000,
              wallets: 2,
              sharpHolders: 1,
              sharpUsd: 10_000,
              bestEdge: 0.16,
              bestZScore: 2.1,
              bestSampleCount: 24,
              bestResolvedStakeUsd: 6_000,
              bestTrades30d: 18,
            }),
            NO: side("NO", { usd: 120_000, wallets: 5 }),
          },
          holders: [
            holder("YES", {
              walletId: "00000000-0000-4000-8000-000000000011",
              positionUsd: 12_345,
              openPnlUsd: -123,
            }),
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000012",
              positionUsd: 54_321,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);

      const targets = buildHolderResearchWalletTargets(candidate, [
        "market:polymarket:test-market",
        "holder:00000000-0000-4000-8000-000000000011:YES",
      ]);
      assert.equal(targets.length, 1);
      assert.equal(
        targets[0]?.walletId,
        "00000000-0000-4000-8000-000000000011",
      );
      assert.equal(targets[0]?.rank, 10);
      assert.equal(targets[0]?.meta.side, "YES");
      assert.equal(targets[0]?.meta.positionUsd, 12_345);
      assert.equal(targets[0]?.meta.openPnlUsd, -123);
    },
  },
  {
    name: "holder research wallet targets fall back to strongest candidate holder",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          sides: {
            YES: side("YES", {
              usd: 32_000,
              wallets: 2,
              sharpHolders: 1,
              sharpUsd: 12_000,
              bestEdge: 0.18,
              bestZScore: 2.2,
              bestSampleCount: 24,
              bestResolvedStakeUsd: 6_000,
              bestTrades30d: 18,
            }),
            NO: side("NO", { usd: 120_000, wallets: 5 }),
          },
          holders: [
            holder("YES", {
              walletId: "00000000-0000-4000-8000-000000000021",
              positionUsd: 12_000,
            }),
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000022",
              positionUsd: 60_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);

      const targets = buildHolderResearchWalletTargets(candidate, [
        "market:polymarket:test-market",
      ]);
      assert.equal(targets.length, 1);
      assert.equal(
        targets[0]?.walletId,
        "00000000-0000-4000-8000-000000000021",
      );
      assert.equal(targets[0]?.meta.side, "YES");
    },
  },
  {
    name: "holder research follow-up reuses previous note holder target",
    run: () => {
      const p = policy();
      const yesWalletId = "00000000-0000-4000-8000-000000000031";
      const noWalletId = "00000000-0000-4000-8000-000000000032";
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          holders: [
            holder("YES", {
              walletId: yesWalletId,
              positionUsd: 13_000,
            }),
            holder("NO", {
              walletId: noWalletId,
              positionUsd: 35_000_000,
            }),
          ],
          previousNote: {
            cooldownUntil: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            inputDigest: "previous",
            noteId: "00000000-0000-4000-8000-000000000099",
            title: "Previous YES holder note",
            walletTargets: [{ side: "YES", walletId: yesWalletId }],
          },
        }),
        p,
      ).find((item) => item.bucket === "followup_existing");
      assert.ok(candidate);

      const targets = buildHolderResearchWalletTargets(candidate, [
        "note:00000000-0000-4000-8000-000000000099",
      ]);
      assert.equal(targets.length, 1);
      assert.equal(targets[0]?.walletId, yesWalletId);
      assert.equal(targets[0]?.meta.side, "YES");
    },
  },
  {
    name: "holder research follow-up does not fall back to unrelated largest holder",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          holders: [
            holder("YES", {
              walletId: "00000000-0000-4000-8000-000000000041",
              positionUsd: 13_000,
            }),
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000042",
              positionUsd: 35_000_000,
            }),
          ],
          previousNote: {
            cooldownUntil: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            inputDigest: "previous",
            noteId: "00000000-0000-4000-8000-000000000098",
            title: "Previous note without holder target",
            walletTargets: [],
          },
        }),
        p,
      ).find((item) => item.bucket === "followup_existing");
      assert.ok(candidate);

      const targets = buildHolderResearchWalletTargets(candidate, [
        "note:00000000-0000-4000-8000-000000000098",
      ]);
      assert.equal(targets.length, 0);
    },
  },
  {
    name: "holder research quality gate keeps directional sharp signals publishable",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(candidate);

      const output = publishOutput(candidate);
      const gated = applyHolderResearchPublishQualityGate({
        candidate,
        output,
        policy: p,
      });
      assert.equal(gated.status, "PUBLISH");
    },
  },
  {
    name: "adverse price and public explanation inform but do not veto a holder forecast",
    run: () => {
      const p = policy();
      const candidate = sharpMinorityCandidate(p, {
        marketMovementContext: {
          ...market().marketMovementContext,
          yesProbabilityNow: 0.55,
          yesDeltaProbability24h: 0.1,
        },
      });
      assert.equal(
        buildHolderResearchQualityAssessment(candidate, p).priceContext,
        "against_signal",
      );
      const output = publishOutput(candidate, {
        public_context_risk: "fully_explains_move",
      });
      const gated = applyHolderResearchPublishQualityGate({
        candidate,
        output,
        policy: p,
      });
      assert.equal(gated.status, "PUBLISH");
      assert.equal(gated, output);

      const unpublished = buildHolderResearchDecisionCacheRecord({
        candidate,
        output: { status: "PUBLISH", rationale: "Unpublished model verdict." },
        model: p.model,
        policy: p,
        now: new Date(),
      });
      const evaluation = evaluateHolderResearchDecisionCache({
        candidate,
        cachedDecision: unpublished,
        policy: p,
      });
      assert.equal(evaluation.action, "analyze");
      assert.equal(evaluation.cachedDecision, null);
    },
  },
  {
    name: "unpublished Iran-style PUBLISH cache cannot create an adverse-price veto",
    run: () => {
      const p = policy();
      const quoteAt = new Date().toISOString();
      const current = sharpMinorityCandidate(p, {
        marketId: "polymarket:iran-fixture",
        marketTitle: "Will a deal with Iran happen?",
        yesProbability: 0.095,
        marketMovementContext: {
          ...market().marketMovementContext,
          yesProbabilityNow: 0.095,
          yesDeltaProbability24h: 0.0225,
        },
        sides: {
          YES: side("YES", {
            usd: 32_000,
            wallets: 1,
            sharpHolders: 1,
            sharpUsd: 10_000,
            bestEdge: 0.16,
            bestZScore: 2.1,
            bestSampleCount: 24,
            bestResolvedStakeUsd: 6_000,
            bestTrades30d: 18,
          }),
          NO: side("NO", { usd: 120_000, wallets: 5 }),
        },
        holders: [holder("YES")],
        livePriceCheck: {
          blockersBySide: { YES: [], NO: [] },
          checkedAt: quoteAt,
          fresh: true,
          sideBuyPrices: { YES: 0.1, NO: 0.91 },
          tokenIds: ["yes-token", "no-token"],
          tops: {
            YES: { ask: 0.1, asOf: quoteAt, bid: 0.09, tokenId: "yes-token" },
            NO: { ask: 0.91, asOf: quoteAt, bid: 0.9, tokenId: "no-token" },
          },
          yesProbability: 0.095,
        },
      });
      const cachedUnpublished = buildHolderResearchDecisionCacheRecord({
        candidate: {
          ...current,
          market: { ...current.market, yesProbability: 0.175 },
        },
        output: { status: "PUBLISH", rationale: "Not committed to the DB." },
        model: p.model,
        policy: p,
      });
      const evaluation = evaluateHolderResearchDecisionCache({
        candidate: current,
        cachedDecision: cachedUnpublished,
        policy: p,
      });
      assert.equal(evaluation.action, "analyze");
      assert.equal(evaluation.cachedDecision, null);
      const candidate = applyHolderResearchPreviousDecisionContext(
        current,
        evaluation,
      );
      assert.equal(candidate, current);
      assert.equal(
        buildHolderResearchQualityAssessment(candidate, p).priceContext,
        "flat",
      );
      assert.equal(
        applyHolderResearchPublishQualityGate({
          candidate,
          output: publishOutput(candidate),
          policy: p,
        }).status,
        "PUBLISH",
      );
    },
  },
  {
    name: "relative sports positions need the exact unopposed mover and live shares at publication",
    run: async () => {
      const p = policy({
        singleGameSportsClusterOnly: true,
        singleGameSportsStrictMode: true,
        preTriageActionabilityEnabled: true,
      });
      const now = new Date(),
        at = now.toISOString(),
        prior = new Date(+now - 3600000).toISOString();
      const mover = holder("NO", {
        positionUsd: 10000,
        positionShares: 20000,
        positionSnapshotAt: at,
        livePositionConfirmedAt: at,
        confirmedSportsBuyAt: prior,
        resolvedStakeUsd30d: 240000,
        marketSegmentMetrics30d: {
          walletId: holder("NO").walletId,
          marketType: "single_game_sports",
          marketSegment: "sports_basketball_game",
          period: "30d",
          asOf: at,
          tradesCount: 12,
          volumeUsd: null,
          pnlUsd: 6408,
          roi: null,
          winRate: null,
          resolvedEdgeSampleCount: 11,
          resolvedActualWinRate: null,
          resolvedExpectedWinRate: null,
          resolvedWinRateEdge: 0.179,
          resolvedEdgeZScore: 1.27,
          resolvedBrierScore: null,
          resolvedStakeWeightedEdge: null,
          resolvedStakeUsd: 21826,
          lastTradeAt: null,
          approximate: true,
          unmarkedOpenLegCount: 0,
        },
        discoveryActivity: {
          action: "BUY",
          at: prior,
          lastSeen: null,
          deltaShares: 20000,
          usd: 10000,
        },
      });
      const m = market({
        category: "Sports",
        seriesKey: "nba",
        eventTitle: "Wolves vs. Celtics",
        marketTitle: "Celtics",
        holders: [mover],
        livePriceCheck: {
          fresh: true,
          checkedAt: at,
          yesProbability: 0.5,
          blockersBySide: { YES: [], NO: [] },
          sideBuyPrices: { YES: 0.51, NO: 0.5 },
          tokenIds: ["yes", "no"],
          tops: {
            YES: { ask: 0.51, bid: 0.5, asOf: at, tokenId: "yes" },
            NO: { ask: 0.5, bid: 0.49, asOf: at, tokenId: "no" },
          },
        },
      });
      const c = buildHolderResearchCandidatesFromMarket(m, p, now).find(
        (r) => r.bucket === "sharp_side" && r.side === "NO",
      );
      assert.ok(c);
      const citation = `holder:${mover.walletId}:NO`;
      const ids = [citation];
      const result = (
        candidate: Parameters<typeof publishOutput>[0],
        evidence_ids = ids,
      ) =>
        applyHolderResearchPublishQualityGate({
          candidate,
          policy: p,
          output: publishOutput(candidate, { evidence_ids }),
        }).status;
      const change = (v: Partial<HolderResearchHolder>) => ({
        ...c,
        market: { ...c.market, holders: [{ ...mover, ...v }] },
      });
      const { selected } = selectHolderResearchCandidates([c], p, now);
      assert.equal(selected.length, 1);
      assert.equal(result(c), "PUBLISH");
      const proof = sportsPositionProof(c, p, ids, now);
      assert.ok(proof);
      const nominated = (candidate: typeof c) =>
        recheckSportsSpecialist(
          {
            ...candidate,
            publicationHistory: { status: "ok", items: [] },
            researchOnly: "sports_lead",
            jevPreTriage: { model: "jev", selectedAt: at },
          },
          p,
          now,
        );
      assert.equal(nominated(c).researchOnly, undefined);
      assert.equal(
        nominated(change({ confirmedSportsBuyAt: null })).researchOnly,
        "sports_lead",
      );
      assert.equal(
        nominated(change({ positionShares: 1 })).researchOnly,
        "sports_lead",
      );
      assert.ok(mover.marketSegmentMetrics30d);
      for (const bad of [
        { walletId: "other" },
        { resolvedEdgeSampleCount: 3 },
        { pnlUsd: -8079 },
        { resolvedWinRateEdge: -0.055 },
      ]) {
        const failed = change({
          marketSegmentMetrics30d: {
            ...mover.marketSegmentMetrics30d,
            ...bad,
          },
        });
        assert.equal(result(failed), "CONTEXT");
        assert.equal(sportsReviewBlockedAfterRefresh(failed, p), true);
      }
      assert.equal(
        result(change({ marketSegmentMetrics30d: null })),
        "CONTEXT",
      );
      assert.equal(sportsSpecialistProof(c, p, ids), null);
      assert.equal(result(c, []), "CONTEXT");
      assert.equal(result(c, ["holder:wrong:NO"]), "CONTEXT");
      const old = new Date(+now - 25 * 3600000).toISOString();
      const move = mover.discoveryActivity;
      assert.ok(move);
      for (const v of [
        { pnl30dUsd: 0 },
        { mmSuspected: true },
        { resolvedStakeUsd30d: 240001 },
        { resolvedStakeUsd30d: null },
        { resolvedEdgeZScore30d: 0 },
        { confirmedSportsBuyAt: null },
        { confirmedSportsBuyAt: at },
        { livePositionConfirmedAt: null },
        { positionShares: 0 },
        { positionShares: null },
        { positionSnapshotAt: prior },
        { discoveryActivity: { ...move, at: old } },
        { discoveryActivity: { ...move, action: "SELL" as const } },
        { discoveryActivity: { ...move, deltaShares: 0 } },
        { discoveryActivity: undefined },
      ])
        assert.equal(result(change(v)), "CONTEXT", JSON.stringify(v));
      // BUY 10k -> 30k. A SELL back to 20k may arrive before or after
      // comparison. A newer mark with unchanged shares is still valid.
      for (const comparisonUpdated of [false, true]) {
        for (const shares of [20000, 30000]) {
          const before = change({
            positionUsd: 15000,
            positionShares: null,
            positionSnapshotAt: null,
            livePositionConfirmedAt: null,
            confirmedSportsBuyAt: null,
            discoveryActivity: { ...move, deltaShares: 10000 },
          });
          const key = {
            wallet_id: mover.walletId,
            venue: m.venue,
            market_id: m.marketId,
            outcome_side: mover.side,
          };
          const db = {
            query: async (sql: string, params: unknown[]) => {
              if (sql.includes("requested_position.*")) {
                return {
                  rows:
                    params[1] === prior
                      ? [
                          {
                            ...key,
                            shares: "30000",
                            price: "0.5",
                            snapshot_at: prior,
                          },
                        ]
                      : [],
                };
              }
              return {
                rows: sql.includes("from wallet_position_snapshots ws")
                  ? [
                      {
                        ...key,
                        shares: String(shares),
                        size_usd: String(shares * 0.51),
                        price: "0.51",
                        snapshot_at: now,
                        metadata: null,
                        best_bid: "0.50",
                        best_ask: "0.51",
                        last_price: "0.51",
                        resolved_outcome: null,
                        resolved_outcome_pct: null,
                      },
                    ]
                  : [],
              };
            },
          } as unknown as import("pg").PoolClient;
          const [updated] = await enrichHolderResearchLivePositions(
            db,
            [
              {
                ...before,
                comparisonPositions: [
                  {
                    walletId: mover.walletId,
                    side: mover.side,
                    positionShares: comparisonUpdated ? shares : 30000,
                    observedAt: comparisonUpdated ? at : prior,
                    currentPrice: 0.5,
                    strong: true,
                  },
                ],
              },
            ],
            p,
          );
          assert.ok(updated);
          assert.equal(
            sportsReviewBlockedAfterRefresh(updated, p),
            shares !== 30000,
          );
          assert.equal(
            result(updated),
            shares === 30000 ? "PUBLISH" : "CONTEXT",
          );
          // Below the source's mean size at discovery; while Jev works the
          // same shares reprice above it. A sale in between must still fail.
          const smaller = change({
            ...before.market.holders[0],
            positionUsd: 9900,
          });
          smaller.discovery = holderDiscovery(smaller, p);
          const [soft] = selectHolderResearchJevShortlist({
            candidates: [smaller],
            baseline: [],
            policy: p,
            now,
          });
          assert.equal(soft?.researchOnly, "sports_lead");
          assert.ok(soft);
          const [confirmed] = await enrichHolderResearchLivePositions(
            db,
            [
              {
                ...soft,
                jevPreTriage: { model: "jev", selectedAt: at },
                publicationHistory: { status: "ok", items: [] },
              },
            ],
            p,
          );
          assert.ok(confirmed);
          const reviewed = recheckSportsSpecialist(confirmed, p, now);
          assert.equal(
            reviewed.researchOnly,
            shares === 30000 ? undefined : "sports_lead",
          );
          assert.equal(
            result(reviewed),
            shares === 30000 ? "PUBLISH" : "CONTEXT",
          );
        }
      }
      for (const candidate of [
        { ...c, researchOnly: "sports_lead" as const },
        { ...c, comparisonPositionsUnavailable: true },
        { ...c, market: { ...m, livePriceCheck: null } },
        {
          ...c,
          market: {
            ...m,
            sides: { ...m.sides, YES: side("YES", { sharpHolders: 1 }) },
          },
        },
        {
          ...c,
          market: {
            ...m,
            holders: [mover, { ...mover, side: "YES" as const }],
          },
        },
      ])
        assert.equal(result(candidate), "CONTEXT");
      for (const v2 of [true, false]) {
        const pack = withHolderPublicComparison({}, c, p, v2) as {
          publicationPolicy: Record<string, unknown>;
        };
        assert.equal(pack.publicationPolicy.sportsPositionException, true);
        assert.equal(pack.publicationPolicy.sportsSpecialistException, false);
        const unconfirmed = change({ livePositionConfirmedAt: null });
        assert.equal(sportsReviewBlockedAfterRefresh(c, p), false);
        assert.equal(sportsReviewBlockedAfterRefresh(unconfirmed, p), true);
        const initial = withHolderPublicComparison(
          {},
          unconfirmed,
          p,
          v2,
          "triage",
        ) as typeof pack;
        const final = withHolderPublicComparison(
          {},
          unconfirmed,
          p,
          v2,
          "final",
        ) as typeof pack;
        assert.equal(initial.publicationPolicy.sportsPositionException, true);
        assert.equal(
          final.publicationPolicy.sportsPositionException,
          undefined,
        );
      }
      const pending = {
        policy: parseHolderPublicationPolicy(p),
        side: "NO" as const,
        history: { status: "ok" as const, items: [] },
        note: {
          marketSegment: proof.segment,
          holderActorMode: "single_holder",
          marketId: m.marketId,
          holderWalletId: mover.walletId,
          holderSide: "NO",
          createdAt: at,
          modelMeta: {},
          metrics: { sportsPositionV1: proof },
        } as unknown as Parameters<
          typeof validatePendingHolderPublication
        >[0]["note"],
      };
      assert.equal(validatePendingHolderPublication(pending).allowed, true);
      assert.equal(
        validatePendingHolderPublication({
          ...pending,
          policy: parseHolderPublicationPolicy({
            ...p,
            singleGameSportsMinEdge: 0.25,
          }),
        }).allowed,
        true,
      );
      for (const bad of [
        { side: "YES" },
        { kind: "specialist" },
        { walletId: "other" },
        { marketId: "other" },
        { segment: "sports_esports_game" },
        { activityAt: "invalid" },
      ]) {
        assert.equal(
          validatePendingHolderPublication({
            ...pending,
            note: {
              ...pending.note,
              metrics: { sportsPositionV1: { ...proof, ...bad } },
            },
          }).allowed,
          false,
        );
      }
      assert.equal(
        validatePendingHolderPublication({
          ...pending,
          policy: parseHolderPublicationPolicy({
            ...p,
            minHolderPositionUsd: 12000,
          }),
        }).allowed,
        false,
      );
    },
  },
  {
    name: "live sports selection and final gate admit only supported specialists",
    run: () => {
      const p = policy({
        singleGameSportsClusterOnly: true,
        singleGameSportsStrictMode: true,
        preTriageActionabilityEnabled: true,
      });
      const now = new Date();
      const quoteAt = now.toISOString();
      const base = market({
        category: "Sports",
        seriesKey: "nba",
        eventTitle: "Lakers vs. Warriors",
        marketTitle: "Lakers",
        livePriceCheck: {
          blockersBySide: { YES: [], NO: [] },
          checkedAt: quoteAt,
          fresh: true,
          sideBuyPrices: { YES: 0.55, NO: 0.46 },
          tokenIds: ["yes", "no"],
          tops: {
            YES: { ask: 0.55, asOf: quoteAt, bid: 0.53, tokenId: "yes" },
            NO: { ask: 0.46, asOf: quoteAt, bid: 0.44, tokenId: "no" },
          },
          yesProbability: 0.54,
        },
      });
      const segment = classifyMarketTaxonomy(base).marketSegment;
      const candidate = buildHolderResearchCandidatesFromMarket(
        {
          ...base,
          holders: [
            holder("NO", {
              positionUsd: 30_000,
              marketSegmentMetrics30d: {
                walletId: holder("NO").walletId,
                marketType: "single_game_sports",
                marketSegment: segment,
                period: "30d",
                asOf: quoteAt,
                tradesCount: 40,
                volumeUsd: null,
                pnlUsd: 1500,
                roi: null,
                winRate: null,
                resolvedEdgeSampleCount: 40,
                resolvedActualWinRate: null,
                resolvedExpectedWinRate: null,
                resolvedWinRateEdge: 0.2,
                resolvedEdgeZScore: 3,
                resolvedBrierScore: null,
                resolvedStakeWeightedEdge: null,
                resolvedStakeUsd: null,
                lastTradeAt: null,
                approximate: true,
                unmarkedOpenLegCount: 0,
              },
            }),
          ],
        },
        p,
      ).find((entry) => entry.bucket === "sharp_side");
      assert.ok(candidate);
      const livePriceCheck = candidate.market.livePriceCheck;
      assert.ok(livePriceCheck);
      const citedSpecialist = candidate.evidence.find(
        (entry) => entry.id === `holder:${holder("NO").walletId}:NO`,
      );
      assert.ok(citedSpecialist);
      assert.equal(missingSportsRecord(candidate, p), false);
      assert.equal(sportsRecordBlocker(candidate, p), null);
      assert.equal(
        sportsRecordBlocker(
          {
            ...candidate,
            market: {
              ...candidate.market,
              holders: candidate.market.holders.map((h) => ({
                ...h,
                marketSegmentMetrics30d: h.marketSegmentMetrics30d
                  ? { ...h.marketSegmentMetrics30d, resolvedEdgeSampleCount: 0 }
                  : null,
              })),
            },
          },
          p,
        ),
        "sports_sample_insufficient",
      );
      assert.equal(
        missingSportsRecord(
          {
            ...candidate,
            market: {
              ...candidate.market,
              holders: candidate.market.holders.map((h) => ({
                ...h,
                marketSegmentMetrics30d: null,
              })),
            },
          },
          p,
        ),
        true,
      );
      const lead: typeof candidate = {
        ...candidate,
        researchOnly: "sports_lead",
        jevPreTriage: { selectedAt: quoteAt, model: "jev" },
        publicationHistory: { status: "ok", items: [] },
        liveQuantitiesComplete: true,
        market: {
          ...candidate.market,
          holders: candidate.market.holders.map((h) => ({
            ...h,
            positionShares: 60000,
            livePositionConfirmedAt: quoteAt,
            positionSnapshotAt: quoteAt,
          })),
        },
      };
      assert.equal(
        recheckSportsSpecialist(lead, p, now).researchOnly,
        undefined,
      );
      for (const invalid of [
        { ...lead, jevPreTriage: undefined },
        { ...lead, comparisonPositionsUnavailable: true },
        { ...lead, lostDirectionalSupport: true },
        {
          ...lead,
          market: { ...lead.market, smallExposureDiscoveryOnly: true },
        },
        { ...lead, market: { ...lead.market, livePriceCheck: null } },
        {
          ...lead,
          market: {
            ...lead.market,
            holders: lead.market.holders.map((h) => ({
              ...h,
              livePositionConfirmedAt: null,
            })),
          },
        },
        {
          ...lead,
          market: {
            ...lead.market,
            holders: lead.market.holders.map((h) => ({
              ...h,
              marketSegmentMetrics30d: null,
            })),
          },
        },
        {
          ...lead,
          comparisonPositions: [
            {
              walletId: holder("NO").walletId,
              side: "YES" as const,
              positionShares: 1,
              observedAt: quoteAt,
              currentPrice: 0.55,
              strong: false,
            },
          ],
        },
      ])
        assert.equal(
          recheckSportsSpecialist(invalid, p, now).researchOnly,
          "sports_lead",
        );
      assert.equal(sportsSpecialistProof(candidate, p, []), null);
      assert.deepEqual(
        sportsSpecialistProof(candidate, p, [citedSpecialist.id]),
        {
          version: 1,
          qualification: parseHolderPublicationPolicy({})
            .specialistQualification,
          walletId: holder("NO").walletId,
          segment,
          side: "NO",
          marketId: candidate.market.marketId,
        },
      );
      const delivery = {
        side: "NO" as const,
        history: { status: "ok" as const, items: [] },
        policy: parseHolderPublicationPolicy(p),
        note: {
          marketSegment: segment,
          holderActorMode: "single_holder",
          marketId: candidate.market.marketId,
          holderWalletId: holder("NO").walletId,
          holderSide: "NO",
          createdAt: quoteAt,
          modelMeta: {},
          metrics: {
            sportsSpecialistV1: sportsSpecialistProof(candidate, p, [
              citedSpecialist.id,
            ]),
          },
        } as unknown as Parameters<
          typeof validatePendingHolderPublication
        >[0]["note"],
      };
      assert.equal(validatePendingHolderPublication(delivery).allowed, true);
      assert.equal(
        sportsDeliveryBlocked(delivery.note, delivery.side, delivery.policy),
        false,
      );
      assert.equal(
        sportsDeliveryBlocked(
          { ...delivery.note, holderWalletId: "mismatch" },
          delivery.side,
          delivery.policy,
        ),
        true,
      );
      assert.equal(
        validatePendingHolderPublication({
          ...delivery,
          policy: parseHolderPublicationPolicy({
            ...p,
            singleGameSportsMinHolderUsd: 50000,
          }),
        }).allowed,
        false,
      );
      const miscMarket = {
        ...candidate.market,
        seriesKey: null,
        eventTitle: "Falcons vs. Lynx",
        marketTitle: "Falcons",
        holders: candidate.market.holders.map((entry) => ({
          ...entry,
          marketSegmentMetrics30d: entry.marketSegmentMetrics30d
            ? {
                ...entry.marketSegmentMetrics30d,
                marketSegment: "sports_other_game" as const,
              }
            : null,
        })),
      };
      assert.equal(
        classifyMarketTaxonomy(miscMarket).marketSegment,
        "sports_other_game",
      );
      assert.equal(
        selectHolderResearchCandidates(
          [{ ...candidate, market: miscMarket }],
          p,
          now,
        ).selected.length,
        0,
      );
      assert.deepEqual(
        selectHolderResearchCandidates([candidate], p, now).selected,
        [candidate],
      );
      assert.equal(
        applyHolderResearchPublishQualityGate({
          candidate,
          policy: p,
          output: publishOutput(candidate, {
            evidence_ids: [citedSpecialist.id],
          }),
        }).status,
        "PUBLISH",
      );
      for (const evidenceIds of [
        [],
        [`market:${candidate.market.marketId}`],
        [`holder:${holder("YES").walletId}:YES`],
      ]) {
        assert.equal(
          applyHolderResearchPublishQualityGate({
            candidate,
            policy: p,
            output: publishOutput(candidate, { evidence_ids: evidenceIds }),
          }).status,
          "CONTEXT",
        );
      }
      assert.equal(
        selectHolderResearchCandidates(
          [candidate],
          { ...p, minPublishEntryPrice: 0.5 },
          now,
        ).selected.length,
        0,
      );
      assert.equal(
        selectHolderResearchCandidates(
          [
            {
              ...candidate,
              market: {
                ...candidate.market,
                livePriceCheck: {
                  ...livePriceCheck,
                  blockersBySide: { YES: [], NO: ["live_price_stale"] },
                },
              },
            },
          ],
          p,
          now,
        ).selected.length,
        0,
      );
      assert.equal(
        selectHolderResearchCandidates(
          [
            {
              ...candidate,
              market: {
                ...candidate.market,
                holders: [holder("NO", { positionUsd: 30_000 })],
              },
            },
          ],
          p,
          now,
        ).selected.length,
        0,
      );
    },
  },
  {
    name: "scorecard separates confirmed outcomes, measured asks and event weighting",
    run: () => {
      const result = summarizeHolderScorecard([
        performanceItem({
          outcome: "correct",
          entryQuality: "quoted_ask",
          entryPrice: 0.5,
          eventId: "A",
        }),
        performanceItem({
          outcome: "wrong",
          entryQuality: "quoted_ask",
          entryPrice: 0.9,
          eventId: "A",
        }),
        performanceItem({
          outcome: "wrong",
          entryQuality: "quoted_ask",
          entryPrice: 0.9,
          eventId: "B",
        }),
        performanceItem({
          outcome: "correct",
          entryQuality: "legacy_display",
          entryPrice: 0.9,
        }),
        performanceItem({
          outcome: "open",
          entryQuality: "quoted_ask",
          entryPrice: 0.3,
        }),
      ]);
      assert.equal(result.measuredAtAsk, 3);
      assert.equal(result.wins, 2);
      assert.equal(result.losses, 2);
      assert.equal(result.unknownOrOpen, 1);
      assert.equal(result.eventWeightedRoi, -0.5);
      assert.ok(
        result.grossRoiAtAskPlusOneCent != null &&
          result.grossRoi != null &&
          result.grossRoiAtAskPlusOneCent < result.grossRoi,
      );
    },
  },
  {
    name: "holder research quality assessment classifies sports singles and contradicted credentials",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Sports",
          eventTitle: "Czechia vs. Mexico",
          marketTitle: "Mexico",
          closeTime: new Date(Date.now() + 3 * 3_600_000).toISOString(),
          holders: [
            holder("NO", {
              positionUsd: 32_000,
              pnl30dUsd: -25_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(candidate);

      const quality = buildHolderResearchQualityAssessment(candidate, p);
      assert.equal(quality.marketType, "single_game_sports");
      assert.equal(quality.credentialStrength, "contradicted");
      assert.equal(quality.actorStrength, "weak_single");
      assert.equal(quality.reasons.includes("negative_30d_pnl"), true);
      const strictPolicy = {
        ...p,
        singleGameSportsClusterOnly: true,
        qualityGateEnabled: false,
        preTriageActionabilityEnabled: false,
      };
      assert.ok(
        buildHolderResearchCandidateActionability(
          candidate,
          strictPolicy,
        ).likelyFinalGateBlockers.includes(
          "single_game_sports_cluster_required",
        ),
      );
      assert.equal(
        applyHolderResearchPublishQualityGate({
          candidate,
          output: publishOutput(candidate),
          policy: strictPolicy,
        }).status,
        "CONTEXT",
      );
    },
  },
  {
    name: "holder research quality assessment prioritizes explicit sports context",
    run: () => {
      const p = policy();
      const sportsSingle = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Sports",
          eventTitle: "Iran vs. Russia",
          marketTitle: "Iran",
          closeTime: new Date(Date.now() + 3 * 3_600_000).toISOString(),
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(sportsSingle);
      assert.equal(
        buildHolderResearchQualityAssessment(sportsSingle, p).marketType,
        "single_game_sports",
      );

      const sportsOutright = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Sports",
          eventTitle: "World Cup Winner",
          marketTitle: "Ukraine",
          closeTime: new Date(Date.now() + 120 * 24 * 3_600_000).toISOString(),
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(sportsOutright);
      assert.equal(
        buildHolderResearchQualityAssessment(sportsOutright, p).marketType,
        "sports_outright",
      );

      const geo = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Politics",
          eventTitle: "Strait of Hormuz traffic returns to normal",
          marketTitle: "By July 31?",
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(geo);
      assert.equal(
        buildHolderResearchQualityAssessment(geo, p).marketType,
        "politics_geo",
      );
    },
  },
  {
    name: "holder research quality blocks unsupported crypto single-holder opposed flow",
    run: () => {
      const p = policy({ preTriageActionabilityEnabled: true });
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Crypto",
          eventTitle: "Bitcoin above 120000",
          marketTitle: "Bitcoin above 120000 by Friday?",
          yesProbability: 0.42,
          sides: {
            YES: side("YES", {
              usd: 32_000,
              wallets: 1,
              sharpHolders: 1,
              sharpUsd: 32_000,
              bestEdge: 0.18,
              bestZScore: 2.4,
              bestSampleCount: 28,
              bestResolvedStakeUsd: 8_000,
              bestTrades30d: 18,
            }),
            NO: side("NO", { usd: 125_000, wallets: 3 }),
          },
          holders: [
            holder("YES", {
              positionUsd: 32_000,
              pnl30dUsd: 25_000,
              resolvedWinRateEdge30d: 0.18,
              resolvedEdgeZScore30d: 2.4,
              resolvedEdgeSampleCount30d: 28,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side" && item.side === "YES");
      assert.ok(candidate);

      const quality = buildHolderResearchQualityAssessment(candidate, p);
      assert.equal(quality.flowProfile, "raw_opposed");
      assert.equal(
        quality.riskTags.includes("unsupported_crypto_single"),
        true,
      );
      const actionability = buildHolderResearchCandidateActionability(
        candidate,
        p,
      );
      assert.equal(actionability.isPrimaryResearchCandidate, false);
      assert.equal(
        actionability.likelyFinalGateBlockers.includes(
          "unsupported_crypto_single",
        ),
        true,
      );
      const shortlist = () =>
        selectHolderResearchJevShortlist({
          candidates: [candidate],
          baseline: [],
          policy: p,
        });
      assert.equal(shortlist().length, 0);
      candidate.discovery = {
        freshSupport: true,
        unseen24h: false,
        increased: 1,
        reduced: 0,
        latestIncreaseAt: new Date().toISOString(),
        estimatedIncreaseUsd: 7000,
      };
      const lead = fixtureValue(shortlist()[0]);
      assert.equal(lead.researchOnly, "crypto_lead");
      assert.equal(
        applyHolderResearchPublishQualityGate({
          candidate: lead,
          policy: p,
          output: publishOutput(lead),
        }).status,
        "CONTEXT",
      );
    },
  },
  {
    name: "holder research quality allows crypto single-holder aligned aggregate support",
    run: () => {
      const p = policy({ preTriageActionabilityEnabled: true });
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Crypto",
          eventTitle: "Ethereum above 5000",
          marketTitle: "Ethereum above 5000 by Friday?",
          yesProbability: 0.48,
          sides: {
            YES: side("YES", {
              usd: 125_000,
              wallets: 3,
              sharpHolders: 1,
              sharpUsd: 32_000,
              bestEdge: 0.18,
              bestZScore: 2.4,
              bestSampleCount: 28,
              bestResolvedStakeUsd: 8_000,
              bestTrades30d: 18,
            }),
            NO: side("NO", { usd: 32_000, wallets: 2 }),
          },
          holders: [
            holder("YES", {
              positionUsd: 32_000,
              pnl30dUsd: 25_000,
              resolvedWinRateEdge30d: 0.18,
              resolvedEdgeZScore30d: 2.4,
              resolvedEdgeSampleCount30d: 28,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side" && item.side === "YES");
      assert.ok(candidate);

      const quality = buildHolderResearchQualityAssessment(candidate, p);
      assert.equal(quality.flowProfile, "aligned");
      assert.equal(
        quality.riskTags.includes("unsupported_crypto_single"),
        false,
      );
      const actionability = buildHolderResearchCandidateActionability(
        candidate,
        p,
      );
      assert.equal(actionability.isPrimaryResearchCandidate, true);
      assert.equal(actionability.likelyFinalGateBlockers.length, 0);
    },
  },
  {
    name: "holder research quality blocks negative-PnL sharp-minority single holder",
    run: () => {
      const p = policy({ preTriageActionabilityEnabled: true });
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          holders: [
            holder("NO", {
              positionUsd: 32_000,
              pnl30dUsd: -25_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);

      const quality = buildHolderResearchQualityAssessment(candidate, p);
      assert.equal(quality.credentialStrength, "contradicted");
      assert.equal(quality.riskTags.includes("negative_single_minority"), true);
      const actionability = buildHolderResearchCandidateActionability(
        candidate,
        p,
      );
      assert.equal(actionability.isPrimaryResearchCandidate, false);
      assert.equal(
        actionability.likelyFinalGateBlockers.includes(
          "negative_single_minority",
        ),
        true,
      );
    },
  },
  {
    name: "holder research quality tags mixed-flow clusters without blocking them",
    run: () => {
      const p = policy({ preTriageActionabilityEnabled: true });
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          sides: {
            YES: side("YES", {
              usd: 55_000,
              wallets: 2,
              sharpHolders: 2,
              sharpUsd: 55_000,
              bestEdge: 0.18,
              bestZScore: 2.4,
              bestSampleCount: 28,
              bestResolvedStakeUsd: 8_000,
              bestTrades30d: 18,
            }),
            NO: side("NO", { usd: 45_000, wallets: 3 }),
          },
          holders: [
            holder("YES", {
              walletId: "00000000-0000-4000-8000-000000000081",
              positionUsd: 30_000,
              pnl30dUsd: 12_000,
            }),
            holder("YES", {
              walletId: "00000000-0000-4000-8000-000000000082",
              positionUsd: 25_000,
              pnl30dUsd: 8_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side" && item.side === "YES");
      assert.ok(candidate);

      const quality = buildHolderResearchQualityAssessment(candidate, p);
      assert.equal(quality.actorStrength, "cluster");
      assert.equal(quality.flowProfile, "mixed");
      assert.equal(quality.riskTags.includes("mixed_flow"), true);
      const actionability = buildHolderResearchCandidateActionability(
        candidate,
        p,
      );
      assert.equal(actionability.isPrimaryResearchCandidate, true);
      assert.equal(actionability.likelyFinalGateBlockers.length, 0);
    },
  },
  {
    name: "holder research quality treats credential-weighted minority clusters as supported",
    run: () => {
      const p = policy({ preTriageActionabilityEnabled: true });
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          sides: {
            YES: side("YES", { usd: 140_000, wallets: 3 }),
            NO: side("NO", {
              usd: 45_000,
              wallets: 2,
              sharpHolders: 2,
              sharpUsd: 45_000,
              bestEdge: 0.18,
              bestZScore: 2.4,
              bestSampleCount: 28,
              bestResolvedStakeUsd: 8_000,
              bestTrades30d: 18,
            }),
          },
          holders: [
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000083",
              positionUsd: 25_000,
              pnl30dUsd: 12_000,
            }),
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000084",
              positionUsd: 20_000,
              pnl30dUsd: 8_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);

      const quality = buildHolderResearchQualityAssessment(candidate, p);
      assert.equal(quality.actorStrength, "cluster");
      assert.equal(quality.flowProfile, "credential_weighted_minority");
      assert.equal(
        quality.riskTags.includes("credential_weighted_minority"),
        true,
      );
      assert.equal(
        quality.riskTags.includes("unsupported_crypto_single"),
        false,
      );
      const actionability = buildHolderResearchCandidateActionability(
        candidate,
        p,
      );
      assert.equal(actionability.isPrimaryResearchCandidate, true);
      assert.equal(actionability.likelyFinalGateBlockers.length, 0);
    },
  },
  {
    name: "holder research quality tags same-wallet side repeats as risky",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          previousNote: previousNote([
            {
              walletId: "00000000-0000-0000-0000-000000000002",
              side: "NO",
            },
          ]),
        }),
        p,
      ).find((item) => item.bucket === "sharp_side" && item.side === "NO");
      assert.ok(candidate);

      const quality = buildHolderResearchQualityAssessment(candidate, p);
      assert.equal(quality.repeatProfile, "same_wallet_side");
      assert.equal(quality.riskTags.includes("same_wallet_side_repeat"), true);
      assert.equal(quality.riskTags.includes("risky_repeat"), true);
    },
  },
  {
    name: "holder research quality keeps independent persistence distinct from duplicate repeats",
    run: () => {
      const p = policy({ preTriageActionabilityEnabled: true });
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          previousNote: previousNote([
            {
              walletId: "00000000-0000-4000-8000-000000000099",
              side: "NO",
            },
          ]),
          sides: {
            YES: side("YES", { usd: 120_000, wallets: 4 }),
            NO: side("NO", {
              usd: 45_000,
              wallets: 2,
              sharpHolders: 2,
              sharpUsd: 45_000,
              bestEdge: 0.18,
              bestZScore: 2.4,
              bestSampleCount: 28,
              bestResolvedStakeUsd: 8_000,
              bestTrades30d: 18,
            }),
          },
          holders: [
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000085",
              positionUsd: 25_000,
              pnl30dUsd: 12_000,
            }),
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000086",
              positionUsd: 20_000,
              pnl30dUsd: 8_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side" && item.side === "NO");
      assert.ok(candidate);

      const quality = buildHolderResearchQualityAssessment(candidate, p);
      assert.equal(quality.repeatProfile, "independent_persistence");
      assert.equal(quality.riskTags.includes("independent_persistence"), true);
      assert.equal(quality.riskTags.includes("risky_repeat"), false);
      const actionability = buildHolderResearchCandidateActionability(
        candidate,
        p,
      );
      assert.equal(actionability.isPrimaryResearchCandidate, true);
    },
  },
  {
    name: "holder research quality gate downgrades weak sports singles",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Sports",
          eventTitle: "Morocco vs. Haiti",
          marketTitle: "Morocco",
          closeTime: new Date(Date.now() + 2 * 3_600_000).toISOString(),
          sides: {
            YES: side("YES", { usd: 80_000, wallets: 4 }),
            NO: side("NO", {
              usd: 35_000,
              wallets: 1,
              sharpHolders: 1,
              sharpUsd: 10_000,
              bestEdge: 0.1,
              bestZScore: 1.8,
              bestSampleCount: 12,
              bestResolvedStakeUsd: 2_000,
              bestTrades30d: 18,
            }),
          },
          holders: [
            holder("NO", {
              positionUsd: 10_000,
              pnl30dUsd: -500,
              winRate30d: 0.6,
              resolvedWinRateEdge30d: 0.1,
              resolvedEdgeSampleCount30d: 12,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(candidate);

      const gated = applyHolderResearchPublishQualityGate({
        candidate,
        output: publishOutput(candidate),
        policy: p,
      });
      assert.equal(gated.status, "CONTEXT");
      assert.match(gated.rationale, /Single-game sports/);
    },
  },
  {
    name: "holder research quality gate allows exceptional sports singles and clusters",
    run: () => {
      const p = policy();
      const exceptional = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Sports",
          eventTitle: "South Africa vs. Korea Republic",
          marketTitle: "Korea Republic",
          closeTime: new Date(Date.now() + 4 * 3_600_000).toISOString(),
          sides: {
            YES: side("YES", { usd: 350_000, wallets: 5 }),
            NO: side("NO", {
              usd: 230_000,
              wallets: 2,
              sharpHolders: 1,
              sharpUsd: 30_000,
              bestEdge: 0.19,
              bestZScore: 2.2,
              bestSampleCount: 22,
              bestResolvedStakeUsd: 6_000,
              bestTrades30d: 18,
            }),
          },
          holders: [
            holder("NO", {
              positionUsd: 30_000,
              pnl30dUsd: 310_000,
              winRate30d: 0.7,
              resolvedWinRateEdge30d: 0.19,
              resolvedEdgeSampleCount30d: 22,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(exceptional);
      assert.equal(
        applyHolderResearchPublishQualityGate({
          candidate: exceptional,
          output: publishOutput(exceptional),
          policy: p,
        }).status,
        "PUBLISH",
      );

      const cluster = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Sports",
          eventTitle: "Apogee Esports vs OG",
          marketTitle: "Match Winner",
          closeTime: new Date(Date.now() + 1 * 3_600_000).toISOString(),
          sides: {
            YES: side("YES", {
              usd: 50_000,
              wallets: 3,
              sharpHolders: 2,
              sharpUsd: 35_000,
              bestEdge: 0.18,
              bestZScore: 2.3,
              bestSampleCount: 40,
              bestResolvedStakeUsd: 8_000,
              bestTrades30d: 20,
            }),
            NO: side("NO", { usd: 48_000, wallets: 3 }),
          },
          holders: [
            holder("YES", {
              walletId: "00000000-0000-4000-8000-000000000071",
              positionUsd: 20_000,
              pnl30dUsd: 250_000,
            }),
            holder("YES", {
              walletId: "00000000-0000-4000-8000-000000000072",
              positionUsd: 15_000,
              pnl30dUsd: 150_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(cluster);
      assert.equal(
        applyHolderResearchPublishQualityGate({
          candidate: cluster,
          output: publishOutput(cluster),
          policy: p,
        }).status,
        "PUBLISH",
      );
    },
  },
  {
    name: "holder research quality gate downgrades same-event sports conflicts",
    run: () => {
      const p = policy();
      const first = buildHolderResearchCandidatesFromMarket(
        market({
          marketId: "polymarket:germany",
          eventId: "polymarket:ecuador-germany",
          category: "Sports",
          eventTitle: "Ecuador vs. Germany",
          marketTitle: "Germany",
          closeTime: new Date(Date.now() + 8 * 3_600_000).toISOString(),
          holders: [
            holder("NO", {
              positionUsd: 30_000,
              pnl30dUsd: 250_000,
              winRate30d: 0.7,
              resolvedWinRateEdge30d: 0.18,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      const second = buildHolderResearchCandidatesFromMarket(
        market({
          marketId: "polymarket:ecuador",
          eventId: "polymarket:ecuador-germany",
          category: "Sports",
          eventTitle: "Ecuador vs. Germany",
          marketTitle: "Ecuador",
          closeTime: new Date(Date.now() + 8 * 3_600_000).toISOString(),
          holders: [
            holder("NO", {
              positionUsd: 30_000,
              pnl30dUsd: 250_000,
              winRate30d: 0.7,
              resolvedWinRateEdge30d: 0.18,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(first);
      assert.ok(second);

      const gated = applyHolderResearchPublishQualityGate({
        candidate: first,
        output: publishOutput(first),
        policy: p,
        publishedRunDecisions: [
          {
            candidate: second,
            output: publishOutput(second),
          },
        ],
      });
      assert.equal(gated.status, "CONTEXT");
      assert.match(gated.rationale, /Same-event sports/);
    },
  },
  {
    name: "holder research quality gate does not downgrade non-conflicting same-event sports",
    run: () => {
      const p = policy();
      const first = buildHolderResearchCandidatesFromMarket(
        market({
          marketId: "polymarket:germany",
          eventId: "polymarket:ecuador-germany",
          category: "Sports",
          eventTitle: "Ecuador vs. Germany",
          marketTitle: "Germany",
          closeTime: new Date(Date.now() + 8 * 3_600_000).toISOString(),
          holders: [
            holder("NO", {
              positionUsd: 30_000,
              pnl30dUsd: 250_000,
              winRate30d: 0.7,
              resolvedWinRateEdge30d: 0.18,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      const second = buildHolderResearchCandidatesFromMarket(
        market({
          marketId: "polymarket:ecuador",
          eventId: "polymarket:ecuador-germany",
          category: "Sports",
          eventTitle: "Ecuador vs. Germany",
          marketTitle: "Ecuador",
          closeTime: new Date(Date.now() + 8 * 3_600_000).toISOString(),
          sides: {
            YES: side("YES", {
              usd: 70_000,
              wallets: 3,
              sharpHolders: 1,
              sharpUsd: 30_000,
              bestEdge: 0.18,
              bestZScore: 2.2,
              bestSampleCount: 24,
              bestResolvedStakeUsd: 6_000,
              bestTrades30d: 18,
            }),
            NO: side("NO", { usd: 40_000, wallets: 2 }),
          },
          holders: [
            holder("YES", {
              positionUsd: 30_000,
              pnl30dUsd: 250_000,
              winRate30d: 0.7,
              resolvedWinRateEdge30d: 0.18,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(first);
      assert.ok(second);

      const gated = applyHolderResearchPublishQualityGate({
        candidate: first,
        output: publishOutput(first),
        policy: p,
        publishedRunDecisions: [
          {
            candidate: second,
            output: publishOutput(second),
          },
        ],
      });
      assert.equal(gated.status, "PUBLISH");
    },
  },
  {
    name: "holder research quality gate downgrades mixed publishes",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          recentActivityUsd: 50_000,
          recentActivityAt: "2026-01-01T00:00:00.000Z",
        }),
        p,
      ).find((item) => item.bucket === "recent_flow");
      assert.ok(candidate);

      const gated = applyHolderResearchPublishQualityGate({
        candidate,
        output: publishOutput(candidate, { direction: "mixed" }),
        policy: p,
      });
      assert.equal(gated.status, "CONTEXT");
      assert.match(gated.rationale, /Mixed holder reads/);
    },
  },
  {
    name: "holder research quality gate downgrades non-actionable buckets",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "clean_disagreement");
      assert.ok(candidate);

      const gated = applyHolderResearchPublishQualityGate({
        candidate,
        output: publishOutput(candidate, { direction: "down" }),
        policy: p,
      });
      assert.equal(gated.status, "CONTEXT");
      assert.match(gated.rationale, /not a directional publish signal/);
    },
  },
  {
    name: "holder research quality gate downgrades side conflicts",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(candidate);

      const gated = applyHolderResearchPublishQualityGate({
        candidate,
        output: publishOutput(candidate, { direction: "up" }),
        policy: p,
      });
      assert.equal(gated.status, "CONTEXT");
      assert.match(gated.rationale, /did not match/);
    },
  },
  {
    name: "holder research quality gate downgrades hard quality blockers",
    run: () => {
      const p = policy();
      const unsupportedCrypto = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Crypto",
          eventTitle: "Bitcoin above 120000",
          marketTitle: "Bitcoin above 120000 by Friday?",
          yesProbability: 0.42,
          sides: {
            YES: side("YES", {
              usd: 32_000,
              wallets: 1,
              sharpHolders: 1,
              sharpUsd: 32_000,
              bestEdge: 0.18,
              bestZScore: 2.4,
              bestSampleCount: 28,
              bestResolvedStakeUsd: 8_000,
              bestTrades30d: 18,
            }),
            NO: side("NO", { usd: 125_000, wallets: 3 }),
          },
          holders: [
            holder("YES", {
              positionUsd: 32_000,
              pnl30dUsd: 25_000,
              resolvedWinRateEdge30d: 0.18,
              resolvedEdgeZScore30d: 2.4,
              resolvedEdgeSampleCount30d: 28,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side" && item.side === "YES");
      assert.ok(unsupportedCrypto);

      const cryptoGated = applyHolderResearchPublishQualityGate({
        candidate: unsupportedCrypto,
        output: publishOutput(unsupportedCrypto),
        policy: p,
      });
      assert.equal(cryptoGated.status, "CONTEXT");
      assert.match(cryptoGated.rationale, /Single-holder crypto/);

      const negativeMinority = buildHolderResearchCandidatesFromMarket(
        market({
          holders: [
            holder("NO", {
              positionUsd: 32_000,
              pnl30dUsd: -25_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(negativeMinority);

      const negativeGated = applyHolderResearchPublishQualityGate({
        candidate: negativeMinority,
        output: publishOutput(negativeMinority),
        policy: p,
      });
      assert.equal(negativeGated.status, "CONTEXT");
      assert.match(negativeGated.rationale, /negative recent holder PnL/);
    },
  },
  {
    name: "holder research quality gate leaves opposition weighing to final synthesis for singles and clusters",
    run: () => {
      const p = policy();
      const singleMinority = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(singleMinority);

      const singleGated = applyHolderResearchPublishQualityGate({
        candidate: singleMinority,
        output: publishOutput(singleMinority, {
          public_context_risk: "conflicts_holder",
        }),
        policy: p,
      });
      assert.equal(singleGated.status, "PUBLISH");

      const clusterMinority = buildHolderResearchCandidatesFromMarket(
        market({
          sides: {
            YES: side("YES", { usd: 140_000, wallets: 3 }),
            NO: side("NO", {
              usd: 45_000,
              wallets: 2,
              sharpHolders: 2,
              sharpUsd: 45_000,
              bestEdge: 0.18,
              bestZScore: 2.4,
              bestSampleCount: 28,
              bestResolvedStakeUsd: 8_000,
              bestTrades30d: 18,
            }),
          },
          holders: [
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000087",
              positionUsd: 25_000,
              pnl30dUsd: 12_000,
            }),
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000088",
              positionUsd: 20_000,
              pnl30dUsd: 8_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(clusterMinority);

      const clusterGated = applyHolderResearchPublishQualityGate({
        candidate: clusterMinority,
        output: publishOutput(clusterMinority, {
          public_context_risk: "conflicts_holder",
        }),
        policy: p,
      });
      assert.equal(clusterGated.status, "PUBLISH");
    },
  },
  {
    name: "holder research actor summary uses plain-language credentials",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(candidate);

      const actor = buildHolderResearchActorSummary({
        candidate,
        evidenceIds: candidate.evidence.map((evidence) => evidence.id),
        policy: p,
      });
      assert.equal(actor.mode, "single_holder");
      assert.deepEqual(actor.credentialBullets.slice(0, 3), [
        "Approximate 30-day PnL: $2.5K (may include open positions)",
        "Beat market prices by 16 points across 24 resolved bets",
        "Traded $90.0K over the last 30 days",
      ]);
      assert.equal(
        actor.credentialBullets.some((bullet) =>
          /won .*recent trades|sample|n=|resolved edge/i.test(bullet),
        ),
        false,
      );
    },
  },
  {
    name: "holder research actor summary ignores non-positive pnl as profit",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          holders: [
            holder("NO", {
              pnl30dUsd: -500,
              winRate30d: 0.5,
              resolvedWinRateEdge30d: 0.01,
              resolvedEdgeSampleCount30d: 24,
              volume30dUsd: 1_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(candidate);

      const actor = buildHolderResearchActorSummary({
        candidate,
        evidenceIds: candidate.evidence.map((evidence) => evidence.id),
        policy: p,
      });
      assert.equal(actor.mode, "none");
      assert.equal(
        actor.credentialBullets.some((bullet) => /Up /i.test(bullet)),
        false,
      );
    },
  },
  {
    name: "holder research actor summary detects sharp clusters",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          sides: {
            YES: side("YES", { usd: 120_000, wallets: 5 }),
            NO: side("NO", {
              usd: 45_000,
              wallets: 2,
              sharpHolders: 2,
              sharpUsd: 45_000,
              bestEdge: 0.16,
              bestZScore: 2.1,
              bestSampleCount: 24,
              bestResolvedStakeUsd: 6_000,
              bestTrades30d: 18,
            }),
          },
          holders: [
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000051",
              openPnlUsd: -2_400,
              positionUsd: 25_000,
              pnl30dUsd: 10_000,
            }),
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000052",
              openPnlUsd: -1_500,
              positionUsd: 20_000,
              pnl30dUsd: 4_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(candidate);

      const actor = buildHolderResearchActorSummary({
        candidate,
        evidenceIds: candidate.evidence.map((evidence) => evidence.id),
        policy: p,
      });
      assert.equal(actor.mode, "sharp_cluster");
      assert.equal(actor.cluster?.sharpHolders, 2);
      assert.equal(actor.cluster?.openPnlUsd, -3_900);
      assert.equal(actor.cluster?.pnl30dUsd, 14_000);
      assert.deepEqual(actor.credentialBullets.slice(0, 2), [
        "Combined approximate 30-day PnL: $14.0K (may include open positions)",
        "2 strong wallets on the same side",
      ]);
      const targets = buildHolderResearchWalletTargets(
        candidate,
        candidate.evidence.map((evidence) => evidence.id),
        p,
      );
      assert.equal(targets[0]?.meta.clusterOpenPnlUsd, -3_900);
    },
  },
  {
    name: "holder research actor summary omits incomplete cluster pnl",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          sides: {
            YES: side("YES", { usd: 120_000, wallets: 5 }),
            NO: side("NO", {
              usd: 45_000,
              wallets: 3,
              sharpHolders: 3,
              sharpUsd: 45_000,
              bestEdge: 0.16,
              bestZScore: 2.1,
              bestSampleCount: 24,
              bestResolvedStakeUsd: 6_000,
              bestTrades30d: 18,
            }),
          },
          holders: [
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000061",
              positionUsd: 20_000,
              pnl30dUsd: 10_000,
            }),
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000062",
              positionUsd: 15_000,
              pnl30dUsd: null,
            }),
            holder("NO", {
              walletId: "00000000-0000-4000-8000-000000000063",
              positionUsd: 10_000,
              pnl30dUsd: 4_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(candidate);

      const actor = buildHolderResearchActorSummary({
        candidate,
        evidenceIds: candidate.evidence.map((evidence) => evidence.id),
        policy: p,
      });
      assert.equal(actor.mode, "sharp_cluster");
      assert.equal(actor.cluster?.sharpHolders, 3);
      assert.equal(actor.cluster?.pnl30dUsd, null);
      assert.deepEqual(actor.credentialBullets.slice(0, 2), [
        "3 strong wallets on the same side",
        "$45.0K tracked by strong wallets",
      ]);
      assert.equal(
        actor.credentialBullets.some((bullet) => /combined/i.test(bullet)),
        false,
      );
    },
  },
  {
    name: "holder research quality gate downgrades sharp signals without credentials",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          holders: [
            holder("NO", {
              pnl30dUsd: 0,
              winRate30d: 0.5,
              resolvedWinRateEdge30d: 0.01,
              volume30dUsd: 90_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_side");
      assert.ok(candidate);

      const gated = applyHolderResearchPublishQualityGate({
        candidate,
        output: publishOutput(candidate),
        policy: p,
      });
      assert.equal(gated.status, "CONTEXT");
      assert.match(gated.rationale, /No strong holder credential/);
    },
  },
  {
    name: "holder research prompt supports bounded outcome hypotheses with truthful public copy",
    run: () => {
      for (const finalPrompt of [
        buildHolderResearchSystemPrompt(),
        buildHolderResearchSystemPromptV2(),
      ]) {
        assert.ok(finalPrompt.split(/\s+/).length <= 1200);
        assert.match(
          finalPrompt,
          /No news confirmation or proof of mispricing is required/,
        );
        assert.match(finalPrompt, /Never fill a quota or bypass a gate/);
        assert.match(finalPrompt, /Price drift alone is not a new thesis/);
        assert.match(finalPrompt, /Marked position value is not money spent/);
        assert.match(finalPrompt, /publicationPolicy\.maxDisposition/);
        assert.match(
          finalPrompt,
          /publicationComparison\.reason is one short PUBLIC sentence/,
        );
      }
      const prompt = buildHolderResearchSystemPrompt();
      assert.match(prompt, /Do not invent facts, identities, credentials/i);
      assert.match(prompt, /candidate\.move/i);
      assert.match(prompt, /candidate\.holderEntry/i);
      assert.match(prompt, /candidate\.mkt\.sideCopy/i);
      assert.match(prompt, /Under 2\.5 total goals/i);
      assert.match(prompt, /NO France/i);
      assert.match(prompt, /flowProfile/i);
      assert.match(prompt, /riskTags/i);
      assert.doesNotMatch(prompt, /execution_priority/i);
      assert.doesNotMatch(prompt, /high_conviction/i);
      assert.match(prompt, /sameType/i);
      assert.match(prompt, /private trading group/i);
      assert.match(prompt, /understand the setup in 2 seconds/i);
      assert.match(prompt, /Do not repeat the headline/i);
      assert.match(
        prompt,
        /Smart, strong, skilled or proven requires supporting credential quality/i,
      );
      assert.match(prompt, /WHO is doing WHAT/i);
      assert.match(prompt, /(?:2|two) short narrative sentences/i);
      assert.match(prompt, /Vary sentence shape/i);
      assert.match(
        prompt,
        /A position snapshot proves observed exposure.*not a new purchase/i,
      );
      assert.match(
        prompt,
        /A first thesis need not have fresh news, early entry, favorable momentum/i,
      );
      assert.match(prompt, /strongest plausible alternative explanation/i);
      assert.match(prompt, /not.*calibrated event probability/i);
      assert.doesNotMatch(prompt, /Good story example|Good compact summary/i);
      assert.doesNotMatch(prompt, /pick articles/i);
      assert.doesNotMatch(prompt, /\bpreviews\b/i);
      assert.match(prompt, /Never invent a handle or prepend @/);
      assert.doesNotMatch(
        prompt,
        /Prefer simple phrases like 'informed wallets'/i,
      );
    },
  },
  {
    name: "candidate prompt includes movement, entry, and market-type context",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          yesProbability: 0.6,
          marketMovementContext: {
            ...market().marketMovementContext,
            yesProbabilityNow: 0.6,
            yesDeltaProbability24h: 0.08,
            volumeChange24h: 50_000,
            liquidityChange24h: -2_000,
            openInterestChange24h: 15_000,
          },
          holders: [
            holder("NO", {
              avgEntryPrice: 0.3,
              currentPrice: 0.4,
              entryToCurrentDelta: 0.1,
              totalPnlUsd: 1_200,
              approxReliable: true,
              approxPnlSource: "activity",
              positionSnapshotAt: "2026-01-01T00:00:00.000Z",
              marketTypeMetrics30d: {
                walletId: "00000000-0000-0000-0000-000000000002",
                marketType: "politics_geo",
                period: "30d",
                asOf: "2026-01-02T00:00:00.000Z",
                tradesCount: 8,
                volumeUsd: 40_000,
                pnlUsd: 4_000,
                roi: 0.1,
                winRate: 0.75,
                resolvedEdgeSampleCount: 6,
                resolvedActualWinRate: 0.75,
                resolvedExpectedWinRate: 0.55,
                resolvedWinRateEdge: 0.2,
                resolvedEdgeZScore: 1.4,
                resolvedBrierScore: 0.08,
                resolvedStakeWeightedEdge: 0.16,
                resolvedStakeUsd: 15_000,
                lastTradeAt: "2026-01-01T12:00:00.000Z",
                approximate: false,
                unmarkedOpenLegCount: 0,
              },
              marketSegmentMetrics30d: {
                walletId: "00000000-0000-0000-0000-000000000002",
                marketType: "politics_geo",
                marketSegment: "politics_geo",
                period: "30d",
                asOf: "2026-01-02T00:00:00.000Z",
                tradesCount: 5,
                volumeUsd: 25_000,
                pnlUsd: 2_500,
                roi: 0.1,
                winRate: 0.8,
                resolvedEdgeSampleCount: 4,
                resolvedActualWinRate: 0.8,
                resolvedExpectedWinRate: 0.6,
                resolvedWinRateEdge: 0.2,
                resolvedEdgeZScore: 1.2,
                resolvedBrierScore: 0.1,
                resolvedStakeWeightedEdge: 0.14,
                resolvedStakeUsd: 9_000,
                lastTradeAt: "2026-01-01T13:00:00.000Z",
                approximate: false,
                unmarkedOpenLegCount: 0,
              },
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);

      const promptJson = buildHolderResearchCandidatePromptJson(candidate, p);
      const record = promptJson as Record<string, unknown>;
      assert.equal(
        (record.quality as Record<string, unknown>).marketType,
        "politics_geo",
      );
      assert.equal(
        (record.quality as Record<string, unknown>).marketSegment,
        "politics_geo",
      );
      assert.equal(
        typeof (record.quality as Record<string, unknown>).flowProfile,
        "string",
      );
      assert.equal(
        typeof (record.quality as Record<string, unknown>).repeatProfile,
        "string",
      );
      assert.equal(
        Array.isArray((record.quality as Record<string, unknown>).riskTags),
        true,
      );
      assert.deepEqual(
        (record.move as Record<string, unknown>).yesDeltaProbability24h,
        0.08,
      );
      const entry = (record.holderEntry as Array<Record<string, unknown>>)[0];
      assert.equal(entry?.entry, 0.3);
      assert.equal(entry?.cur, 0.4);
      assert.equal(entry?.dEntry, 0.1);
      assert.equal(entry?.pnlReliable, true);
      assert.deepEqual(
        (entry?.sameType as Record<string, unknown>).type,
        "politics_geo",
      );
      assert.equal((entry?.sameType as Record<string, unknown>).pnlUsd, 4_000);
      assert.equal(
        (entry?.sameSegment as Record<string, unknown>).segment,
        "politics_geo",
      );
      assert.equal(
        (entry?.sameSegment as Record<string, unknown>).pnlUsd,
        2_500,
      );
      const serialized = JSON.stringify(record);
      assert.match(serialized, /"mkt"/);
      assert.match(serialized, /"flowProfile"/);
      assert.match(serialized, /"repeatProfile"/);
      assert.match(serialized, /"riskTags"/);
      assert.match(serialized, /"addr"/);
      assert.doesNotMatch(serialized, /identityProfileUrl/);
      assert.doesNotMatch(serialized, /ownerAddress/);
      assert.doesNotMatch(serialized, /walletUsdLikeBalance/);
      assert.doesNotMatch(serialized, /resolvedEdgeZScore30d/);
    },
  },
  {
    name: "candidate prompt uses compact holders with limit and address",
    run: () => {
      const p = policy({ promptHoldersLimit: 2 });
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          outcomes: ["Alpha Team", "Beta Team"],
          holders: [
            holder("NO", {
              walletId: "00000000-0000-0000-0000-000000000011",
              address: "0xprimary",
              positionUsd: 30_000,
            }),
            holder("NO", {
              walletId: "00000000-0000-0000-0000-000000000012",
              address: "0xsecondary",
              positionUsd: 20_000,
            }),
            holder("YES", {
              walletId: "00000000-0000-0000-0000-000000000013",
              address: "0xopposing",
              positionUsd: 200_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);

      const promptJson = buildHolderResearchCandidatePromptJson(candidate, p);
      const holders = (promptJson as Record<string, unknown>).holders as Array<
        Record<string, unknown>
      >;
      assert.equal(holders.length, 2);
      assert.equal(holders[0]?.addr, "0xprimary");
      assert.equal(holders[1]?.addr, "0xopposing");
      const serialized = JSON.stringify(promptJson);
      assert.match(serialized, /"addr"/);
      assert.match(
        serialized,
        /"labels":\{"YES":"Alpha Team","NO":"Beta Team"\}/,
      );
      assert.match(serialized, /"sideCopy"/);
      assert.match(serialized, /"plainPosition":"Beta Team"/);
      assert.doesNotMatch(serialized, /0xowner/);
      assert.doesNotMatch(serialized, /walletUsdLikeBalance/);
      assert.doesNotMatch(serialized, /identityProfileUrl/);
      assert.match(
        serialized,
        /"observedActivity":\{"kind":"holding_snapshot"/,
      );
      assert.match(serialized, /marked_position_value_not_trade_notional/);

      const finalPrompt = buildHolderResearchUserPrompt({
        candidateJson: promptJson,
        allowedEvidenceIds: candidate.evidence.map((entry) => entry.id),
      });
      assert.doesNotMatch(finalPrompt, /execution_priority/);
      assert.doesNotMatch(finalPrompt, /high_conviction/);
      assert.doesNotMatch(finalPrompt, /\n\s+"/);
    },
  },
  {
    name: "candidate prompt includes plain side copy for totals",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Sports",
          eventTitle: "Portugal vs Spain",
          marketDescription:
            "Over if Portugal and Spain combine for 3 or more goals.",
          marketTitle: "O/U 2.5",
          outcomes: ["Over", "Under"],
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);

      const promptJson = buildHolderResearchCandidatePromptJson(candidate, p);
      const serialized = JSON.stringify(promptJson);
      assert.match(serialized, /"label":"Under 2.5 total goals"/);
      assert.match(serialized, /"plainPosition":"Under 2.5 total goals"/);
      assert.match(serialized, /"winCondition":"0-2 total goals"/);
      assert.equal(serialized.includes("NO O/U"), false);
    },
  },
  {
    name: "triage prompt uses thin candidate context and parser rejects unknown keys",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);

      const triageCandidate = buildHolderResearchTriageCandidatePromptJson(
        candidate,
        p,
      );
      const serialized = JSON.stringify(triageCandidate);
      assert.match(serialized, /"mkt"/);
      assert.match(serialized, /"move"/);
      assert.match(serialized, /"holderEntry"/);
      assert.match(serialized, /quality/);
      assert.match(serialized, /marketSegment/);
      assert.match(serialized, /flowProfile/);
      assert.match(serialized, /repeatProfile/);
      assert.match(serialized, /riskTags/);
      assert.match(serialized, /triageGate/);
      assert.equal(
        (triageCandidate.triageGate as Record<string, unknown>)
          .canLikelyPublish,
        true,
      );
      assert.match(serialized, /"addr"/);
      const prompt = buildHolderResearchTriageUserPrompt({
        candidates: [triageCandidate],
        maxInvestigate: 1,
        calibrationMemo: ["Recent failed pattern: weak sports singles."],
      });
      assert.match(prompt, /holder_research_triage_v1/);
      assert.match(prompt, /Recent failed pattern/);
      assert.doesNotMatch(prompt, /\n\s+"/);
      assert.match(buildHolderResearchTriageSystemPrompt(), /investigate/);
      assert.match(
        buildHolderResearchTriageSystemPrompt(),
        /do not invent a missing specialist/,
      );
      assert.match(
        buildHolderResearchTriageSystemPrompt(),
        /needs_external_search false/,
      );
      const snapshot = replayInput(
        {
          walletId: "private-id",
          addr: "sol-address",
          displayName: "holder-name",
          actor: { primaryHolder: { label: "holder-name" } },
          note: "see https://example.com/secret",
          price: 0.19,
        },
        "prompt",
        ["a", "b"],
        1,
      );
      assert.equal(snapshot.index, 1);
      assert.doesNotMatch(
        JSON.stringify(snapshot),
        /private-id|example.com|holder-name|sol-address/,
      );
      assert.match(JSON.stringify(snapshot), /0.19/);
      assert.match(
        JSON.stringify(replayInput({ text: "a".repeat(33000) }, "abc")),
        /"omitted":"size"/,
      );
      assert.match(buildHolderResearchTriageSystemPrompt(), /flowProfile/);

      const parsed = parseHolderResearchTriageOutputV1(
        {
          version: "holder_research_triage_v1",
          decisions: [
            {
              key: candidate.key,
              action: "investigate",
              priority: 0.8,
              needs_external_search: true,
              reason: "Clear sharp holder read with movement context.",
            },
          ],
        },
        [candidate.key],
      );
      assert.equal(parsed.decisions[0]?.action, "investigate");
      const fenced = parseHolderResearchTriageModelContent(
        [
          "```json",
          JSON.stringify({
            version: "holder_research_triage_v1",
            decisions: [
              {
                key: candidate.key,
                action: "watch",
                priority: 0.4,
                needs_external_search: false,
                reason: "Interesting but not strong enough.",
              },
            ],
          }).replace(/}]}$/, "},]}"),
          "```",
        ].join("\n"),
        [candidate.key],
      );
      assert.equal(fenced.decisions[0]?.action, "watch");
      const truncated = parseHolderResearchTriageModelContent(
        `Here is JSON: {"version":"holder_research_triage_v1","decisions":[{"key":"${candidate.key}","action":"investigate","priority":0.91,"needs_external_search":true,"reason":"Clear sharp holder read."},{"key":"${candidate.key}","action":"watch"`,
        [candidate.key],
      );
      assert.equal(truncated.decisions.length, 1);
      assert.equal(truncated.decisions[0]?.action, "investigate");
      const ignoredIncomplete = parseHolderResearchTriageOutputV1(
        {
          version: "holder_research_triage_v1",
          decisions: [
            {
              key: candidate.key,
              action: "skip",
              reason: "Missing priority should be ignored.",
            },
            {
              key: candidate.key,
              action: "investigate",
              priority: 0.8,
              needs_external_search: true,
              reason: "Complete entry is kept.",
            },
          ],
        },
        [candidate.key],
      );
      assert.equal(ignoredIncomplete.decisions.length, 1);
      assert.equal(ignoredIncomplete.decisions[0]?.action, "investigate");
      assert.throws(() =>
        parseHolderResearchTriageOutputV1(
          {
            version: "holder_research_triage_v1",
            decisions: [
              {
                key: "unknown",
                action: "watch",
                priority: 0.5,
                needs_external_search: false,
                reason: "Unknown key.",
              },
            ],
          },
          [candidate.key],
        ),
      );
      assert.throws(() =>
        parseHolderResearchTriageModelContent(
          '{"version":"holder_research_triage_v1","decisions":[{"key":"unknown","action":"watch","priority":0.5,"needs_external_search":false,"reason":"Unknown key."}]}',
          [candidate.key],
        ),
      );
    },
  },
  {
    name: "triage fallback selects clear-side deterministic candidates",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);

      const followup = {
        ...candidate,
        key: "holder_research:v1:followup:test:YES",
        bucket: "followup_existing" as const,
        score: candidate.score + 100,
        side: "YES" as const,
        direction: "up" as const,
      };
      const recentFlow = {
        ...candidate,
        key: "holder_research:v1:recent_flow:test:YES",
        bucket: "recent_flow" as const,
        score: candidate.score + 200,
        side: "YES" as const,
        direction: "up" as const,
      };
      const mixed = {
        ...candidate,
        key: "holder_research:v1:sharp_side:test:mixed",
        bucket: "sharp_side" as const,
        side: null,
        direction: "mixed" as const,
      };

      const selected = selectHolderResearchTriageFallbackCandidates(
        [recentFlow, followup, mixed, candidate],
        2,
      );
      assert.deepEqual(
        selected.map((item) => item.bucket),
        ["sharp_minority", "followup_existing"],
      );

      const excludedOnly = selectHolderResearchTriageFallbackCandidates(
        [recentFlow],
        1,
      );
      assert.equal(excludedOnly[0]?.bucket, "recent_flow");
      assert.equal(
        selectHolderResearchTriageFallbackCandidates([mixed], 1).length,
        0,
      );
      assert.equal(
        selectHolderResearchTriageFallbackCandidates(
          [
            {
              ...candidate,
              jevPreTriage: {
                model: HOLDER_RESEARCH_JEV_MODEL,
                selectedAt: new Date().toISOString(),
              },
            },
          ],
          1,
        ).length,
        0,
      );
    },
  },
  {
    name: "partial triage preserves returned decisions and fills only missing keys",
    run: () => {
      const first = sharpMinorityCandidate();
      const second = { ...first, key: `${first.key}:second` };
      const third = { ...first, key: `${first.key}:third` };
      const decision = {
        key: first.key,
        action: "watch" as const,
        reason_codes: [] as Array<"research_needed">,
        research_need: "none" as const,
        reason: "Already examined by Luna.",
      };
      assert.deepEqual(
        selectMissingHolderResearchTriageFallback({
          batch: [first, second, third],
          decisions: [decision],
          remaining: 1,
        }).map((item) => item.key),
        [second.key],
      );
      assert.equal(
        selectMissingHolderResearchTriageFallback({
          batch: [first],
          decisions: [decision],
          remaining: 1,
        }).length,
        0,
      );
    },
  },
  {
    name: "background combines semantic news and prior analysis without treating either as holder proof",
    run: () => {
      assert.match(
        buildHolderResearchTriageSystemPromptV2(),
        /backgroundContext/,
      );
      assert.match(buildHolderResearchSystemPromptV2(), /backgroundContext/);
      assert.match(buildHolderResearchSystemPrompt(), /backgroundContext/);
      const source = sharpMinorityCandidate();
      const candidate = {
        ...source,
        market: {
          ...source.market,
          eventTitle: "Trump Iran negotiations",
          marketTitle: "Will Trump announce an Iran agreement?",
        },
      };
      const external = (title: string) => ({
        role: "external_source_summary" as const,
        title,
        summary: title,
        publishedAt: "2026-09-24T00:00:00.000Z",
        sourceUrl: `https://example.com/${title}`,
        relation: "semantic" as const,
        confirmation: "confirmed" as const,
        sourceTier: "wire" as const,
      });
      const prior = (title: string) => ({
        role: "prior_hunch_analysis" as const,
        title,
        summary: title,
        publishedAt: "2026-09-23T00:00:00.000Z",
        sourceUrl: null,
        relation: "semantic" as const,
      });
      const ranked = rankHolderBackground({
        candidate,
        marketVector: [1, 0, 0],
        news: [
          {
            id: "direct",
            item: external("Trump Iran negotiations continue"),
            vector: [1, 0, 0],
          },
          {
            id: "indirect",
            item: external("Oil sanctions talks tighten"),
            vector: [0.7, 0.7, 0],
          },
          {
            id: "irrelevant",
            item: external("Tennis final set"),
            vector: [0, 1, 0],
          },
        ],
        notes: [
          {
            id: "note:exact",
            marketId: candidate.market.marketId,
            direction: candidate.direction,
            item: prior("Prior Iran holder note"),
          },
          {
            id: "note:related",
            marketId: "polymarket:related",
            direction: "up",
            item: prior("Related diplomacy note"),
          },
        ],
      });
      assert.equal(
        ranked.some((item) => item.id === "irrelevant"),
        false,
      );
      assert.equal(
        ranked.some((item) => item.id === "indirect"),
        true,
      );
      const duplicateHeavy = rankHolderBackground({
        candidate,
        marketVector: [1, 0, 0],
        news: [
          ...Array.from({ length: 6 }, (_, index) => ({
            id: `duplicate-${index}`,
            item: {
              ...external("Trump Iran negotiations continue"),
              sourceUrl: "https://example.org/repeated",
            },
            vector: [1, 0, 0],
          })),
          {
            id: "distinct",
            item: {
              ...external("Oil sanctions talks tighten"),
              sourceUrl: "https://example.org/distinct",
            },
            vector: [0.7, 0.7, 0],
          },
        ],
        notes: [],
      });
      assert.equal(duplicateHeavy.length, 2);
      const sourceKey = (
        items: typeof duplicateHeavy,
        scores: Record<string, number>,
      ) => reviewedHolderBackground(items, scores, true)?.reviewedSourcesDigest;
      const initial = sourceKey(duplicateHeavy, { d0: 0.99, d1: 0.01 });
      assert.ok(initial);
      assert.equal(
        sourceKey([...duplicateHeavy].reverse(), { d0: 0.99, d1: 0.99 }),
        initial,
      );
      assert.notEqual(
        sourceKey(
          duplicateHeavy.map((row) => ({
            ...row,
            summary: "Corrected result",
          })),
          { d0: 0.99, d1: 0.01 },
        ),
        initial,
      );
      assert.notEqual(
        sourceKey(duplicateHeavy.slice(0, 1), { d0: 0.99 }),
        initial,
      );
      assert.equal(reviewedHolderBackground(ranked, null, true), null);
      assert.equal(reviewedHolderBackground([], null, false), null);
      assert.deepEqual(reviewedHolderBackground([], null, true)?.items, []);
      const manyFacts = Array.from({ length: 6 }, (_, n) => ({
        ...fixtureValue(ranked[0]),
        id: String(n),
      }));
      const allYes = Object.fromEntries(
        manyFacts.map((_, n) => ["d" + n, 0.9]),
      );
      assert.equal(
        selectHolderBackgroundFromVote(manyFacts, allYes).items.length,
        4,
      );
      assert.equal(
        reviewedHolderBackground(manyFacts, allYes, true)?.items.length,
        6,
      );
      assert.equal(
        duplicateHeavy.some((item) => item.id === "distinct"),
        true,
      );
      const selected = selectHolderBackgroundFromVote(
        ranked,
        Object.fromEntries(
          ranked.map((item, index) => [
            `d${index}`,
            ["indirect", "note:exact"].includes(item.id) ? 0.8 : 0.2,
          ]),
        ),
      );
      assert.equal(selected.role, "optional_context_not_holder_evidence");
      assert.equal(
        selected.items.some(
          (item) => item.title === "Oil sanctions talks tighten",
        ),
        true,
      );
      assert.equal(
        selected.items.some((item) => item.title === "Prior Iran holder note"),
        true,
      );
      assert.equal(
        selected.items.some((item) => item.title === "Related diplomacy note"),
        false,
      );
      assert.equal(
        selectHolderBackgroundFromVote(ranked, null).items.some(
          (item) => item.title === "Prior Iran holder note",
        ),
        true,
      );
      const unconfirmed = rankHolderBackground({
        candidate,
        marketVector: [1, 0, 0],
        news: [
          {
            id: "rumor",
            item: {
              ...external("Trump Iran negotiations continue"),
              confirmation: "unconfirmed",
            },
            vector: [1, 0, 0],
          },
        ],
        notes: [],
      });
      assert.equal(
        selectHolderBackgroundFromVote(unconfirmed, null).items.length,
        0,
      );
      const oppositeNote = rankHolderBackground({
        candidate,
        marketVector: null,
        news: [],
        notes: [
          {
            id: "note:opposite",
            marketId: candidate.market.marketId,
            direction: candidate.direction === "up" ? "down" : "up",
            item: prior("Opposite-side prior interpretation"),
          },
        ],
      });
      assert.equal(
        selectHolderBackgroundFromVote(oppositeNote, null).items.length,
        0,
      );
      const background = {
        role: "optional_context_not_holder_evidence" as const,
        items: Array.from({ length: 5 }, (_, index) => ({
          ...external(`Context ${index}`),
          summary: "x".repeat(400),
        })),
      };
      for (const original of [
        buildHolderResearchTriageCandidatePromptJson(candidate, policy()),
        buildHolderResearchTriageCandidatePromptJsonV2(candidate, policy()),
      ]) {
        const attached = withHolderResearchBackground(
          original,
          background,
          "triage",
        );
        const attachedContext = attached.backgroundContext as typeof background;
        assert.equal(attachedContext.items.length, 2);
        assert.equal(
          attachedContext.items[0]?.summary,
          background.items[0]?.summary,
        );
        assert.equal("backgroundContext" in original, false);
      }
      for (const original of [
        buildHolderResearchCandidatePromptJson(candidate, policy()),
        buildHolderResearchCandidatePromptJsonV2(
          candidate,
          policy(),
          parseHolderResearchExternalResearchV2({}),
        ),
      ]) {
        const attached = withHolderResearchBackground(
          original,
          background,
          "final",
          new Set(
            background.items
              .map((item) => item.sourceUrl)
              .filter((url): url is string => url != null),
          ),
        );
        const finalContext = attached.backgroundContext as Record<
          string,
          unknown
        >;
        const finalItems = finalContext.items as typeof background.items;
        assert.equal(finalItems.length, 4);
        assert.equal(finalItems[0]?.title, "Context 0");
        assert.equal(finalItems[0]?.summary, background.items[0]?.summary);
        assert.match(
          (finalContext.items as Array<{ use: string }>)[0]?.use ?? "",
          /Source also returned by this research/,
        );
        assert.equal("backgroundContext" in original, false);
        const withoutRepeatSources = withHolderResearchBackground(
          original,
          background,
          "final",
        ).backgroundContext as { items: Array<{ title: string; use: string }> };
        assert.deepEqual(
          withoutRepeatSources.items.map((item) => item.title),
          finalItems.map((item) => item.title),
        );
        assert.match(withoutRepeatSources.items[0]?.use ?? "", /not verified/);
      }
      const failedSearch = parseHolderResearchExternalResearchV2({
        status: "error",
        verdict: "unknown",
        timing: "unknown",
        summary:
          "Provider returned sources but the research result was unusable.",
        citations: [
          {
            title: "A returned but unverified source",
            url: background.items[0]?.sourceUrl,
            publishedAt: "2026-09-24T00:00:00.000Z",
          },
        ],
        comparableOdds: null,
      });
      assert.equal(failedSearch.citations.length, 1);
      assert.equal(verifiedHolderBackgroundSourceUrls(failedSearch).size, 0);
      const researchContext = withHolderResearchBackground(
        {},
        background,
        "research",
      ).backgroundContext as typeof background;
      assert.equal(researchContext.items.length, 4);
      assert.equal(
        researchContext.items[0]?.summary,
        background.items[0]?.summary,
      );
      assert.deepEqual(
        parseHolderBackgroundJevProbabilities(
          {
            model: "typesafe/jev-1.16-20261216",
            answers: {
              d0: {
                type: "choice",
                choice: "yes",
                probabilities: { yes: 0.7, no: 0.3 },
              },
            },
          },
          1,
        ),
        { d0: 0.7 },
      );
      assert.equal(
        parseHolderBackgroundJevProbabilities(
          {
            model: "typesafe/jev-1.16-20261216",
            answers: {},
          },
          1,
        ),
        null,
      );
    },
  },
  {
    name: "background loader pins one generation, reads cached vectors once and performs bounded notes lookup",
    run: async () => {
      const candidate = sharpMinorityCandidate();
      const generation = LEGACY_EMBEDDING_GENERATION;
      const vector = Array.from(
        { length: generation.dimensions },
        (_, index) => (index === 0 ? 1 : 0),
      );
      const binary = embeddingVectorBuffer(vector, generation);
      let noteQueries = 0;
      let pinReleased = false;
      const redis = {
        get: async () => null,
        zRange: async () => ["news-1"],
        mGet: async (keys: string[]) =>
          keys.map((key) =>
            key.includes(":evidence:")
              ? JSON.stringify({
                  headline: candidate.market.marketTitle,
                  summary:
                    candidate.market.eventTitle ?? candidate.market.marketTitle,
                  sourceUrl: "https://example.org/story",
                  publishedAt: new Date().toISOString(),
                })
              : JSON.stringify(vector),
          ),
        withTypeMapping: () => ({ hGet: async () => binary }),
        sendCommand: async (args: string[]) => {
          if (args[0] === "EVAL") return 1;
          if (args[0] === "ZREM") {
            pinReleased = true;
            return 1;
          }
          if (args[0] === "FT.SEARCH")
            return [
              1,
              embeddingKey(generation, "market", candidate.market.marketId),
              ["score", "0"],
            ];
          throw new Error(`Unexpected Redis command ${args[0]}`);
        },
      } as unknown as Parameters<
        typeof loadHolderResearchBackground
      >[0]["redis"];
      const client = {
        query: async () => {
          noteQueries += 1;
          return {
            rows: [
              {
                target_id: candidate.market.marketId,
                id: "00000000-0000-4000-8000-000000000101",
                title: "Previous holder interpretation",
                description: "Prior internal analysis, not external news.",
                direction: candidate.direction,
                created_at: new Date(),
              },
            ],
          };
        },
      } as unknown as Parameters<
        typeof loadHolderResearchBackground
      >[0]["client"];
      const result = await loadHolderResearchBackground({
        client,
        redis,
        candidates: [candidate],
        apiKey: "",
        maxJevCalls: 0,
      });
      assert.equal(noteQueries, 1);
      assert.equal(pinReleased, true);
      assert.equal(result.chargedUsd, 0);
      let remaining = 2;
      const inputs = {
        client,
        redis,
        apiKey: "offline",
        fetchImpl: async () => {
          throw new Error("offline test");
        },
        onJevAttempt: () => {
          remaining -= 1;
        },
      };
      await loadHolderResearchBackground({
        ...inputs,
        candidates: [candidate],
        maxJevCalls: remaining,
      });
      assert.equal(
        remaining,
        1,
        "even an unsuccessful attempt consumes a slot",
      );
      await loadHolderResearchBackground({
        ...inputs,
        candidates: [candidate, { ...candidate, key: "reserve" }],
        maxJevCalls: remaining,
      });
      assert.equal(remaining, 0, "no more than two calls across both passes");
      assert.equal(
        result.byKey
          .get(candidate.key)
          ?.items.some((item) => item.role === "prior_hunch_analysis"),
        true,
      );
    },
  },
  {
    name: "holder research signal schemas accept wallet scope and batch wallet notes",
    run: () => {
      const query = signalsQuerySchema.parse({
        scope: "wallet",
        targetId: "00000000-0000-4000-8000-000000000001",
        includeTraders: "true",
        traderLimit: "2",
      });
      assert.equal(query.scope, "wallet");
      assert.equal(query.includeTraders, true);
      assert.equal(query.traderLimit, 2);

      const body = holderResearchWalletNotesBodySchema.parse({
        walletIds: ["00000000-0000-4000-8000-000000000001"],
        limitPerWallet: 0,
        compact: "true",
      });
      assert.deepEqual(body.walletIds, [
        "00000000-0000-4000-8000-000000000001",
      ]);
      assert.equal(body.limitPerWallet, 0);
      assert.equal(body.compact, true);
    },
  },
  {
    name: "deterministic decision emits strict holder research json",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);
      const decision = buildDeterministicHolderResearchDecision(candidate, p);
      const parsed = holderResearchAgentOutputV1Schema.parse(decision);
      assert.equal(parsed.version, "holder_research_v1");
      assert.equal(parsed.status, "PUBLISH");
      assert.equal(parsed.evidence_ids.length > 0, true);
      assert.equal(parsed.execution_priority, "normal");
    },
  },
  {
    name: "deterministic decision uses semantic side copy for totals",
    run: () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          category: "Sports",
          eventTitle: "Portugal vs Spain",
          marketDescription:
            "Over if Portugal and Spain combine for 3 or more goals.",
          marketTitle: "O/U 2.5",
          outcomes: ["Over", "Under"],
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);

      const decision = buildDeterministicHolderResearchDecision(candidate, p);
      assert.match(decision.headline, /Under 2\.5 total goals/);
      assert.match(decision.summary, /Under 2\.5 total goals/);
      assert.doesNotMatch(decision.headline, /NO O\/U/);
      assert.doesNotMatch(decision.summary, /NO O\/U/);
    },
  },
  {
    name: "published holder research note upserts signal candidate tracking subjects from env policy",
    run: async () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market({
          livePriceCheck: {
            blockersBySide: { YES: [], NO: [] },
            checkedAt: new Date().toISOString(),
            fresh: true,
            sideBuyPrices: { YES: 0.55, NO: 0.45 },
            tokenIds: ["yes-token", "no-token"],
            tops: {
              YES: {
                ask: 0.56,
                asOf: new Date().toISOString(),
                bid: 0.54,
                tokenId: "yes-token",
              },
              NO: {
                ask: 0.46,
                asOf: new Date().toISOString(),
                bid: 0.44,
                tokenId: "no-token",
              },
            },
            yesProbability: 0.55,
          },
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);
      const output = buildDeterministicHolderResearchDecision(candidate, p);
      assert.equal(output.status, "PUBLISH");

      const trackingSubjectParams: unknown[][] = [];
      let insertedMetrics: unknown = null;
      const originalAutoTracked = env.walletIntelAutoTrackedWalletEnabled;
      env.walletIntelAutoTrackedWalletEnabled = true;
      const client = {
        query: async (sql: string, params: unknown[] = []) => {
          if (sql === "begin" || sql === "commit" || sql === "rollback") {
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes("insert into ai_notes")) {
            insertedMetrics = JSON.parse(String(params[15] ?? "null"));
            return {
              rows: [{ id: "00000000-0000-4000-8000-000000000321" }],
              rowCount: 1,
            };
          }
          if (sql.includes("from runtime_policies")) {
            assert.equal(params[0], "wallet_intel_refresh");
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes("insert into wallet_tracking_subjects")) {
            trackingSubjectParams.push(params);
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes("select n.id") && sql.includes("from ai_notes n")) {
            return { rows: [], rowCount: 0 };
          }
          return { rows: [], rowCount: 1 };
        },
      };

      try {
        const stats = await persistHolderResearchNotes(client as never, {
          runnerRunId: "holder-research-test-run",
          decisions: [{ candidate, output, modelMeta: {} }],
          policy: p,
        });

        assert.equal(stats.persisted, 1);
        assert.equal(stats.rejected, 0);
        assert.equal(stats.outcomesByKey[candidate.key]?.status, "persisted");
        assert.equal(
          hasHolderResearchPublicationDecisionV1(insertedMetrics),
          true,
        );
        assert.equal(
          (insertedMetrics as Record<string, unknown>)
            .telegramMarketIdentityV1 != null,
          true,
        );
        assert.equal(
          (insertedMetrics as Record<string, unknown>).signalPriceSnapshotV1 !=
            null,
          true,
        );
        assert.equal(trackingSubjectParams.length > 0, true);
        assert.equal(trackingSubjectParams[0]?.[1], "polymarket");
        assert.equal(trackingSubjectParams[0]?.[2], "signal_candidate");
        assert.equal(
          (trackingSubjectParams[0]?.[5] as string).includes(
            candidate.market.marketId,
          ),
          true,
        );
      } finally {
        env.walletIntelAutoTrackedWalletEnabled = originalAutoTracked;
      }
    },
  },
  {
    name: "holder research persistence rejects missing strict snapshot before inserting a marker",
    run: async () => {
      const p = policy();
      const candidate = buildHolderResearchCandidatesFromMarket(
        market(),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(candidate);
      const output = buildDeterministicHolderResearchDecision(candidate, p);
      let insertAttempted = false;
      const client = {
        query: async (sql: string) => {
          if (sql.includes("insert into ai_notes")) insertAttempted = true;
          return { rows: [], rowCount: 0 };
        },
      };

      const stats = await persistHolderResearchNotes(client as never, {
        decisions: [{ candidate, modelMeta: {}, output }],
        policy: p,
        runnerRunId: "holder-research-missing-price",
      });

      assert.equal(stats.persisted, 0);
      assert.equal(stats.rejected, 1);
      assert.equal(stats.rejectedByReason.missing_price_snapshot, 1);
      assert.deepEqual(stats.outcomesByKey[candidate.key], {
        status: "rejected",
        reason: "missing_price_snapshot",
      });
      assert.equal(insertAttempted, false);
    },
  },
  {
    name: "holder research persistence still rejects a stale side quote",
    run: async () => {
      const p = policy();
      const staleAt = new Date(Date.now() - 11 * 60_000).toISOString();
      const candidate = sharpMinorityCandidate(p, {
        livePriceCheck: {
          blockersBySide: { YES: [], NO: [] },
          checkedAt: staleAt,
          fresh: false,
          sideBuyPrices: { YES: 0.55, NO: 0.45 },
          tokenIds: ["yes-token", "no-token"],
          tops: {
            YES: { ask: 0.56, asOf: staleAt, bid: 0.54, tokenId: "yes-token" },
            NO: { ask: 0.46, asOf: staleAt, bid: 0.44, tokenId: "no-token" },
          },
          yesProbability: 0.55,
        },
      });
      let insertAttempted = false;
      const client = {
        query: async (sql: string) => {
          if (sql.includes("insert into ai_notes")) insertAttempted = true;
          return { rows: [], rowCount: 0 };
        },
      };
      const stats = await persistHolderResearchNotes(client as never, {
        decisions: [
          { candidate, modelMeta: {}, output: publishOutput(candidate) },
        ],
        policy: p,
        runnerRunId: "holder-research-stale-price",
      });
      assert.equal(stats.rejectedByReason.stale_price_snapshot, 1);
      assert.equal(stats.outcomesByKey[candidate.key]?.status, "rejected");
      assert.equal(insertAttempted, false);
    },
  },
  {
    name: "holder research persistence rejects duplicate typed delta under the thesis lock",
    run: async () => {
      const p = policy({ noteCooldownHours: 1 });
      const asOf = new Date().toISOString();
      const baseCandidate = buildHolderResearchCandidatesFromMarket(
        market({
          livePriceCheck: {
            blockersBySide: { YES: [], NO: [] },
            checkedAt: asOf,
            fresh: true,
            sideBuyPrices: { YES: 0.55, NO: 0.45 },
            tokenIds: ["yes-token", "no-token"],
            tops: {
              YES: {
                ask: 0.56,
                asOf,
                bid: 0.54,
                tokenId: "yes-token",
              },
              NO: {
                ask: 0.46,
                asOf,
                bid: 0.44,
                tokenId: "no-token",
              },
            },
            yesProbability: 0.55,
          },
        }),
        p,
      ).find((item) => item.bucket === "sharp_minority");
      assert.ok(baseCandidate);
      const candidate = {
        ...baseCandidate,
        meaningfulDeltaReasons: ["odds_move"],
      };
      const previousSnapshot = buildHolderResearchDecisionSnapshot({
        ...candidate,
        market: { ...candidate.market, yesProbability: 0.65 },
      });
      const output = buildDeterministicHolderResearchDecision(candidate, p);
      assert.equal(output.status, "PUBLISH");
      let insertAttempted = false;
      const client = {
        query: async (sql: string) => {
          if (sql.includes("select true as exists")) {
            return { rows: [{ exists: true }], rowCount: 1 };
          }
          if (/select\s+n\.id[\s\S]*from ai_notes n/.test(sql)) {
            return {
              rows: [
                {
                  created_at: new Date("2000-01-01T00:00:00.000Z"),
                  decision_snapshot: previousSnapshot,
                  id: "00000000-0000-4000-8000-000000000111",
                  revision_number: 0,
                  root_note_id: "00000000-0000-4000-8000-000000000111",
                  status: "active",
                },
              ],
              rowCount: 1,
            };
          }
          if (sql.includes("insert into ai_notes")) insertAttempted = true;
          return { rows: [], rowCount: 0 };
        },
      };

      const stats = await persistHolderResearchNotes(client as never, {
        decisions: [{ candidate, modelMeta: {}, output }],
        policy: p,
        runnerRunId: "holder-research-duplicate-delta",
      });

      assert.equal(stats.persisted, 0);
      assert.equal(stats.rejected, 1);
      assert.equal(stats.rejectedByReason.duplicate_delta, 1);
      assert.deepEqual(stats.outcomesByKey[candidate.key], {
        status: "rejected",
        reason: "duplicate_delta",
      });
      assert.equal(insertAttempted, false);
    },
  },
  {
    name: "model output parser repairs minor strict-json drift",
    run: () => {
      const parsed = parseHolderResearchAgentOutputV1({
        version: "holder_research_v1",
        status: "CONTEXT",
        bucket: "sharp_side",
        confidence: 0.7,
        signal_type: "update",
        direction: "mixed",
        headline: "Sharp holder context",
        summary:
          "A sharp holder signal exists, but this test intentionally keeps the body compact.",
        rationale: "x".repeat(600),
        evidence_ids: ["market:1"],
        caveats:
          "No public context found; this may be private information or noise.",
        extra: "ignored",
      });
      assert.equal(parsed.rationale.length <= 260, true);
      assert.equal(parsed.execution_priority, "normal");
      assert.deepEqual(parsed.caveats, [
        "No public context found; this may be private information or noise.",
      ]);
    },
  },
  {
    name: "optional public Context is accepted only when complete and does not invalidate the main decision",
    run: () => {
      const base = {
        version: "holder_research_v1",
        status: "CONTEXT",
        bucket: "sharp_side",
        confidence: 0.65,
        signal_type: "update",
        direction: "mixed",
        headline: "Holder positioning remains divided",
        summary:
          "Two holder groups disagree on the same contract and the result is still uncertain.",
        rationale:
          "The available evidence supports monitoring rather than a directional claim.",
        evidence_ids: ["market:1"],
        caveats: [],
      };
      const complete = parseHolderResearchAgentOutputV1({
        ...base,
        public_context: {
          headline: "Holders disagree on this market",
          summary:
            "Strong holders occupy both sides of the contract, leaving a useful but non-directional observation.",
          caveats: ["This does not identify who will win."],
          reason: "holder_disagreement",
          evidence_ids: ["market:1"],
          source_urls: [],
        },
      });
      assert.equal(complete.status, "CONTEXT");
      assert.equal(complete.public_context?.reason, "holder_disagreement");
      const malformed = parseHolderResearchAgentOutputV1({
        ...base,
        public_context: { headline: "Incomplete" },
      });
      assert.equal(malformed.status, "CONTEXT");
      assert.equal(malformed.public_context, null);
    },
  },
  {
    name: "public explanation context requires a verified source while holder-only context does not",
    run: async () => {
      const candidate = sharpMinorityCandidate();
      const evidenceId = candidate.evidence[0]?.id;
      assert.ok(evidenceId);
      const sourceUrl = "https://twitter.com/i/web/status/123456789";
      const context: NonNullable<
        HolderResearchAgentOutputV1["public_context"]
      > = {
        headline: "A public update explains the market move",
        summary:
          "A reported update may explain this market move, but the contract outcome remains uncertain.",
        caveats: ["The outcome is not settled."],
        reason: "public_explanation",
        evidence_ids: [evidenceId],
        source_urls: [],
      };
      const modelMeta = {
        external_research: {
          status: "ok",
          verdict: "unknown",
          timing: "unknown",
          summary: "A source was checked.",
          citations: [
            { title: "Verified report", url: sourceUrl, publishedAt: null },
          ],
          comparableOdds: null,
        },
      };
      let queries = 0;
      const storedContexts: Record<string, unknown>[] = [];
      const storedSourceCitations: unknown[] = [];
      const client = {
        query: async (sql: string, params: unknown[] = []) => {
          queries += 1;
          if (sql.includes("insert into ai_notes")) {
            const storedContext = (
              JSON.parse(String(params[6])) as {
                publicContextV1: Record<string, unknown>;
              }
            ).publicContextV1;
            storedContexts.push(storedContext);
            storedSourceCitations.push(
              (JSON.parse(String(params[7])) as Record<string, unknown>)
                .public_source_citations,
            );
          }
          return { rows: [], rowCount: 0 };
        },
      };
      const persist = (publicContext: typeof context) =>
        persistHolderResearchPublicContext(client as never, {
          runnerRunId: "holder-context-citations-test",
          decision: {
            candidate,
            modelMeta,
            output: publishOutput(candidate, {
              status: "CONTEXT",
              public_context: publicContext,
            }),
          },
        });

      assert.equal(await persist(context), "invalid");
      assert.equal(queries, 0);
      assert.equal(
        await persist({ ...context, source_urls: [sourceUrl] }),
        "unchanged",
      );
      assert.equal(queries > 0, true);
      assert.deepEqual(storedContexts.at(-1)?.source_urls, [sourceUrl]);
      assert.deepEqual(storedSourceCitations.at(-1), [
        { title: "Verified report", url: sourceUrl, publishedAt: null },
      ]);
      queries = 0;
      assert.equal(
        await persist({
          ...context,
          source_urls: ["https://x.com/hunch/status/123456789"],
        }),
        "unchanged",
      );
      assert.equal(queries > 0, true);
      assert.deepEqual(storedContexts.at(-1)?.source_urls, [sourceUrl]);
      queries = 0;
      assert.equal(
        await persist({
          ...context,
          source_urls: ["https://x.com/hunch/status/987654321"],
        }),
        "invalid",
      );
      assert.equal(queries, 0);
      assert.equal(
        await persist({
          ...context,
          source_urls: ["https://example.com/hunch/status/123456789"],
        }),
        "invalid",
      );
      assert.equal(queries, 0);
      queries = 0;
      assert.equal(
        await persist({
          ...context,
          reason: "holder_disagreement",
          headline: "Holders disagree on this market",
        }),
        "unchanged",
      );
      assert.equal(queries > 0, true);
    },
  },
  {
    name: "unchanged public Context enriches only selected source metadata without a new revision",
    run: async () => {
      const candidate = sharpMinorityCandidate();
      const evidenceId = candidate.evidence[0]?.id;
      assert.ok(evidenceId);
      const sourceUrl = "https://example.com/selected-report";
      const publicContext: NonNullable<
        HolderResearchAgentOutputV1["public_context"]
      > = {
        headline: "Public report adds market context",
        summary:
          "The report provides context while the outcome stays uncertain.",
        caveats: [],
        reason: "public_explanation",
        evidence_ids: [evidenceId],
        source_urls: [sourceUrl],
      };
      const modelMeta = {
        external_research: {
          status: "ok",
          verdict: "unknown",
          timing: "unknown",
          summary: "Reports were checked.",
          citations: [
            {
              title: "Selected report",
              url: sourceUrl,
              publishedAt: "2026-09-25T12:00:00.000Z",
            },
            {
              title: "Unselected report",
              url: "https://example.com/other-report",
              publishedAt: null,
            },
          ],
          comparableOdds: null,
        },
      };
      let storedFingerprint: string | null = null;
      const metadataUpdates: Array<{ sql: string; params: unknown[] }> = [];
      const client = {
        query: async (sql: string, params: unknown[] = []) => {
          if (sql.includes("metrics->>'publicFingerprint' as fingerprint")) {
            return {
              rows: storedFingerprint
                ? [
                    {
                      id: "be2387fa-9f17-4c03-a802-0ccb7f20a617",
                      note_type: "context",
                      status: "active",
                      fingerprint: storedFingerprint,
                    },
                  ]
                : [],
            };
          }
          if (sql.includes("insert into ai_notes")) {
            storedFingerprint = (
              JSON.parse(String(params[6])) as { publicFingerprint: string }
            ).publicFingerprint;
            return { rows: [] };
          }
          if (sql.includes("set model_meta = jsonb_set")) {
            metadataUpdates.push({ sql, params });
          }
          return { rows: [] };
        },
      };
      const persist = () =>
        persistHolderResearchPublicContext(client as never, {
          runnerRunId: "holder-context-metadata-enrichment-test",
          decision: {
            candidate,
            modelMeta,
            output: publishOutput(candidate, {
              status: "CONTEXT",
              public_context: publicContext,
            }),
          },
        });

      assert.equal(await persist(), "unchanged");
      assert.equal(metadataUpdates.length, 0);
      assert.equal(await persist(), "unchanged");
      assert.equal(metadataUpdates.length, 1);
      assert.ok(metadataUpdates[0]);
      assert.doesNotMatch(metadataUpdates[0].sql, /updated_at|revision/i);
      assert.deepEqual(JSON.parse(String(metadataUpdates[0].params[1])), [
        {
          title: "Selected report",
          url: sourceUrl,
          publishedAt: "2026-09-25T12:00:00.000Z",
        },
      ]);
    },
  },
  {
    name: "model output parser ignores legacy high-conviction execution priority",
    run: () => {
      const parsed = parseHolderResearchAgentOutputV1({
        version: "holder_research_v1",
        status: "PUBLISH",
        bucket: "sharp_side",
        confidence: 0.82,
        signal_type: "update",
        direction: "up",
        headline: "Sharp holder signal",
        summary:
          "A strong holder is backing the market side while price remains actionable.",
        rationale: "Holder evidence clears the publish quality gate.",
        execution_priority: "high_conviction",
        execution_priority_reason:
          "Clean holder evidence, aligned side, and actionable price.",
        evidence_ids: ["market:1"],
        caveats: [],
      });
      assert.equal(parsed.execution_priority, "normal");
      assert.equal(parsed.execution_priority_reason, "");

      const context = parseHolderResearchAgentOutputV1({
        ...parsed,
        status: "CONTEXT",
        execution_priority: "high_conviction",
      });
      assert.equal(context.execution_priority, "normal");
      assert.equal(context.execution_priority_reason, "");
    },
  },
  {
    name: "resolved evaluator writes outcome metadata for closed holder notes",
    run: async () => {
      const p = policy();
      const updates: Array<Record<string, unknown>> = [];
      let selectSql = "";
      const db = {
        query: async (sql: string, params?: unknown[]) => {
          if (/select\s+n\.id\s+as\s+note_id/i.test(sql)) {
            selectSql = sql;
            return {
              rows: [
                {
                  note_id: "00000000-0000-4000-8000-000000000081",
                  direction: "down",
                  confidence: 0.74,
                  created_at: new Date("2026-01-01T00:00:00.000Z"),
                  metrics: {
                    market: { yesProbability: 0.52 },
                  },
                  model_meta: {
                    primary_holder_credentials: {
                      mode: "single_holder",
                      primaryHolder: {
                        positionUsd: 32_000,
                        pnl30dUsd: 120_000,
                        openPnlUsd: 1_000,
                      },
                    },
                  },
                  market_id: "polymarket:resolved",
                  market_title: "Mexico",
                  event_title: "World Cup: Czechia vs. Mexico",
                  category: "Sports",
                  close_time: new Date("2026-01-01T03:00:00.000Z"),
                  expiration_time: null,
                  best_bid: 0.999,
                  best_ask: 1,
                  last_price: 1,
                  resolved_outcome: "YES",
                  resolved_outcome_pct: null,
                  accepting_orders: false,
                },
              ],
            };
          }
          if (/update\s+ai_notes/i.test(sql)) {
            updates.push(
              JSON.parse(String(params?.[1])) as Record<string, unknown>,
            );
            return { rows: [] };
          }
          return { rows: [] };
        },
      } as unknown as import("pg").PoolClient;

      const stats = await evaluateResolvedHolderResearchNotes(db, p);
      assert.equal(stats.considered, 1);
      assert.equal(stats.evaluated, 1);
      assert.equal(stats.wrong, 1);
      assert.match(selectSql, /not \(coalesce\(n\.metrics/i);
      assert.match(selectSql, /resolvedEvaluation,outcome/i);
      assert.equal(updates[0]?.outcome, "wrong");
      assert.equal(updates[0]?.marketType, "single_game_sports");
      assert.equal(updates[0]?.marketSegment, "sports_soccer_game");
      assert.equal(updates[0]?.sideAdjustedPriceDelta, -0.48);
    },
  },
  {
    name: "resolved evaluator skips unchanged evaluation writes",
    run: async () => {
      const p = policy();
      let updateCount = 0;
      const db = {
        query: async (sql: string) => {
          if (/select\s+n\.id\s+as\s+note_id/i.test(sql)) {
            return {
              rows: [
                {
                  note_id: "00000000-0000-4000-8000-000000000082",
                  direction: "down",
                  confidence: 0.74,
                  created_at: new Date("2026-01-01T00:00:00.000Z"),
                  metrics: {
                    market: { yesProbability: 0.52 },
                    resolvedEvaluation: {
                      version: 2,
                      evaluatedAt: "2026-01-02T00:00:00.000Z",
                      outcome: "wrong",
                      signalSide: "NO",
                      direction: "down",
                      confidence: 0.74,
                      marketId: "polymarket:resolved",
                      marketSegment: "sports_soccer_game",
                      marketType: "single_game_sports",
                      hoursToCloseAtNote: 3,
                      noteYesProbability: 0.52,
                      finalYesProbability: 1,
                      priceDelta: 0.48,
                      sideAdjustedPriceDelta: -0.48,
                      resolvedOutcome: "YES",
                      resolvedOutcomePct: null,
                      acceptingOrders: false,
                      actorMode: "single_holder",
                      primaryHolderPositionUsd: 32_000,
                      primaryHolderPnl30dUsd: 120_000,
                      primaryHolderOpenPnlUsd: 1_000,
                    },
                  },
                  model_meta: {
                    primary_holder_credentials: {
                      mode: "single_holder",
                      primaryHolder: {
                        positionUsd: 32_000,
                        pnl30dUsd: 120_000,
                        openPnlUsd: 1_000,
                      },
                    },
                  },
                  market_id: "polymarket:resolved",
                  market_title: "Mexico",
                  event_title: "World Cup: Czechia vs. Mexico",
                  category: "Sports",
                  close_time: new Date("2026-01-01T03:00:00.000Z"),
                  expiration_time: null,
                  best_bid: 0.999,
                  best_ask: 1,
                  last_price: 1,
                  resolved_outcome: "YES",
                  resolved_outcome_pct: null,
                  accepting_orders: false,
                },
              ],
            };
          }
          if (/update\s+ai_notes/i.test(sql)) {
            updateCount += 1;
            return { rows: [], rowCount: 1 };
          }
          return { rows: [] };
        },
      } as unknown as import("pg").PoolClient;

      const stats = await evaluateResolvedHolderResearchNotes(db, p);
      assert.equal(stats.considered, 1);
      assert.equal(stats.evaluated, 0);
      assert.equal(stats.wrong, 1);
      assert.equal(updateCount, 0);
    },
  },
  {
    name: "resolved evaluator does not infer outcome from non-terminal closed price",
    run: async () => {
      const p = policy();
      const updates: Array<Record<string, unknown>> = [];
      const db = {
        query: async (sql: string, params?: unknown[]) => {
          if (/select\s+n\.id\s+as\s+note_id/i.test(sql)) {
            return {
              rows: [
                {
                  note_id: "00000000-0000-4000-8000-000000000083",
                  direction: "up",
                  confidence: 0.74,
                  created_at: new Date("2026-01-01T00:00:00.000Z"),
                  metrics: {
                    market: { yesProbability: 0.48 },
                  },
                  model_meta: {
                    primary_holder_credentials: {
                      mode: "single_holder",
                      primaryHolder: {
                        positionUsd: 32_000,
                        pnl30dUsd: 120_000,
                        openPnlUsd: 1_000,
                      },
                    },
                  },
                  market_id: "polymarket:closed-without-resolution",
                  market_title: "Closed without resolution",
                  event_title: "Closed event",
                  category: "Sports",
                  close_time: new Date("2026-01-01T03:00:00.000Z"),
                  expiration_time: null,
                  best_bid: 0.58,
                  best_ask: 0.62,
                  last_price: 0.6,
                  resolved_outcome: null,
                  resolved_outcome_pct: null,
                  accepting_orders: false,
                },
              ],
            };
          }
          if (/update\s+ai_notes/i.test(sql)) {
            updates.push(
              JSON.parse(String(params?.[1])) as Record<string, unknown>,
            );
            return { rows: [], rowCount: 1 };
          }
          return { rows: [] };
        },
      } as unknown as import("pg").PoolClient;

      const stats = await evaluateResolvedHolderResearchNotes(db, p);
      assert.equal(stats.considered, 1);
      assert.equal(stats.evaluated, 1);
      assert.equal(stats.unknown, 1);
      assert.equal(updates[0]?.outcome, "unknown");
      assert.equal(updates[0]?.finalYesProbability, null);
      assert.equal(updates[0]?.sideAdjustedPriceDelta, null);
    },
  },
  {
    name: "holder research policy is a separate runtime policy with external search budget",
    run: async () => {
      assert.equal(
        getIntelPolicyDefaults("holder_research").model,
        "openai/gpt-6-sol",
      );

      const db = {
        query: async (_sql: string) => ({
          rows: [
            {
              id: "00000000-0000-0000-0000-000000000099",
              policy_key: "holder_research",
              effective_at: new Date("2026-01-02T00:00:00.000Z"),
              payload: {
                enabled: true,
                dryRun: "false",
                pipelineV2Mode: "research",
                externalSearchEnabled: "true",
                maxExternalSearchCallsPerRun: 5,
                forceExternalSearchForInvestigations: "false",
                externalSearchMinScore: 0.8,
                triageEnabled: "true",
                triageModel: "openai/gpt-5.4",
                triageBatchSize: 12,
                triageMaxBatchesPerRun: 3,
                triageMaxOutputTokens: 900,
                movementContextEnabled: "false",
                holderEntryContextEnabled: "false",
                promptHoldersLimit: 3,
                promptFormat: "compact_json",
                minTriageInvestigatePriority: 0.7,
                qualityGateEnabled: "true",
                resolvedEvaluationEnabled: "true",
                resolvedEvaluationLookbackHours: 72,
                performanceAuditEnabled: "true",
                performanceAuditLookbackHours: 96,
                performanceAuditMaxNotesPerRun: 250,
                performanceAuditIncludeOpen: "true",
                performanceAuditApproxEntryBeforeHours: 12,
                performanceAuditApproxEntryAfterHours: 1,
                performanceCalibrationMinSamples: 10,
                performanceCalibrationMinResolvedSamples: 12,
                performanceCalibrationMinPatternSamples: 4,
                performanceCalibrationMaxNearTradeMinutes: 90,
                performanceCalibrationUseOpenNotes: "true",
                performanceCalibrationMinOpenAgeHours: 36,
                performanceCalibrationMinOpenMovePp: 0.08,
                performanceCalibrationDedupMarketSide: "false",
                calibrationMemoEnabled: "false",
                preTriageActionabilityEnabled: "false",
                supportOnlyBuckets: ["recent_flow", "event_bridge"],
                selectionEventDiversityEnabled: "false",
                selectionEventSoftCapPerEvent: 4,
                selectionExpiryBoostEnabled: "false",
                selectionExpirySoonHours: 24,
                selectionExpiryNearHours: 96,
                selectionExpiryFarHours: 240,
                selectionExpiryBoostMax: 0.04,
                singleGameSportsStrictMode: "true",
                singleGameSportsMinHolderUsd: 30_000,
                singleGameSportsMinEdge: 0.2,
                singleGameSportsMinSamples: 30,
                singleGameSportsMinWinRate: 0.7,
                singleGameSportsRequirePositivePnl: "false",
                priceAgainstSignalBlockPp: 0.08,
                maxAgentCallsPerRun: 100,
                estimatedTriageCallCostUsd: 0.02,
                maxOutputTokens: 1,
              },
              created_by: null,
              created_at: new Date("2026-01-02T00:00:00.000Z"),
            },
          ],
        }),
      } as import("./db.js").DbQuery;

      const resolved = await resolveIntelPolicy(db, "holder_research");
      assert.equal(resolved.source, "db");
      assert.equal(resolved.effective.enabled, true);
      assert.equal(resolved.effective.dryRun, false);
      assert.equal(resolved.defaults.pipelineV2Mode, "shadow");
      assert.equal(resolved.effective.pipelineV2Mode, "research");
      assert.equal(resolved.defaults.maxOutputTokens, 3_600);
      assert.equal(resolved.defaults.estimatedCallCostUsd, 0.08);
      assert.equal(resolved.defaults.estimatedTriageCallCostUsd, 0.01);
      assert.equal(resolved.defaults.model, "openai/gpt-6-sol");
      assert.equal(resolved.defaults.triageModel, "openai/gpt-6-luna");
      assert.equal(resolved.effective.externalSearchEnabled, true);
      assert.equal(resolved.effective.maxExternalSearchCallsPerRun, 5);
      assert.equal(resolved.defaults.externalSearchMaxTurns, 8);
      assert.equal(resolved.defaults.externalSearchMaxOutputTokens, 2_400);
      assert.equal(resolved.effective.externalSearchMaxTurns, 8);
      assert.equal(resolved.effective.externalSearchMaxOutputTokens, 2_400);
      assert.equal(
        resolved.defaults.forceExternalSearchForInvestigations,
        true,
      );
      assert.equal(
        resolved.effective.forceExternalSearchForInvestigations,
        false,
      );
      assert.equal(resolved.effective.externalSearchMinScore, 0.8);
      assert.equal(resolved.defaults.triageEnabled, true);
      assert.equal(resolved.defaults.jevPreTriageEnabled, true);
      assert.equal(resolved.effective.jevPreTriageEnabled, true);
      assert.equal(resolved.defaults.backgroundContextEnabled, true);
      assert.equal(resolved.effective.backgroundContextEnabled, true);
      assert.equal(
        getIntelPolicySchema("holder_research").parse({
          jevPreTriageEnabled: "false",
        }).jevPreTriageEnabled,
        false,
      );
      assert.equal(resolved.defaults.triageBatchSize, 8);
      assert.equal(resolved.defaults.triageMaxOutputTokens, 2_000);
      assert.equal(resolved.effective.triageEnabled, true);
      assert.equal(resolved.effective.triageModel, "openai/gpt-5.4");
      assert.equal(resolved.effective.triageBatchSize, 12);
      assert.equal(resolved.effective.triageMaxBatchesPerRun, 3);
      assert.equal(resolved.effective.triageMaxOutputTokens, 900);
      assert.equal(resolved.effective.movementContextEnabled, false);
      assert.equal(resolved.effective.holderEntryContextEnabled, false);
      assert.equal(resolved.effective.promptHoldersLimit, 3);
      assert.equal(resolved.effective.promptFormat, "compact_json");
      assert.equal(resolved.effective.minTriageInvestigatePriority, 0.7);
      assert.equal(resolved.defaults.qualityGateEnabled, true);
      assert.equal(resolved.defaults.resolvedEvaluationEnabled, true);
      assert.equal(resolved.effective.resolvedEvaluationLookbackHours, 72);
      assert.equal(resolved.effective.performanceAuditEnabled, true);
      assert.equal(resolved.effective.performanceAuditLookbackHours, 96);
      assert.equal(resolved.effective.performanceAuditMaxNotesPerRun, 250);
      assert.equal(resolved.effective.performanceAuditIncludeOpen, true);
      assert.equal(
        resolved.effective.performanceAuditApproxEntryBeforeHours,
        12,
      );
      assert.equal(resolved.effective.performanceAuditApproxEntryAfterHours, 1);
      assert.equal(resolved.effective.performanceCalibrationMinSamples, 10);
      assert.equal(
        resolved.effective.performanceCalibrationMinResolvedSamples,
        12,
      );
      assert.equal(
        resolved.effective.performanceCalibrationMinPatternSamples,
        4,
      );
      assert.equal(
        resolved.effective.performanceCalibrationMaxNearTradeMinutes,
        90,
      );
      assert.equal(
        "performanceCalibrationUseOpenNotes" in resolved.effective,
        false,
      );
      assert.equal(
        "performanceCalibrationMinOpenAgeHours" in resolved.effective,
        false,
      );
      assert.equal(
        "performanceCalibrationMinOpenMovePp" in resolved.effective,
        false,
      );
      assert.equal(
        resolved.effective.performanceCalibrationDedupMarketSide,
        false,
      );
      assert.equal(resolved.effective.calibrationMemoEnabled, false);
      assert.equal(resolved.defaults.preTriageActionabilityEnabled, true);
      assert.deepEqual(resolved.defaults.supportOnlyBuckets, [
        "recent_flow",
        "event_bridge",
        "concentration_risk",
        "clean_disagreement",
      ]);
      assert.equal(resolved.defaults.selectionEventDiversityEnabled, true);
      assert.equal(resolved.defaults.selectionEventSoftCapPerEvent, 2);
      assert.equal(resolved.defaults.selectionExpiryBoostEnabled, true);
      assert.equal(resolved.defaults.selectionExpirySoonHours, 72);
      assert.equal(resolved.defaults.selectionExpiryNearHours, 168);
      assert.equal(resolved.defaults.selectionExpiryFarHours, 720);
      assert.equal(resolved.defaults.selectionExpiryBoostMax, 0.08);
      assert.equal(resolved.defaults.minPublishEntryPrice, 0.1);
      assert.equal(resolved.defaults.maxPublishHorizonHours, 24 * 30);
      assert.equal(resolved.defaults.sportsOutrightPublishMode, "context_only");
      assert.equal(resolved.defaults.quotaSharpSide, 2);
      assert.equal(resolved.defaults.quotaSharpMinority, 1);
      assert.equal(resolved.defaults.quotaRecentFlow, 0);
      assert.equal(resolved.defaults.quotaEventBridge, 0);
      assert.equal(resolved.effective.preTriageActionabilityEnabled, false);
      assert.deepEqual(resolved.effective.supportOnlyBuckets, [
        "recent_flow",
        "event_bridge",
      ]);
      assert.equal(resolved.effective.selectionEventDiversityEnabled, false);
      assert.equal(resolved.effective.selectionEventSoftCapPerEvent, 4);
      assert.equal(resolved.effective.selectionExpiryBoostEnabled, false);
      assert.equal(resolved.effective.selectionExpirySoonHours, 24);
      assert.equal(resolved.effective.selectionExpiryNearHours, 96);
      assert.equal(resolved.effective.selectionExpiryFarHours, 240);
      assert.equal(resolved.effective.selectionExpiryBoostMax, 0.04);
      assert.equal(resolved.effective.singleGameSportsMinHolderUsd, 30_000);
      assert.equal(resolved.effective.singleGameSportsMinEdge, 0.2);
      assert.equal(resolved.effective.singleGameSportsMinSamples, 30);
      assert.equal(resolved.effective.singleGameSportsMinWinRate, 0.7);
      assert.equal(
        resolved.effective.singleGameSportsRequirePositivePnl,
        false,
      );
      assert.equal(resolved.effective.estimatedTriageCallCostUsd, 0.02);
      assert.equal(resolved.effective.priceAgainstSignalBlockPp, 0.08);
      assert.equal(resolved.effective.maxAgentCallsPerRun, 100);
      assert.equal(resolved.effective.maxOutputTokens, 100);
    },
  },
  {
    name: "Fed macro is not a crypto-single blocker but Bitcoin still is",
    run: () => {
      const p = policy({
        maxPublishHorizonHours: 720,
        preTriageActionabilityEnabled: true,
      });
      const fed = longHorizonCandidate(p);
      const fedQuality = buildHolderResearchQualityAssessment(fed, p);
      assert.equal(fedQuality.marketSegment, "macro_rates");
      assert.equal(
        fedQuality.riskTags.includes("unsupported_crypto_single"),
        false,
      );
      assert.deepEqual(
        buildHolderResearchCandidateActionability(fed, p)
          .likelyFinalGateBlockers,
        ["publish_horizon_too_long"],
      );
      const bitcoin = {
        ...fed,
        market: {
          ...fed.market,
          category: "Crypto",
          marketTitle: "Bitcoin above $100000 by December?",
          eventTitle: "Bitcoin price targets",
        },
      };
      assert.equal(
        buildHolderResearchQualityAssessment(bitcoin, p).riskTags.includes(
          "unsupported_crypto_single",
        ),
        true,
      );
    },
  },
  {
    name: "holder runner lock renews and releases only its own token",
    run: async () => {
      let currentOwner: string | null = "run-a";
      let renewedTtlMs = 0;
      const redis = {
        eval: async (
          script: string,
          options: { keys: string[]; arguments: string[] },
        ) => {
          assert.deepEqual(options.keys, ["holder-test-lock"]);
          assert.match(script, /redis\.call\('GET', KEYS\[1\]\)/);
          if (options.arguments[0] !== currentOwner) return 0;
          if (script.includes("PEXPIRE")) {
            renewedTtlMs = Number(options.arguments[1]);
            return 1;
          }
          assert.match(script, /redis\.call\('DEL', KEYS\[1\]\)/);
          currentOwner = null;
          return 1;
        },
      };
      assert.equal(
        await renewHolderResearchRunLock({
          redis,
          key: "holder-test-lock",
          owner: "run-a",
          ttlMs: 300_000,
        }),
        true,
      );
      assert.equal(renewedTtlMs, 300_000);
      currentOwner = "run-b";
      assert.equal(
        await renewHolderResearchRunLock({
          redis,
          key: "holder-test-lock",
          owner: "run-a",
          ttlMs: 300_000,
        }),
        false,
      );
      await releaseHolderResearchRunLock({
        redis,
        key: "holder-test-lock",
        owner: "run-a",
      });
      assert.equal(currentOwner, "run-b");
      await releaseHolderResearchRunLock({
        redis,
        key: "holder-test-lock",
        owner: "run-b",
      });
      assert.equal(currentOwner, null);
    },
  },
  {
    name: "A material fresh small-side increase is Jev research only, never a publication",
    run: async () => {
      const p = policy({
        minScore: 0,
        minSidePositionUsd: 25_000,
        preTriageActionabilityEnabled: true,
      });
      const now = new Date();
      const m = market();
      m.sides.NO.usd = 15750;
      m.sides.NO.sharpUsd = 15750;
      const h = m.holders[0];
      h.positionUsd = 15750;
      h.discoveryActivity = {
        action: "BUY",
        at: now.toISOString(),
        usd: 11874,
        lastSeen: null,
      };
      const find = () =>
        buildHolderResearchCandidatesFromMarket(m, p, now).find(
          (c) => c.researchOnly,
        );
      const c = find();
      assert.ok(c);
      assert.equal(c.side, "NO");
      assert.deepEqual(
        selectHolderResearchJevShortlist({
          candidates: [c],
          baseline: [],
          policy: p,
        }),
        [c],
      );
      assert.equal(selectHolderResearchCandidates([c], p).selected.length, 0);
      assert.equal(
        applyHolderResearchPublishQualityGate({
          candidate: c,
          policy: p,
          output: publishOutput(c),
        }).status,
        "CONTEXT",
      );
      h.discoveryActivity.action = "SELL";
      assert.equal(find(), undefined);
      h.discoveryActivity.action = "BUY";
      h.discoveryActivity.lastSeen = now.toISOString();
      assert.equal(find(), undefined);
      h.discoveryActivity.lastSeen = null;
      h.discoveryActivity.usd = 2;
      assert.equal(find(), undefined);
      h.discoveryActivity.usd = 11874;
      h.mmSuspected = true;
      assert.equal(find(), undefined);
      h.mmSuspected = false;
      h.discoveryActivity.at = "2001-01-01T00:00:00Z";
      assert.equal(find(), undefined);
    },
  },
  {
    name: "A fresh exact buy at 5–10 cents can use spare triage, never a publication waiver",
    run: async () => {
      const p = policy({
        minPublishEntryPrice: 0.1,
        jevPreTriageEnabled: true,
        triageEnabled: true,
        preTriageActionabilityEnabled: true,
      });
      const now = new Date(),
        at = now.toISOString();
      const mover = holder("NO", {
        positionUsd: 32000,
        positionShares: 400000,
        positionSnapshotAt: at,
        currentPrice: 0.08,
        discoveryActivity: {
          at,
          availableAt: at,
          action: "BUY",
          deltaShares: 90000,
          usd: 7200,
          lastSeen: null,
        },
      });
      const sample = (ask: number) => {
        const c = buildHolderResearchCandidatesFromMarket(
          market({
            holders: [mover],
            yesProbability: 1 - ask,
            livePriceCheck: {
              checkedAt: at,
              blockersBySide: { YES: [], NO: [] },
              fresh: true,
              sideBuyPrices: { YES: 1 - ask, NO: ask },
              tokenIds: ["yes", "no"],
              yesProbability: 1 - ask,
              tops: {
                YES: null,
                NO: { ask, bid: ask - 0.001, asOf: at, tokenId: "no" },
              },
            },
          }),
          p,
          now,
        ).find((x) => x.bucket === "sharp_side" && x.side === "NO");
        assert.ok(c);
        c.discovery = holderDiscovery(c, p, undefined, +now);
        c.publicationHistory = { status: "ok", items: [] };
        return c;
      };
      const short = (c: ReturnType<typeof sample>) =>
        selectHolderResearchJevShortlist({
          baseline: [],
          candidates: [c],
          policy: p,
          now,
        })[0];
      assert.equal(short(sample(0.049)), undefined);
      assert.equal(short(sample(0.05))?.lowPriceReview, true);
      assert.equal(short(sample(0.1)), undefined);
      // Real SQL gives the change first, quantities only after comparison.
      const bare = sample(0.099);
      bare.market.holders = [
        {
          ...mover,
          positionShares: null,
          positionSnapshotAt: null,
          currentPrice: null,
        },
      ];
      assert.equal(short(bare), undefined);
      const preview = selectHolderResearchJevShortlist({
        baseline: [],
        candidates: [bare],
        policy: p,
        now,
        beforeComparison: true,
      })[0];
      assert.ok(preview?.lowPriceReview);
      preview.comparisonPositions = [
        {
          walletId: mover.walletId,
          side: "NO",
          observedAt: at,
          positionShares: 400000,
          currentPrice: 0.08,
          strong: true,
        },
      ];
      assert.ok(short(preview)?.lowPriceReview);
      assert.ok(preview.comparisonPositions[0]);
      preview.comparisonPositions.push({
        ...preview.comparisonPositions[0],
        side: "YES",
        positionShares: 2000,
      });
      assert.equal(short(preview), undefined);
      preview.comparisonPositions.pop();
      const cache = {
        enabled: true,
        status: "ok" as const,
        checked: 0,
        skipped: 0,
        rechecked: 0,
        written: 0,
        errors: 0,
        dryRun: false,
      };
      const writes: string[] = [];
      const input = {
        candidate: preview,
        policy: { ...p, decisionCacheEnabled: true, dryRun: false },
        callModel: true,
        output: { status: "SKIP" as const, rationale: "Not now." },
        decisionCache: cache,
        redis: {
          get: async () => null,
          set: async (k: string) => {
            writes.push(k);
            return "OK";
          },
        },
      };
      await maybeWriteDecisionCache({ ...input, stage: "triage" });
      assert.equal(writes.length, 0);
      const crossed = sample(0.101);
      assert.equal(crossed.thesisKey, preview.thesisKey);
      assert.ok(
        buildHolderResearchCandidateActionability(crossed, p)
          .isPrimaryResearchCandidate,
      );
      await maybeWriteDecisionCache({
        ...input,
        candidate: crossed,
        stage: "final",
      });
      assert.equal(writes.length, 1);
      const c = sample(0.078);
      const lead = short(c);
      assert.ok(lead?.lowPriceReview);
      assert.equal(holderPaidResearchBlocked(lead, p, now), true);
      assert.notEqual(
        applyHolderResearchPublishQualityGate({
          candidate: lead,
          policy: p,
          output: publishOutput(lead),
        }).status,
        "PUBLISH",
      );
      const ballot = await chooseHolderResearchJevCandidates({
        candidates: [lead],
        policy: p,
        apiKey: "test",
        now,
        fetchImpl: async () =>
          Response.json({
            model: HOLDER_RESEARCH_JEV_MODEL,
            usage: { cost: 0 },
            answers: {
              preselect: {
                type: "choice",
                choice: "A",
                confidence: 0.42,
                probabilities: { A: 0.6, none: 0.4 },
              },
              why_A: { type: "choice", choice: "specific_lead" },
            },
          }),
      });
      assert.deepEqual(ballot.selectedKeys, []);
      const vote = ballot.votes[0];
      assert.ok(vote);
      assert.equal(vote.round, "price");
      const standard = sample(0.55);
      assert.equal(earlyPriceLast([lead, standard])[0], standard);
      assert.equal(
        orderHolderBackgroundChecks([], [lead, standard], new Map())[0],
        standard,
      );
      let groups = 0;
      const refill = await chooseHolderResearchJevCandidates({
        candidates: Array.from({ length: 5 }, (_, i) => ({
          ...lead,
          key: "cheap" + i,
        })),
        maxSelections: 1,
        maxCalls: 2,
        policy: p,
        apiKey: "test",
        now,
        fetchImpl: async () => {
          const first = ++groups === 1;
          return Response.json({
            model: HOLDER_RESEARCH_JEV_MODEL,
            usage: { cost: 0 },
            answers: {
              preselect: {
                type: "choice",
                choice: first ? "none" : "A",
                confidence: 0.8,
                probabilities: first
                  ? { A: 0.05, B: 0.05, C: 0.05, D: 0.05, none: 0.8 }
                  : { A: 0.8, none: 0.2 },
              },
            },
          });
        },
      });
      assert.deepEqual(refill.selectedKeys, ["cheap4"]);
      assert.equal(groups, 2);
      assert.equal(
        holderInvestigationReserve([lead], [], [vote], p, now)?.key,
        lead.key,
      );
      assert.equal(
        holderInvestigationReserve(
          [lead],
          [],
          [{ ...vote, reason: "none" }],
          p,
          now,
        ),
        undefined,
      );
      assert.ok(c.market.livePriceCheck);
      assert.ok(mover.discoveryActivity);
      c.market.livePriceCheck.fresh = false;
      assert.equal(short(c), undefined);
      c.market.livePriceCheck.fresh = true;
      mover.discoveryActivity.lastSeen = at;
      assert.equal(short(c), undefined);
      mover.discoveryActivity.lastSeen = null;
      mover.discoveryActivity.deltaShares = 0;
      assert.equal(short(c), undefined);
    },
  },
  {
    name: "Paid repeat search needs a change or an exact new fact, not a generic timestamp",
    run: () => {
      const p = policy();
      const now = new Date().toISOString();
      const earlier = new Date(Date.now() - 86400_000).toISOString();
      const c = sharpMinorityCandidate(p);
      c.market.livePriceCheck = {
        checkedAt: now,
        blockersBySide: { YES: [], NO: [] },
        fresh: true,
        sideBuyPrices: { YES: 0.55, NO: 0.45 },
        tokenIds: ["yes", "no"],
        yesProbability: 0.55,
        tops: {
          YES: null,
          NO: { ask: 0.45, bid: 0.44, asOf: now, tokenId: "no" },
        },
      };
      c.publicationHistory = {
        status: "ok",
        items: [
          {
            marketId: c.market.marketId,
            noteId: "anchor",
            side: "NO",
            publishedAt: earlier,
            title: "prior",
            summary: "prior",
            sideLabel: "NO",
            priceSnapshot: null,
            decisionSnapshot: null,
            externalResearch: {
              summary: "Movie release date unchanged",
              citations: [],
            },
          },
        ],
      };
      c.market.latestSharpSideActivityAt = now;
      const base = {
        candidate: c,
        policy: p,
        decision: {
          key: c.key,
          action: "skip" as const,
          reason_codes: ["editorial_repeat" as const],
          repeat_of_note_id: "anchor",
          research_need: "none" as const,
          research_question: null,
          reason: "same story",
        },
        eventHistoryAvailable: true,
        eventPublications: [],
      };
      const item: HolderBackground["items"][number] = {
        role: "external_source_summary",
        sourceUrl: "https://example.com/news",
        title: "Studio update",
        summary: "New release date announced",
        relation: "topic",
        publishedAt: now,
      };
      const withNews = (news: typeof item) =>
        decideEarlyEditorialRepeat({
          ...base,
          background: {
            role: "optional_context_not_holder_evidence",
            items: [news],
          },
        });
      assert.equal(withNews(item), "defer");
      assert.equal(withNews({ ...item, relation: "exact" }), "investigate");
      assert.equal(
        withNews({
          ...item,
          relation: "exact",
          summary: "Movie release date unchanged",
        }),
        "defer",
      );
      c.market.holders[0].discoveryActivity = {
        at: now,
        usd: 20000,
        lastSeen: null,
        action: "BUY",
      };
      assert.equal(withNews(item), "investigate");
    },
  },
  {
    name: "Jev only considers eligible uncached candidates and does not leak wallets",
    run: async () => {
      const p = policy({
        minScore: 0,
        maxPublishHorizonHours: 720,
        preTriageActionabilityEnabled: true,
      });
      const candidate = longHorizonCandidate(p);
      const shortlist = selectHolderResearchJevShortlist({
        candidates: [
          candidate,
          {
            ...candidate,
            key: "cooldown",
            market: { ...candidate.market, marketId: "cooldown-market" },
            cooldownUntil: new Date(Date.now() + 3_600_000).toISOString(),
          },
        ],
        baseline: [],
        policy: p,
      });
      assert.deepEqual(
        shortlist.map((item) => item.key),
        [candidate.key],
      );
      assert.equal(
        availableHolderResearchJevSlots(3, p),
        p.maxCandidatesPerRun - 3,
      );
      const productionLike = {
        ...p,
        triageBatchSize: 8,
        maxCandidatesPerRun: 6,
        maxAgentCallsPerRun: 2,
      };
      const effective = withPolicyOverrides(
        productionLike,
        parseHolderResearchRunArgs(["--call-model"]),
      );
      assert.equal(effective.maxCandidatesPerRun, 6);
      assert.equal(effective.maxAgentCallsPerRun, 2);
      assert.equal(availableHolderResearchJevSlots(3, effective), 3);
      assert.equal(
        availableHolderResearchJevSlots(3, {
          ...effective,
          triageBatchSize: 2,
          triageMaxBatchesPerRun: 3,
        }),
        3,
      );
      assert.equal(availableHolderResearchJevSlots(5, productionLike), 1);
      assert.equal(availableHolderResearchJevSlots(6, productionLike), 0);
      const explicitLimit = withPolicyOverrides(
        productionLike,
        parseHolderResearchRunArgs([
          "--call-model",
          "--limit",
          "3",
          "--max-agent-calls",
          "2",
        ]),
      );
      assert.equal(explicitLimit.maxCandidatesPerRun, 3);
      assert.equal(explicitLimit.maxAgentCallsPerRun, 2);
      assert.equal(availableHolderResearchJevSlots(3, explicitLimit), 0);
      const withoutTriage = withPolicyOverrides(
        { ...productionLike, triageEnabled: false },
        parseHolderResearchRunArgs(["--call-model"]),
      );
      assert.equal(withoutTriage.maxCandidatesPerRun, 2);
      const plentiful = Array.from(
        { length: 8 },
        (_, index) => `base-${index}`,
      );
      const replenished = orderHolderResearchTriageLookahead(
        plentiful,
        [],
        effective.maxCandidatesPerRun,
      )
        .filter((key) => key !== "base-0" && key !== "base-1")
        .slice(0, effective.maxCandidatesPerRun);
      assert.deepEqual(replenished, [
        "base-2",
        "base-3",
        "base-4",
        "base-5",
        "base-6",
        "base-7",
      ]);
      const firstBatch = orderHolderResearchTriageLookahead(
        plentiful.slice(0, 3),
        ["jev-0", "jev-1"],
        effective.maxCandidatesPerRun,
      );
      assert.deepEqual(firstBatch, [
        "base-0",
        "base-1",
        "base-2",
        "jev-0",
        "jev-1",
      ]);
      assert.equal(firstBatch.length, 5);
      assert.equal(
        selectHolderResearchTriageInvestigations(
          firstBatch.map((key) => ({
            candidate: { ...candidate, key },
            decision: {
              key,
              action: "investigate" as const,
              reason_codes: ["strong_actor" as const],
              research_need: "none" as const,
              reason: "Test candidate has enough evidence for research.",
              legacyPriority: 1,
            },
          })),
          { limit: effective.maxAgentCallsPerRun, useV2: true },
        ).length,
        2,
      );
      assert.equal(
        availableHolderResearchJevSlots(3, { ...p, maxCandidatesPerRun: 4 }),
        1,
      );
      const calls: string[] = [];
      const result = await chooseHolderResearchJevCandidates({
        candidates: shortlist,
        policy: p,
        apiKey: "test-key",
        fetchImpl: (async (_url, init) => {
          calls.push(String(init?.body));
          return new Response(
            JSON.stringify({
              model: HOLDER_RESEARCH_JEV_MODEL,
              usage: { cost: 0.0003 },
              answers: {
                preselect: {
                  type: "choice",
                  choice: "A",
                  confidence: 0.82,
                  probabilities: { A: 0.8, none: 0.2 },
                },
              },
            }),
            { status: 200 },
          );
        }) as typeof fetch,
      });
      assert.deepEqual(result.selectedKeys, [candidate.key]);
      assert.equal(result.votes[0]?.chargedCostUsd, 0.0003);
      const watch = { ...candidate, researchOnly: "watch_move" as const };
      const diagnostic = await chooseHolderResearchJevCandidates({
        candidates: [watch],
        policy: p,
        apiKey: "test-key",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              model: HOLDER_RESEARCH_JEV_MODEL,
              usage: { cost: 0.0003 },
              answers: {
                preselect: {
                  type: "choice",
                  choice: "A",
                  confidence: 0.82,
                  probabilities: { A: 0.8, none: 0.2 },
                },
              },
            }),
          ),
      });
      assert.equal(diagnostic.votes[0]?.round, "watch");
      assert.equal(diagnostic.votes[0]?.selectedKey, watch.key);
      assert.deepEqual(diagnostic.selectedKeys, []);
      const sportsSibling = {
        ...watch,
        key: "sport-sibling",
        researchOnly: "sports_lead" as const,
      };
      const cap = {
        ...p,
        selectionEventDiversityEnabled: true,
        selectionEventSoftCapPerEvent: 1,
      };
      assert.deepEqual(
        capHolderResearchJevEvents([watch, sportsSibling], [], cap),
        [sportsSibling],
      );
      assert.ok(holderPaidResearchBlocked(watch, p));
      assert.equal(
        holderInvestigationReserve(
          [watch],
          [],
          diagnostic.votes,
          p,
          new Date(),
        ),
        undefined,
      );
      assert.equal(result.votes[0]?.candidates[0]?.reasonSource, "batch");
      const challenge = await chooseHolderResearchJevCandidates({
        candidates: [candidate, { ...candidate, key: "other" }],
        policy: p,
        apiKey: "test",
        fetchImpl: async (_url, init) => {
          const wire = JSON.parse(String(init?.body));
          assert.ok(wire.questions.why_A && wire.questions.why_B);
          return Response.json({
            model: HOLDER_RESEARCH_JEV_MODEL,
            usage: { cost: 0 },
            answers: {
              preselect: {
                type: "choice",
                choice: "A",
                confidence: 0.9,
                probabilities: { A: 0.8, B: 0.1, none: 0.1 },
              },
              why_B: { type: "choice", choice: "no_new_fact" },
            },
          });
        },
      });
      assert.deepEqual(challenge.votes[0]?.candidates[1], {
        key: "other",
        verdict: "not_selected",
        reason: "no_new_fact",
        reasonSource: "jev",
      });
      assert.equal(calls.length, 1);
      assert.equal(JSON.parse(calls[0]).model, "typesafe/jev-1.16");
      assert.doesNotMatch(calls[0] ?? "", /walletId|publish_horizon_too_long/);
      const obsoleteModel = await chooseHolderResearchJevCandidates({
        candidates: shortlist,
        policy: p,
        apiKey: "test-key",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              model: "typesafe/jev-1.13-20260917",
              usage: { cost: 0.0003 },
              answers: {
                preselect: {
                  type: "choice",
                  choice: "A",
                  confidence: 0.82,
                  probabilities: { A: 0.8, none: 0.2 },
                },
              },
            }),
          ),
      });
      assert.deepEqual(obsoleteModel.selectedKeys, []);
      assert.equal(obsoleteModel.votes[0]?.chargedCostUsd, 0.0003);
      let groupCalls = 0;
      const laterGroup = await chooseHolderResearchJevCandidates({
        candidates: Array.from({ length: 12 }, (_, index) => ({
          ...candidate,
          key: `jev-${index}`,
        })),
        maxSelections: 2,
        maxCalls: 3,
        policy: p,
        apiKey: "test-key",
        fetchImpl: (async (_url, init) => {
          groupCalls += 1;
          const body = JSON.parse(String(init?.body)) as {
            state: Record<string, unknown>;
          };
          const labels = Object.keys(body.state);
          const choice = groupCalls === 3 ? "A" : "none";
          return new Response(
            JSON.stringify({
              model: HOLDER_RESEARCH_JEV_MODEL,
              usage: { cost: 0.0003 },
              answers: {
                preselect: {
                  type: "choice",
                  choice,
                  confidence: 0.8,
                  probabilities:
                    choice === "A"
                      ? { A: 0.65, B: 0.05, C: 0.05, D: 0.05, none: 0.2 }
                      : Object.fromEntries([
                          ...labels.map((label) => [label, 0.1]),
                          ["none", 0.6],
                        ]),
                },
              },
            }),
            { status: 200 },
          );
        }) as typeof fetch,
      });
      assert.equal(groupCalls, 3);
      assert.deepEqual(laterGroup.selectedKeys, ["jev-8"]);
      let activeCalls = 0;
      let peakCalls = 0;
      const pairedGroups = await chooseHolderResearchJevCandidates({
        candidates: Array.from({ length: 16 }, (_, index) => ({
          ...candidate,
          key: `paired-${index}`,
        })),
        maxSelections: 2,
        maxCalls: 4,
        policy: p,
        apiKey: "test-key",
        fetchImpl: (async () => {
          activeCalls += 1;
          peakCalls = Math.max(peakCalls, activeCalls);
          await new Promise((resolve) => setTimeout(resolve, 10));
          activeCalls -= 1;
          return new Response(
            JSON.stringify({
              model: HOLDER_RESEARCH_JEV_MODEL,
              answers: {
                preselect: {
                  type: "choice",
                  choice: "none",
                  confidence: 0.8,
                  probabilities: {
                    A: 0.1,
                    B: 0.1,
                    C: 0.1,
                    D: 0.1,
                    none: 0.6,
                  },
                },
              },
            }),
            { status: 200 },
          );
        }) as typeof fetch,
      });
      assert.equal(pairedGroups.votes.length, 4);
      assert.equal(peakCalls, 2);
      const oneSlot = await chooseHolderResearchJevCandidates({
        candidates: Array.from({ length: 8 }, (_, index) => ({
          ...candidate,
          key: `one-slot-${index}`,
        })),
        maxSelections: 1,
        maxCalls: 2,
        policy: p,
        apiKey: "test-key",
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              model: HOLDER_RESEARCH_JEV_MODEL,
              answers: {
                preselect: {
                  type: "choice",
                  choice: "A",
                  confidence: 0.8,
                  probabilities: {
                    A: 0.65,
                    B: 0.05,
                    C: 0.05,
                    D: 0.05,
                    none: 0.2,
                  },
                },
              },
            }),
            { status: 200 },
          )) as typeof fetch,
      });
      assert.equal(oneSlot.votes.length, 2);
      assert.deepEqual(oneSlot.selectedKeys, ["one-slot-0"]);
      assert.equal(
        budgetedHolderResearchJevCalls({
          spentUsd: 4.7,
          baseEstimateUsd: 0.28,
          dayBudgetUsd: 5,
          maxCalls: 6,
        }),
        2,
      );
      assert.equal(
        budgetedHolderResearchJevCalls({
          spentUsd: 4.71,
          baseEstimateUsd: 0.28,
          dayBudgetUsd: 5,
          maxCalls: 6,
        }),
        1,
      );
      const failed = await chooseHolderResearchJevCandidates({
        candidates: shortlist,
        policy: p,
        apiKey: "test-key",
        fetchImpl: (async () =>
          new Response("", { status: 502 })) as typeof fetch,
      });
      assert.deepEqual(failed.selectedKeys, []);
      assert.equal(failed.votes[0]?.reason, "provider_error");
      assert.equal(failed.votes[0]?.chargedCostUsd, 0.01);
      const none = await chooseHolderResearchJevCandidates({
        candidates: shortlist,
        policy: p,
        apiKey: "test-key",
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              model: HOLDER_RESEARCH_JEV_MODEL,
              answers: {
                preselect: {
                  type: "choice",
                  choice: "none",
                  confidence: 0.9,
                  probabilities: { A: 0.1, none: 0.9 },
                },
              },
            }),
            { status: 200 },
          )) as typeof fetch,
      });
      assert.deepEqual(none.selectedKeys, []);
      assert.equal(none.votes[0]?.reason, "none");
      const ambiguous = await chooseHolderResearchJevCandidates({
        candidates: shortlist,
        policy: p,
        apiKey: "test-key",
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              model: HOLDER_RESEARCH_JEV_MODEL,
              answers: {
                preselect: {
                  type: "choice",
                  choice: "A",
                  confidence: 0.9,
                  probabilities: { A: 0.49, none: 0.51 },
                },
              },
            }),
            { status: 200 },
          )) as typeof fetch,
      });
      assert.deepEqual(ambiguous.selectedKeys, []);
      assert.equal(ambiguous.votes[0]?.reason, "uncertain");
      assert.equal(ambiguous.votes[0]?.diagnostic?.code, "inconsistent_winner");
      assert.equal(
        obsoleteModel.votes[0]?.diagnostic?.code,
        "unexpected_model",
      );
      for (const [confidence, reason, accepted] of [
        [0.45, "specific_lead", true],
        [0.44, "specific_lead", false],
        [0.54, "no_new_fact", false],
        [0.49, "opposing_evidence", false],
      ] as const) {
        const vote = parseHolderJevChoice(
          {
            model: HOLDER_RESEARCH_JEV_MODEL,
            answers: {
              preselect: {
                type: "choice",
                choice: "A",
                confidence,
                probabilities: { A: 0.73, none: 0.27 },
              },
              why_A: { type: "choice", choice: reason },
            },
          },
          ["A"],
        );
        assert.equal(vote.choice, accepted ? "A" : null);
      }
      for (const [confidence, score, code] of [
        [0.54, 0.8, "low_confidence"],
        [0.91, 0.51, "close_vote"],
        [0.55, 0.7, "accepted"],
        [0.6, 1.1, "invalid_probabilities"],
      ] as const) {
        const parsed = parseHolderJevChoice(
          {
            model: HOLDER_RESEARCH_JEV_MODEL,
            answers: {
              preselect: {
                type: "choice",
                choice: "A",
                confidence,
                probabilities: { A: score, none: 1 - score },
              },
            },
          },
          ["A"],
        );
        assert.equal(parsed.diagnostic.code, code);
        assert.equal(parsed.choice, code === "accepted" ? "A" : null);
      }
      assert.equal(
        parseHolderJevChoice(null, ["A"]).diagnostic.code,
        "invalid_response",
      );
    },
  },
  {
    name: "Jev receives real aggregate features from two historical horizon-only groups",
    run: async () => {
      const p = policy({ maxPublishHorizonHours: 720 });
      const base = longHorizonCandidate(p);
      // Public contracts and aggregate selected-side facts from one observed run;
      // no wallet identifiers or provider outcomes are retained in this fixture.
      const historicalMarkets = [
        [
          "Will the U.S. invade Iran before 2027?",
          "Will the U.S. invade Iran before 2027?",
          "NO",
          3,
          228719.82,
          0.1865,
          1.6228,
          11,
          2392,
        ],
        [
          "Fed Decision in October?",
          "No change",
          "NO",
          1,
          36086.68,
          0.1698,
          2.165,
          23,
          855,
        ],
        [
          "Prime Minister of Israel after the next election?",
          "Benjamin Netanyahu",
          "NO",
          1,
          7684.5,
          0.1143,
          2.0677,
          42,
          827,
        ],
        [
          "Which party will win the Senate in 2026?",
          "Democratic Party",
          "YES",
          1,
          8313.02,
          0.2695,
          1.9414,
          11,
          2488,
        ],
        [
          "Next French Presidential Election",
          "Marine Le Pen",
          "YES",
          1,
          7670,
          0.1577,
          2.3959,
          17,
          11152,
        ],
        [
          "US announces end of Iranian blockade by...?",
          "October 31",
          "YES",
          1,
          20434.31,
          0.1636,
          2.4625,
          20,
          927,
        ],
        [
          "Bab el-Mandeb Strait effectively closed by...?",
          "December 31",
          "YES",
          2,
          16274.86,
          0.5363,
          4.5201,
          11,
          2392,
        ],
      ] as const;
      const candidates = historicalMarkets.map(
        (
          [
            eventTitle,
            marketTitle,
            sideName,
            sharpHolders,
            sharpUsd,
            edge,
            z,
            samples,
            hoursToClose,
          ],
          index,
        ) => ({
          ...base,
          key: `historical-${index}`,
          side: sideName,
          direction: sideName === "YES" ? ("up" as const) : ("down" as const),
          market: {
            ...base.market,
            marketId: `historical-market-${index}`,
            marketTitle,
            eventTitle,
            closeTime: new Date(
              Date.now() + hoursToClose * 3_600_000,
            ).toISOString(),
            sides: {
              ...base.market.sides,
              [sideName]: {
                ...base.market.sides[sideName],
                sharpHolders,
                sharpUsd,
                bestEdge: edge,
                bestZScore: z,
                bestSampleCount: samples,
              },
            },
            holders: base.market.holders.map((holder) => ({
              ...holder,
              side: sideName,
              positionUsd: sharpUsd,
            })),
          },
        }),
      );
      let calls = 0;
      const result = await chooseHolderResearchJevCandidates({
        candidates,
        policy: p,
        apiKey: "test-key",
        fetchImpl: (async (_url, init) => {
          calls += 1;
          const body = JSON.parse(String(init?.body)) as {
            state: {
              A: { contract: string; event: string; sharpSideUsd: number };
            };
          };
          assert.ok(body.state.A.event);
          const first = body.state.A.contract === historicalMarkets[0]?.[1];
          assert.equal(body.state.A.sharpSideUsd, first ? 228719.82 : 7670);
          return new Response(
            JSON.stringify({
              model: HOLDER_RESEARCH_JEV_MODEL,
              usage: { cost: 0.0004 },
              answers: {
                preselect: {
                  type: "choice",
                  choice: first ? "A" : "B",
                  confidence: 0.85,
                  probabilities: first
                    ? { A: 0.7, B: 0.1, C: 0.05, D: 0.05, none: 0.1 }
                    : { A: 0.1, B: 0.75, C: 0.05, none: 0.1 },
                },
              },
            }),
            { status: 200 },
          );
        }) as typeof fetch,
      });
      assert.equal(calls, 2);
      assert.deepEqual(result.selectedKeys, ["historical-0", "historical-5"]);
      assert.equal(
        result.votes.reduce((sum, vote) => sum + vote.chargedCostUsd, 0),
        0.0008,
      );
    },
  },
  {
    name: "Jev horizon review still needs exact fresh evidence and final safety gates",
    run: () => {
      const now = new Date();
      const p = policy({
        maxPublishHorizonHours: 720,
        preTriageActionabilityEnabled: true,
      });
      const original = longHorizonCandidate(p);
      const reviewed = {
        ...original,
        jevPreTriage: {
          model: HOLDER_RESEARCH_JEV_MODEL,
          selectedAt: now.toISOString(),
        },
        market: {
          ...original.market,
          holders: original.market.holders.map((entry) => ({
            ...entry,
            livePositionConfirmedAt:
              entry.side === original.side ? now.toISOString() : null,
          })),
          livePriceCheck: {
            blockersBySide: { YES: [], NO: [] },
            checkedAt: now.toISOString(),
            fresh: true,
            sideBuyPrices: { YES: 0.55, NO: 0.45 },
            tokenIds: ["yes-token", "no-token"],
            yesProbability: 0.55,
          },
        },
      };
      assert.equal(holderNeedsDatedSource(reviewed, p, now), true);
      const researchInput = buildHolderResearchExternalSearchInputV2(
        reviewed,
        p,
        "news_timing",
        now,
      );
      assert.match(
        JSON.stringify(
          buildHolderResearchTriageCandidatePromptJson(reviewed, p),
        ),
        /"jevHorizonReviewSelected":true/,
      );
      assert.match(
        JSON.stringify(
          buildHolderResearchTriageCandidatePromptJsonV2(reviewed, p),
        ),
        /"jevHorizonReviewSelected":true/,
      );
      assert.match(String(researchInput.instruction), /exact contract/);
      assert.doesNotMatch(JSON.stringify(researchInput), /walletId/);
      const noEvidence = {
        status: "no_evidence" as const,
        verdict: "unknown" as const,
        timing: "unknown" as const,
        summary: "",
        citations: [],
      };
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: reviewed,
          policy: p,
          externalResearch: noEvidence,
          now,
        }),
        null,
      );
      assert.equal(
        applyHolderResearchPublishQualityGate({
          candidate: reviewed,
          output: publishOutput(reviewed),
          policy: p,
        }).status,
        "CONTEXT",
      );
      const fresh = {
        ...reviewed,
        market: {
          ...reviewed.market,
          latestSharpSideActivityAt: new Date(
            now.getTime() - 3_600_000,
          ).toISOString(),
          holders: reviewed.market.holders.map((entry) => ({
            ...entry,
            latestSupportingActivityAt:
              entry.side === reviewed.side
                ? new Date(now.getTime() - 3_600_000).toISOString()
                : null,
          })),
        },
      };
      assert.equal(holderNeedsDatedSource(fresh, p, now), false);
      const activeHolder = fresh.market.holders.find(
        (entry) => entry.side === fresh.side,
      );
      assert.ok(activeHolder);
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: {
            ...fresh,
            market: {
              ...fresh.market,
              holders: fresh.market.holders.map((entry) => ({
                ...entry,
                livePositionConfirmedAt: null,
              })),
            },
          },
          policy: p,
          now,
        }),
        null,
      );
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: {
            ...fresh,
            market: {
              ...fresh.market,
              holders: [
                { ...activeHolder, livePositionConfirmedAt: null },
                {
                  ...activeHolder,
                  walletId: "00000000-0000-0000-0000-000000000099",
                  latestSupportingActivityAt: null,
                },
              ],
            },
          },
          policy: p,
          now,
        }),
        null,
      );
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: {
            ...fresh,
            market: {
              ...fresh.market,
              holders: [
                {
                  ...activeHolder,
                  livePositionConfirmedAt: new Date(
                    now.getTime() - 2 * 3_600_000,
                  ).toISOString(),
                },
              ],
            },
          },
          policy: p,
          now,
        }),
        null,
      );
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: {
            ...reviewed,
            market: {
              ...reviewed.market,
              holders: reviewed.market.holders.map((entry) => ({
                ...entry,
                livePositionConfirmedAt: new Date(
                  now.getTime() - 25 * 3_600_000,
                ).toISOString(),
              })),
            },
          },
          policy: p,
          externalResearch: {
            status: "ok",
            verdict: "supports_holder_side",
            timing: "unknown",
            summary: "Recent relevant update",
            citations: [
              {
                title: "Update",
                url: "https://example.com/update",
                publishedAt: now.toISOString(),
              },
            ],
          },
          now,
        }),
        null,
      );
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: {
            ...fresh,
            market: {
              ...fresh.market,
              livePriceCheck: {
                ...fresh.market.livePriceCheck,
                checkedAt: new Date(now.getTime() - 11 * 60_000).toISOString(),
              },
            },
          },
          policy: p,
          now,
        }),
        null,
      );
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: fresh,
          policy: p,
          now,
        }),
        "holder_activity",
      );
      assert.equal(
        applyHolderResearchPublishQualityGate({
          candidate: fresh,
          output: publishOutput(fresh),
          policy: p,
        }).status,
        "PUBLISH",
      );
      assert.equal(
        applyHolderResearchPublishQualityGate({
          candidate: fresh,
          output: publishOutput(fresh),
          externalResearch: {
            status: "error",
            verdict: "unknown",
            timing: "unknown",
            summary: "Search provider was unavailable.",
            citations: [],
          },
          policy: p,
        }).status,
        "PUBLISH",
      );
      const evidenceId = listHolderResearchPromptEvidenceIdsV2(fresh, p)[0];
      assert.ok(evidenceId);
      const v2 = adaptHolderResearchFinalOutputV2({
        candidate: fresh,
        output: parseHolderResearchFinalOutputV2({
          version: "holder_research_v2",
          verdict: "publish",
          evidence_assessment: "adequate",
          reason_codes: ["holder_evidence"],
          rationale: "Recent exact-side holder activity merits review.",
          evidence_ids: [evidenceId],
          copy: {
            headline: "Strong holder remains active on Fed decision",
            why_now: "Exact-side holder activity is recent and still open.",
            caveats: [],
          },
        }),
        externalResearch: noEvidence,
        policy: p,
      });
      assert.equal(v2.status, "PUBLISH");
      const v2WithoutSearch = adaptHolderResearchFinalOutputV2({
        candidate: fresh,
        output: parseHolderResearchFinalOutputV2({
          version: "holder_research_v2",
          verdict: "publish",
          evidence_assessment: "adequate",
          reason_codes: ["holder_evidence"],
          rationale: "Exact-side holder activity is sufficient on its own.",
          evidence_ids: [evidenceId],
          copy: {
            headline: "Strong holder remains active on Fed decision",
            why_now: "The position remains active at an actionable price.",
            caveats: [],
          },
        }),
        externalResearch: {
          status: "error",
          verdict: "unknown",
          timing: "unknown",
          summary: "Search provider was unavailable.",
          citations: [],
          comparableOdds: null,
        },
        policy: p,
      });
      assert.equal(v2WithoutSearch.status, "PUBLISH");
      const datedSource = {
        status: "ok" as const,
        verdict: "supports_holder_side" as const,
        timing: "unknown" as const,
        summary: "A dated relevant update supports the selected side.",
        citations: [
          {
            title: "Official update",
            url: "https://example.com/update",
            publishedAt: new Date(now.getTime() - 3_600_000).toISOString(),
          },
        ],
        freshFact: {
          fact: "A specific new Fed decision changed the contract outlook.",
          sourceUrl: "https://example.com/update",
          eventAt: new Date(now.getTime() - 3_600_000).toISOString(),
          matchesExactContract: true,
          supportsSelectedSide: true,
          trackerUpdateOnly: false,
        },
      };
      const delivered = lastDeliveryForJev({
        ...sharpMinorityCandidate(policy()),
        publicationHistory: {
          status: "ok",
          items: [
            {
              marketId: "test:market",
              noteId: "test:note",
              side: "YES",
              publishedAt: now.toISOString(),
              title: "Prior delivery",
              summary: "Prior thesis",
              sideLabel: null,
              priceSnapshot: null,
              decisionSnapshot: null,
              externalResearch: datedSource,
            },
          ],
        },
      });
      assert.equal(delivered?.[0]?.reportedFact, datedSource.freshFact.fact);
      const finalEvidence = {
        sourceUrl: "https://example.com/update",
        matchesExactContract: true,
        supportsSelectedSide: true,
        factSupported: true,
      };
      const parsedV2 = parseHolderResearchFinalOutputV2({
        version: "holder_research_v2",
        verdict: "publish",
        evidence_assessment: "adequate",
        reason_codes: ["holder_evidence"],
        rationale: "A dated exact-contract fact supports this side.",
        evidence_ids: [evidenceId],
        horizonEvidence: finalEvidence,
        copy: {
          headline: "Fresh Fed decision changes this market",
          why_now: "The cited decision changes the selected contract outlook.",
          caveats: [],
        },
      });
      assert.deepEqual(parsedV2.horizonEvidence, finalEvidence);
      assert.throws(() =>
        parseHolderResearchFinalOutputV2({
          ...parsedV2,
          horizonEvidence: { ...finalEvidence, sourceUrl: "not-a-url" },
        }),
      );
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: reviewed,
          policy: p,
          externalResearch: datedSource,
          now,
        }),
        null,
      );
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: reviewed,
          policy: p,
          externalResearch: {
            ...datedSource,
            freshFact: { ...datedSource.freshFact, trackerUpdateOnly: true },
          },
          finalEvidence,
          now,
        }),
        null,
      );
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: reviewed,
          policy: p,
          externalResearch: datedSource,
          finalEvidence: { ...finalEvidence, supportsSelectedSide: false },
          now,
        }),
        null,
      );
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: reviewed,
          policy: p,
          externalResearch: datedSource,
          finalEvidence: parsedV2.horizonEvidence,
          now,
        }),
        "dated_source",
      );
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: {
            ...reviewed,
            market: {
              ...reviewed.market,
              holders: reviewed.market.holders.map((entry) => ({
                ...entry,
                livePositionConfirmedAt: null,
              })),
            },
          },
          policy: p,
          externalResearch: datedSource,
          finalEvidence,
          now,
        }),
        null,
      );
      assert.equal(
        assessHolderResearchHorizonException({
          candidate: {
            ...fresh,
            market: {
              ...fresh.market,
              livePriceCheck: {
                ...fresh.market.livePriceCheck,
                fresh: false,
              },
            },
          },
          policy: p,
          now,
        }),
        null,
      );
    },
  },
  {
    name: "external source discovery is separate from claim citations",
    run: () => {
      const payload = {
        citations: ["https://example.com/a"],
        output: [
          {
            type: "message",
            content: [
              {
                annotations: [
                  { type: "url_citation", url: "https://example.com/b" },
                ],
              },
            ],
          },
        ],
      };
      assert.deepEqual(extractExternalResearchFoundSources(payload), [
        "https://example.com/a",
        "https://example.com/b",
      ]);
      assert.deepEqual(extractCitations(payload), []);
    },
  },
  {
    name: "forced structured search respects actual usage and excludes forged citations",
    run: async () => {
      const p = {
        ...policy(),
        externalSearchEnabled: true,
        forceExternalSearchForInvestigations: true,
        externalSearchMinScore: 1,
        estimatedExternalSearchCostUsd: 0.03,
      };
      let calls = 0;
      const result = await runExternalResearch({
        candidate: sharpMinorityCandidate(p),
        policy: p,
        dryRun: false,
        researchNeed: "news_timing",
        researchQuestion: "Was the exact event postponed?",
        useV2: true,
        apiKey: "test-only",
        fetchImpl: async (_url, init) => {
          calls += 1;
          const body = JSON.parse(String(init?.body));
          assert.equal(body.max_turns, 8);
          assert.equal(body.max_output_tokens, 2_400);
          assert.equal(body.text.format.type, "json_schema");
          assert.equal(body.text.format.strict, true);
          assert.equal(
            body.text.format.schema.properties.summary.maxLength,
            2048,
          );
          assert.deepEqual(body.include, ["no_inline_citations"]);
          assert.match(
            JSON.stringify(body.input),
            /Was the exact event postponed/,
          );
          return new Response(
            JSON.stringify({
              output_text: JSON.stringify({
                status: "ok",
                verdict: "supports_holder_side",
                timing: "unknown",
                summary: "A cited update affects the selected side.",
                citations: [
                  {
                    title: "Returned",
                    url: "https://example.com/real",
                    publishedAt: "2026-09-24",
                  },
                  {
                    title: "Forged",
                    url: "https://example.com/forged",
                    publishedAt: "2026-09-24T00:00:00.000Z",
                  },
                ],
                freshFact: {
                  fact: "The specified event was postponed after a formal notice.",
                  sourceUrl: "https://example.com/forged",
                  eventAt: "2026-09-24T00:00:00.000Z",
                  matchesExactContract: true,
                  supportsSelectedSide: true,
                  trackerUpdateOnly: false,
                },
                comparableOdds: null,
              }),
              citations: ["https://example.com/real"],
              usage: {
                num_server_side_tools_used: 2,
                cost_in_usd_ticks: 200_000_000,
              },
            }),
            { status: 200 },
          );
        },
      });
      assert.equal(calls, 1);
      assert.equal(result.toolCalls, 2);
      assert.equal(result.costUsd, 0.02);
      assert.deepEqual(
        result.citations.map((citation) => citation.url),
        ["https://example.com/real"],
      );
      assert.equal(result.citations[0]?.publishedAt, null);
      assert.equal(result.freshFact, null);
    },
  },
  {
    name: "search failure reserves cost and new dated background only wakes non-published decisions",
    run: async () => {
      const p = {
        ...policy(),
        externalSearchEnabled: true,
        forceExternalSearchForInvestigations: true,
        estimatedExternalSearchCostUsd: 0.03,
      };
      const failed = await runExternalResearch({
        candidate: sharpMinorityCandidate(p),
        policy: p,
        dryRun: false,
        researchNeed: "news_timing",
        useV2: true,
        apiKey: "test-only",
        fetchImpl: async () => {
          throw new Error("mock_timeout");
        },
      });
      assert.equal(failed.status, "error");
      assert.equal(failed.costUsd, 0.03);
      assert.equal(failed.providerAttempted, true);
      const background = {
        role: "optional_context_not_holder_evidence" as const,
        items: [
          {
            role: "external_source_summary" as const,
            title: "Recent update",
            summary: "Dated news",
            sourceUrl: "https://example.com/recent",
            publishedAt: "2026-09-24T08:00:00.000Z",
            relation: "exact" as const,
          },
        ],
      };
      assert.equal(
        hasNewDatedHolderBackground(
          background,
          "2026-09-24T07:00:00.000Z",
          72,
          new Date("2026-09-24T09:00:00.000Z"),
        ),
        true,
      );
      assert.equal(
        hasNewDatedHolderBackground(
          background,
          "2026-09-24T08:30:00.000Z",
          72,
          new Date("2026-09-24T09:00:00.000Z"),
        ),
        false,
      );
      const priorBackground: HolderBackground = {
        ...background,
        items: [{ ...background.items[0], role: "prior_hunch_analysis" }],
      };
      const reports = [
        "Binance BTC closing bracket $46–48k on Dec 12",
        "Binance BTC low approaches $40k touch threshold",
      ].map((title, i) => ({
        ...fixtureValue(background.items[0]),
        title,
        exact: true,
        score: 1,
        id: String(i),
      }));
      const ratings = parseHolderBackgroundJevProbabilities(
        {
          model: HOLDER_RESEARCH_JEV_MODEL,
          answers: {
            d0: {
              type: "choice",
              choice: "context",
              probabilities: { yes: 0.1, context: 0.85, no: 0.05 },
            },
            d1: {
              type: "choice",
              choice: "yes",
              probabilities: { yes: 0.8, context: 0.1, no: 0.1 },
            },
          },
        },
        2,
        reports,
      );
      const assessed = selectHolderBackgroundFromVote(reports, ratings);
      assert.equal(assessed.items.length, 2);
      const promote = (input: HolderBackground) =>
        prioritizeNewHolderBackground(
          input,
          "2026-09-24T07:00:00Z",
          72,
          new Date("2026-09-24T09:00:00Z"),
        );
      assert.equal(
        promote({
          ...assessed,
          items: assessed.items.filter((item) => item.materialUpdate === false),
        }),
        undefined,
      );
      assert.equal(
        promote(assessed)?.items[0]?.title,
        fixtureValue(reports[1]).title,
      );
      assert.equal(
        promote(assessed)?.items[1]?.title,
        fixtureValue(reports[0]).title,
      );
      const crowded = [
        ...Array.from({ length: 4 }, (_, i) => ({
          ...fixtureValue(reports[0]),
          id: String(i),
        })),
        { ...fixtureValue(reports[1]), id: "4" },
      ];
      const mixed = {
        d0: 0.95,
        d1: 0.95,
        d2: 0.95,
        d3: 0.95,
        d4: 0.9,
        material0: 0,
        material1: 0,
        material2: 0,
        material3: 0,
        material4: 0.8,
      };
      const noCache = selectHolderBackgroundFromVote(crowded, mixed);
      assert.equal(noCache.items.length, 4);
      assert.equal(noCache.items[0]?.materialUpdate, true);
      assert.ok(
        promote(noCache),
        "four context articles must not hide the fifth material fact",
      );
      assert.equal(reviewedHolderBackground(crowded, mixed, false), null);
      const promoted = prioritizeNewHolderBackground(
        {
          ...background,
          items: [
            ...Array(4).fill(priorBackground.items[0]),
            background.items[0],
          ],
        },
        "2026-09-24T07:00:00.000Z",
        72,
        new Date("2026-09-24T09:00:00Z"),
      );
      assert.equal(promoted?.items[0], background.items[0]);
      assert.equal(promoted?.items.length, 4);
      assert.equal(
        hasNewDatedHolderBackground(
          priorBackground,
          "2026-09-24T07:00:00.000Z",
          72,
          new Date("2026-09-24T09:00:00.000Z"),
        ),
        false,
      );
    },
  },
  {
    name: "X status citations accept provider-verified host aliases without trusting spoofed URLs",
    run: async () => {
      const providerUrl = "https://x.com/official/status/123456789?s=20";
      const modelUrl = "https://twitter.com/official/status/123456789";
      assert.equal(
        resolveVerifiedExternalSourceUrl(modelUrl, [providerUrl]),
        providerUrl,
      );
      assert.equal(
        resolveVerifiedExternalSourceUrl(
          "https://x.com.evil.test/official/status/123456789",
          [providerUrl],
        ),
        null,
      );
      assert.equal(
        resolveVerifiedExternalSourceUrl(
          "https://twitter.com/official/status/987654321",
          [providerUrl],
        ),
        null,
      );
      const p = {
        ...policy(),
        externalSearchEnabled: true,
        forceExternalSearchForInvestigations: true,
      };
      const result = await runExternalResearch({
        candidate: sharpMinorityCandidate(p),
        policy: p,
        dryRun: false,
        researchNeed: "news_timing",
        useV2: true,
        apiKey: "test-only",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              citations: [providerUrl],
              usage: {
                num_server_side_tools_used: 1,
                server_side_tool_usage_details: { x_search_calls: 1 },
              },
              output_text: JSON.stringify({
                status: "ok",
                verdict: "unknown",
                timing: "unknown",
                summary:
                  "A dated official post supplies relevant outside context.",
                citations: [
                  { title: "Official post", url: modelUrl, publishedAt: null },
                ],
                comparableOdds: null,
                freshFact: {
                  fact: "An official announcement changed the relevant schedule.",
                  sourceUrl: modelUrl,
                  eventAt: "2026-09-24T12:00:00.000Z",
                  matchesExactContract: true,
                  supportsSelectedSide: true,
                  trackerUpdateOnly: false,
                },
              }),
            }),
            { status: 200 },
          ),
      });
      assert.equal(result.status, "ok");
      assert.equal(result.citations[0]?.url, providerUrl);
      assert.equal(result.freshFact?.sourceUrl, providerUrl);
      assert.equal(result.webSearchCalls, 0);
      assert.equal(result.xSearchCalls, 1);
    },
  },
  {
    name: "search adapter distinguishes skipped, HTTP failure, and malformed answer",
    run: async () => {
      const p = {
        ...policy(),
        externalSearchEnabled: true,
        forceExternalSearchForInvestigations: false,
        externalSearchMinScore: 1,
        estimatedExternalSearchCostUsd: 0.03,
      };
      const candidate = sharpMinorityCandidate(p);
      p.externalSearchMinScore = candidate.score + 1;
      const base = {
        candidate,
        policy: p,
        dryRun: false,
        researchNeed: "market_context" as const,
        useV2: true,
        apiKey: "test-only",
      };
      const skipped = await runExternalResearch({
        ...base,
        fetchImpl: async () => {
          throw new Error("should_not_be_called");
        },
      });
      assert.equal(skipped.status, "skipped");
      assert.equal(skipped.providerAttempted, false);
      for (const status of [403, 429]) {
        const failed = await runExternalResearch({
          ...base,
          policy: { ...p, forceExternalSearchForInvestigations: true },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ error: { message: "unavailable" } }),
              { status },
            ),
        });
        assert.equal(failed.status, "error");
        assert.equal(failed.providerAttempted, true);
        assert.equal(failed.costUsd, 0.03);
      }
      const malformed = await runExternalResearch({
        ...base,
        policy: { ...p, forceExternalSearchForInvestigations: true },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              output_text: "not JSON",
              usage: { num_server_side_tools_used: 1 },
            }),
            { status: 200 },
          ),
      });
      assert.equal(malformed.status, "error");
      assert.equal(malformed.toolCalls, 1);
      assert.equal(malformed.error, "invalid_structured_research_json");
      const incompleteContract = await runExternalResearch({
        ...base,
        policy: { ...p, forceExternalSearchForInvestigations: true },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              output_text: JSON.stringify({ status: "ok" }),
              usage: { num_server_side_tools_used: 1 },
            }),
            { status: 200 },
          ),
      });
      assert.equal(
        incompleteContract.error,
        "invalid_structured_research_contract",
      );
      const topLevelTools = await runExternalResearch({
        ...base,
        policy: { ...p, forceExternalSearchForInvestigations: true },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              output_text: "not JSON",
              usage: { input_tokens: 20, output_tokens: 10 },
              num_server_side_tools_used: 2,
              server_side_tool_usage_details: { web_search_calls: 2 },
            }),
            { status: 200 },
          ),
      });
      assert.equal(topLevelTools.toolCalls, 2);
    },
  },
  {
    name: "search does not mistake an unverified response for absence of news",
    run: async () => {
      const p = {
        ...policy(),
        externalSearchEnabled: true,
        forceExternalSearchForInvestigations: true,
        estimatedExternalSearchCostUsd: 0.03,
      };
      const base = {
        candidate: sharpMinorityCandidate(p),
        policy: p,
        dryRun: false,
        researchNeed: "news_timing" as const,
        useV2: true,
        apiKey: "test-only",
      };
      const noEvidence = {
        status: "no_evidence",
        verdict: "unknown",
        timing: "unknown",
        summary: "No relevant reports were found.",
        citations: [],
        comparableOdds: null,
      };
      const unverified = await runExternalResearch({
        ...base,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ output_text: JSON.stringify(noEvidence) }),
            { status: 200 },
          ),
      });
      assert.equal(unverified.status, "error");
      assert.equal(unverified.error, "search_not_verified");
      assert.equal(unverified.verdict, "unknown");
      assert.equal(unverified.toolCalls, 0);
      assert.equal(unverified.costUsd, 0.03);
      assert.equal(unverified.providerAttempted, true);
      const normalizedFailure = normalizeHolderResearchExternalResearchV2({
        status: unverified.status,
        verdict: unverified.verdict,
        timing: unverified.timing,
        summary: unverified.summary ?? "",
        citations: unverified.citations,
        comparableOdds: unverified.comparableOdds,
      });
      assert.equal(normalizedFailure.status, "error");
      const normalizedSkip = normalizeHolderResearchExternalResearchV2({
        ...normalizedFailure,
        status: "skipped",
        summary: "No news was checked.",
      });
      assert.equal(normalizedSkip.status, "skipped");
      assert.equal(
        normalizedSkip.summary,
        "External research was not performed.",
      );
      const searched = await runExternalResearch({
        ...base,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              output_text: JSON.stringify(noEvidence),
              output: [{ type: "web_search_call" }],
            }),
            { status: 200 },
          ),
      });
      assert.equal(searched.status, "no_evidence");
      assert.equal(searched.error, null);
      assert.equal(searched.toolCalls, 1);
      const unverifiedSource = await runExternalResearch({
        ...base,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              output_text: JSON.stringify({
                ...noEvidence,
                status: "ok",
                verdict: "supports_holder_side",
                summary: "A report supports the selected side.",
                citations: ["https://example.com/model-only"],
              }),
              output: [{ type: "web_search_call" }],
            }),
            { status: 200 },
          ),
      });
      assert.equal(unverifiedSource.status, "error");
      assert.equal(unverifiedSource.error, "search_sources_not_verified");
      assert.deepEqual(unverifiedSource.citations, []);
    },
  },
  {
    name: "search adapter parses the assistant answer without mixing tool-page text",
    run: async () => {
      const p = {
        ...policy(),
        externalSearchEnabled: true,
        forceExternalSearchForInvestigations: true,
      };
      const result = await runExternalResearch({
        candidate: sharpMinorityCandidate(p),
        policy: p,
        dryRun: false,
        researchNeed: "news_timing",
        useV2: true,
        apiKey: "test-only",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              output: [
                {
                  type: "web_search_call",
                  content: [{ type: "text", text: "Page {not model JSON}" }],
                  action: { sources: [{ url: "https://example.com/report" }] },
                },
                {
                  type: "message",
                  role: "assistant",
                  content: [
                    {
                      type: "output_text",
                      text: JSON.stringify({
                        status: "ok",
                        verdict: "unknown",
                        timing: "unknown",
                        summary:
                          "A relevant report was found without a reliable event date.",
                        citations: ["https://example.com/report"],
                      }),
                    },
                  ],
                },
              ],
            }),
            { status: 200 },
          ),
      });
      assert.equal(result.status, "ok");
      assert.equal(result.error, null);
      assert.equal(result.citations[0]?.url, "https://example.com/report");
    },
  },
  {
    name: "search adapter preserves cited prose when structured JSON is missing",
    run: async () => {
      const p = {
        ...policy(),
        externalSearchEnabled: true,
        forceExternalSearchForInvestigations: true,
      };
      const result = await runExternalResearch({
        candidate: sharpMinorityCandidate(p),
        policy: p,
        dryRun: false,
        researchNeed: "news_timing",
        useV2: true,
        apiKey: "test-only",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              output_text:
                "A dated report provides context [[1]](https://example.com/report). Direction remains uncertain.",
              citations: ["https://example.com/report"],
              usage: { num_server_side_tools_used: 1 },
            }),
            { status: 200 },
          ),
      });
      assert.equal(result.status, "ok");
      assert.equal(result.verdict, "unknown");
      assert.equal(result.timing, "unknown");
      assert.equal(result.freshFact, null);
      assert.equal(result.citations[0]?.url, "https://example.com/report");
      assert.equal(result.error, "unstructured_research_fallback");
      const uncited = await runExternalResearch({
        candidate: sharpMinorityCandidate(p),
        policy: p,
        dryRun: false,
        researchNeed: "news_timing",
        useV2: true,
        apiKey: "test-only",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              output_text:
                "An uncited claim [[1]](https://example.com/invented).",
              citations: ["https://example.com/report"],
            }),
            { status: 200 },
          ),
      });
      assert.equal(uncited.status, "error");
      assert.deepEqual(uncited.citations, []);
    },
  },
  {
    name: "search adapter preserves a cited summary with missing verdict fields",
    run: async () => {
      const p = {
        ...policy(),
        externalSearchEnabled: true,
        forceExternalSearchForInvestigations: true,
      };
      const result = await runExternalResearch({
        candidate: sharpMinorityCandidate(p),
        policy: p,
        dryRun: false,
        researchNeed: "market_context",
        useV2: true,
        apiKey: "test-only",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              output_text: JSON.stringify({
                summary: "A relevant report supplies dated context.",
                citations: ["https://example.com/report"],
              }),
              citations: ["https://example.com/report"],
            }),
            { status: 200 },
          ),
      });
      assert.equal(result.status, "ok");
      assert.equal(result.verdict, "unknown");
      assert.equal(result.freshFact, null);
      assert.equal(result.error, "partial_structured_research_fallback");
    },
  },
  {
    name: "unchecked cache lookahead remains eligible until mandatory final price refresh",
    run: () => {
      const candidate = sharpMinorityCandidate(policy());
      const unchecked = {
        ...candidate,
        market: { ...candidate.market, livePriceCheck: null },
      };
      const lookahead = Array.from({ length: 20 }, (_, index) => ({
        ...unchecked,
        key: `lookahead-${index}`,
        thesisKey: `lookahead-${index}`,
      }));
      const checkedKeys = new Set(
        lookahead.slice(0, 16).map((item) => item.key),
      );
      const replacements = lookahead
        .slice(16)
        .filter(
          (item) =>
            classifyHolderResearchPreTriagePriceIssue(
              item,
              "ok",
              checkedKeys.has(item.key),
            ) === null,
        );
      assert.equal(replacements.length, 4);
      const checked = lookahead[0];
      const uncheckedCandidate = lookahead[16];
      assert.ok(checked);
      assert.ok(uncheckedCandidate);
      assert.equal(
        classifyHolderResearchPreTriagePriceIssue(checked, "ok", true),
        "price_missing",
      );
      assert.equal(
        classifyHolderResearchPreTriagePriceIssue(
          uncheckedCandidate,
          "error",
          false,
        ),
        "price_refresh_error",
      );
    },
  },
  {
    name: "cluster bonus rollback and counterfactual ranks use exactly the same candidates",
    run: () => {
      const p = policy({ selectionClusterBonus: 0.18 });
      const cluster = buildHolderResearchCandidatesFromMarket(
        market({
          marketId: "cluster-rank",
          sides: {
            YES: side("YES", {
              usd: 55_000,
              wallets: 2,
              sharpHolders: 2,
              sharpUsd: 55_000,
              bestEdge: 0.18,
              bestZScore: 2.4,
              bestSampleCount: 28,
              bestResolvedStakeUsd: 8_000,
              bestTrades30d: 18,
            }),
            NO: side("NO", { usd: 45_000, wallets: 3 }),
          },
          holders: [
            holder("YES", {
              walletId: "first",
              positionUsd: 30_000,
              pnl30dUsd: 12_000,
            }),
            holder("YES", {
              walletId: "second",
              positionUsd: 25_000,
              pnl30dUsd: 8_000,
            }),
          ],
        }),
        p,
      ).find((item) => item.side === "YES" && item.bucket === "sharp_side");
      const single = sharpMinorityCandidate(p);
      assert.ok(cluster);
      assert.equal(
        buildHolderResearchQualityAssessment(cluster, p).actorStrength,
        "cluster",
      );
      const before = adjustedHolderResearchSelectionScore(cluster, p);
      const next = { ...p, selectionClusterBonus: 0.28 };
      assert.ok(
        Math.abs(
          adjustedHolderResearchSelectionScore(cluster, next) - before - 0.1,
        ) < 1e-9,
      );
      assert.equal(
        adjustedHolderResearchSelectionScore(single, next),
        adjustedHolderResearchSelectionScore(single, p),
      );
      single.score +=
        before + 0.05 - adjustedHolderResearchSelectionScore(single, p);
      const input = {
        candidates: [single, cluster],
        requiredCandidates: [],
        limit: 2,
      };
      const baseline = buildHolderResearchObservationPool({
        ...input,
        policy: p,
      });
      const live = buildHolderResearchObservationPool({
        ...input,
        policy: next,
      });
      assert.equal(baseline[0]?.candidate.thesisKey, single.thesisKey);
      assert.equal(live[0]?.candidate.thesisKey, cluster.thesisKey);
      assert.equal(live[0]?.selectionTelemetry?.baselineRank, 2);
      assert.equal(live[0]?.selectionTelemetry?.liveRank, 1);
      assert.equal(
        getIntelPolicyDefaults("holder_research").selectionClusterBonus,
        0.28,
      );
      assert.equal(
        getIntelPolicySchema("holder_research").safeParse({
          selectionClusterBonus: 1.1,
        }).success,
        false,
      );
    },
  },
  {
    name: "final editorial memory preserves siblings, diagnoses missing/partial history and repairs old V1/V2 responses",
    run: () => {
      const candidate = sharpMinorityCandidate(policy());
      const publication: EventPublication = {
        event_id: "event",
        market_id: "team-win",
        side: "YES",
        note_id: "old",
        published_at: "2026-10-07T12:00:00Z",
        title: "Team win",
        summary: "Team could win in regulation",
        win_condition: "Team wins in regulation",
        holder_ids: ["shared"],
      };
      const build = (
        loaded: EventPublication[],
        enabled = true,
        available = true,
      ) =>
        buildEventPublicationHistory({
          enabled,
          available,
          eventId: "event",
          loaded,
          committed: [],
          selectedHolderIds: ["shared"],
        });
      const history = build([publication]);
      assert.equal(history.items[0]?.supportingHolderOverlap, 1);
      const normal = publishOutput(candidate, { editorial_duplicate: false });
      assert.equal(applyEditorialDuplicate(normal, history), normal); // distinct no-draw/new substantive facts allowed
      const duplicate = publishOutput(candidate, { editorial_duplicate: true });
      assert.equal(applyEditorialDuplicate(duplicate, history).status, "SKIP");
      assert.equal(
        applyEditorialDuplicate(duplicate, history).public_context,
        null,
      );
      assert.equal(applyEditorialDuplicate(duplicate, build([])), duplicate);
      assert.equal(
        applyEditorialDuplicate(duplicate, build([publication], false)),
        duplicate,
      );
      assert.equal(build([], true, false).status, "unavailable");
      assert.equal(
        build(
          Array.from({ length: 7 }, (_, i) => ({
            ...publication,
            market_id: `market${i}`,
          })),
        ).hasMore,
        true,
      );
      assert.equal(
        build(
          Array.from({ length: 7 }, (_, i) => ({
            ...publication,
            market_id: `market${i}`,
          })),
        ).items.length,
        6,
      );
      const latest = buildEventPublicationHistory({
        enabled: true,
        available: true,
        eventId: "event",
        loaded: [publication],
        committed: [
          {
            ...publication,
            note_id: null,
            title: "Latest",
            published_at: "2026-10-07T13:00:00Z",
          },
        ],
        selectedHolderIds: [],
      });
      assert.equal(latest.items[0]?.title, "Latest");
      assert.equal(
        parseHolderResearchAgentOutputV1(normal).editorial_duplicate,
        false,
      );
      const v2 = parseHolderResearchFinalOutputV2({
        version: "holder_research_v2",
        verdict: "skip",
        evidence_assessment: "mixed",
        reason_codes: [],
        rationale: "Legacy answer without flag",
        evidence_ids: [candidate.evidence[0]?.id],
        copy: null,
      });
      assert.equal(v2.editorial_duplicate, false);
      const externalResearch = parseHolderResearchExternalResearchV2({
        status: "not_requested",
        verdict: "unknown",
        timing: "unknown",
        summary: "No external search performed",
        citations: [],
      });
      const adapted = adaptHolderResearchFinalOutputV2({
        candidate,
        policy: policy(),
        output: { ...v2, editorial_duplicate: true },
        externalResearch,
      });
      assert.equal(adapted.editorial_duplicate, true);
      for (const useV2 of [true, false]) {
        const wire = buildHolderResearchResponseFormat({
          model: "openai/gpt-6-sol",
          stage: "final",
          useV2,
        }) as { json_schema: { schema: { required: string[] } } };
        assert.ok(
          wire.json_schema.schema.required.includes("editorial_duplicate"),
        );
      }
      assert.equal(
        "eventPublicationHistory" in withEventPublicationHistory({}, history),
        true,
      );
      assert.equal(
        "eventPublicationHistory" in
          withEventPublicationHistory({}, build([], false)),
        false,
      );
      assert.equal(
        "eventPublicationHistory" in
          buildHolderResearchExternalSearchInputV2(
            candidate,
            policy(),
            "market_context",
          ),
        false,
      );
      assert.equal(
        "eventPublicationHistory" in
          buildHolderResearchTriageCandidatePromptJsonV2(candidate, policy()),
        false,
      );
    },
  },
  {
    name: "V1 and V2 triage receive dated same-side and opposing publication history before research",
    run: async () => {
      const originalFetch = globalThis.fetch;
      const originalKey = env.openRouterKey;
      const p = policy({ eventPublicationHistoryEnabled: true });
      const candidate = sharpMinorityCandidate(p);
      assert.ok(candidate.market.eventId);
      const publication: EventPublication = {
        event_id: candidate.market.eventId,
        market_id: candidate.market.marketId,
        side: candidate.side === "YES" ? "NO" : "YES",
        note_id: "old-note",
        published_at: "2026-10-07T12:00:00Z",
        title: "Previous opposing thesis",
        summary: "Earlier holder alignment supported the opposite outcome.",
        win_condition: "The selected team wins this matchup",
        holder_ids: [],
      };
      try {
        env.openRouterKey = "test-only";
        for (const useV2 of [false, true]) {
          globalThis.fetch = (async (_url, init) => {
            const body = JSON.parse(String(init?.body));
            const user = body.messages.find(
              (m: { role: string }) => m.role === "user",
            ).content;
            const system = body.messages.find(
              (m: { role: string }) => m.role === "system",
            ).content;
            assert.ok(user.includes(publication.summary));
            assert.ok(user.includes(publication.published_at));
            assert.ok(user.includes("editorial_comparison_only"));
            assert.match(system, /checkable/i);
            const decisions = useV2
              ? [
                  {
                    key: candidate.key,
                    action: "investigate",
                    reason_codes: ["research_needed"],
                    research_need: "news_timing",
                    reason:
                      "Check the new circumstance against the earlier opposing view.",
                  },
                ]
              : [
                  {
                    key: candidate.key,
                    action: "investigate",
                    priority: 0.8,
                    needs_external_search: true,
                    reason:
                      "Check the new circumstance against the earlier opposing view.",
                    research_question:
                      "What changed since the earlier publication?",
                  },
                ];
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    finish_reason: "stop",
                    message: {
                      content: JSON.stringify({
                        version: useV2
                          ? "holder_research_triage_v2"
                          : "holder_research_triage_v1",
                        decisions,
                      }),
                    },
                  },
                ],
                usage: { cost: 0.001 },
              }),
            );
          }) as typeof fetch;
          const result =
            await holderResearchModelTestHooks.callHolderResearchTriageModel({
              candidates: [candidate],
              policy: p,
              maxInvestigate: 1,
              calibrationMemo: [],
              useV2,
              eventPublications: [publication],
              eventHistoryAvailable: true,
            });
          assert.equal(result.decisions[0]?.action, "investigate");
        }
      } finally {
        globalThis.fetch = originalFetch;
        env.openRouterKey = originalKey;
      }
    },
  },
  {
    name: "editorial duplicate caches SKIP without suppressing material changes",
    run: async () => {
      const candidate = sharpMinorityCandidate(policy());
      const key = buildHolderResearchDecisionCacheKey(candidate.thesisKey);
      const stored = new Map([
        [key, "old-context"],
        ["other-key", "other-thesis"],
      ]);
      const stats = {
        enabled: true,
        status: "ok" as const,
        checked: 0,
        skipped: 0,
        rechecked: 0,
        written: 0,
        errors: 0,
        dryRun: false,
      };
      await maybeWriteDecisionCache({
        redis: {
          get: async (key) => stored.get(key) ?? null,
          set: async (key, value) => {
            stored.set(key, value);
          },
          del: async (key) => stored.delete(key),
        },
        candidate,
        policy: policy({ decisionCacheEnabled: true, dryRun: false }),
        callModel: true,
        output: { status: "SKIP", rationale: "Editorial duplicate" },
        modelMeta: { editorial_duplicate: true },
        decisionCache: stats,
      });
      assert.equal(stored.get("other-key"), "other-thesis");
      const cached = parseHolderResearchCachedDecision(stored.get(key) ?? null);
      assert.equal(cached?.status, "SKIP");
      assert.equal(stats.written, 1);
      assert.equal(
        evaluateHolderResearchDecisionCache({
          candidate,
          cachedDecision: cached,
          policy: policy({ decisionCacheEnabled: true, dryRun: false }),
        }).action,
        "skip",
      );
    },
  },
];

let passed = 0;
for (const test of tests) {
  try {
    await test.run();
    passed += 1;
  } catch (error) {
    console.error(`[holder-research-tests] failed: ${test.name}`);
    throw error;
  }
}

console.log(`[holder-research-tests] passed ${passed}/${tests.length}`);
