import { z } from "zod";
import { socialSourceRefSchema, thesisSourceSchema } from "./social-trade.js";
import { intelTagFields } from "./intel-tags.js";
import { curatedFeedItemSchema } from "./curated-feed.js";

const uuid = z.string().uuid();
const decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/);
const timestamp = z.string();
export const socialErrorSchema = z.object({ error: z.string() });
export const socialOkSchema = z.object({ ok: z.literal(true) });
export const socialIdParams = z.object({ id: uuid });
export const socialLikeParams = z.object({
  targetKind: z.enum(["thesis", "hunch", "comment"]),
  targetId: uuid,
});
export const socialHandleParams = z.object({ handle: z.string() });
export const socialPageQuery = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().positive().optional(),
});
export const socialFeedQuery = socialPageQuery.extend({
  mode: z.enum(["all", "following"]).default("all"),
  source: z.enum(["all", "thesis", "hunch"]).default("all"),
  authorId: uuid.optional(),
  marketId: z.string().optional(),
  eventId: z.string().optional(),
  includeCurated: z
    .literal("1")
    .optional()
    .transform((value) => value === "1"),
});
export const socialProfilePatch = z
  .object({
    handle: z.string().optional(),
    displayName: z.string().optional(),
    bio: z.string().optional(),
    avatarAssetId: uuid.nullable().optional(),
  })
  .strict();
export const socialProfileSchema = z.object({
  id: uuid,
  isAgent: z.boolean(),
  handle: z.string().nullable(),
  displayName: z.string(),
  bio: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  joinedAt: timestamp,
  isFollowing: z.boolean(),
  isBlocked: z.boolean(),
  followerCount: z.number().int().nonnegative(),
  followingCount: z.number().int().nonnegative(),
  statistics: z
    .object({
      wins: z.number().int().nonnegative(),
      losses: z.number().int().nonnegative(),
      winRate: decimal.nullable(),
      primaryCategory: z.string().nullable(),
    })
    .nullable()
    .optional(),
});
export const socialProfileStatsSchema = z.object({
  wins: z.number().int(),
  losses: z.number().int(),
  fractional: z.number().int(),
  void: z.number().int(),
  pending: z.number().int(),
  totalGroups: z.number().int(),
  invalidated: z.number().int(),
  eventCount: z.number().int(),
  winRate: decimal.nullable(),
  primaryCategory: z.string().nullable(),
  badges: z.null(),
  basis: z.literal("published_theses"),
});
export const paperPerformanceSchema = z.object({
  settled: z.number().int(),
  pending: z.number().int(),
  void: z.number().int(),
  unknown: z.number().int(),
  costUsd: decimal,
  pnlUsd: decimal,
  returnFraction: decimal.nullable(),
  basis: z.literal("settled_paper_purchases"),
  computedAt: timestamp.optional(),
});
export const socialProfileResponse = z.object({
  profile: socialProfileSchema,
  statistics: socialProfileStatsSchema.nullable(),
  paperPerformance: paperPerformanceSchema.nullable(),
});
export const socialProfilesResponse = z.object({
  items: z.array(socialProfileSchema),
  nextCursor: z.string().nullable(),
});
export const socialProfileTradesQuery = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const socialProfileTradesResponse = z.object({
  items: z.array(
    z.object({
      id: z.guid(),
      venue: z.enum(["polymarket", "limitless", "world"]),
      marketId: z.string(),
      eventId: z.string().nullable(),
      marketTitle: z.string(),
      tokenId: z.string(),
      outcomeSide: z.enum(["YES", "NO"]),
      outcomeLabel: z.string(),
      side: z.enum(["BUY", "SELL"]),
      price: decimal,
      shares: decimal,
      executedAt: timestamp,
    }),
  ),
  nextCursor: z.string().nullable(),
  coverage: z.object({
    status: z.literal("partial"),
    basis: z.literal("detected_executions"),
  }),
});
export const socialHandleResponse = z.object({
  handle: z.string(),
  available: z.boolean(),
});
export const socialPurchaseRef = z.object({
  kind: z.enum(["order", "execution"]),
  id: uuid,
});
export const socialCopyStatusParams = z.object({
  idempotencyKey: z.string().min(1),
});
export const socialCopyStatusResponse = z.object({
  id: uuid,
  state: z.enum(["pending", "confirmed", "revoked", "failed"]),
  sourceRef: socialSourceRefSchema,
  purchaseRef: socialPurchaseRef.nullable(),
  executionStatus: z
    .enum(["pending", "filled", "no_fill", "failed", "not_submitted"])
    .optional(),
  createdAt: timestamp,
  confirmedAt: timestamp.nullable(),
  updatedAt: timestamp,
});
export const socialEligibilityQuery = z.object({
  kind: z.enum(["order", "execution"]),
  id: uuid,
});
export const socialPublishBody = z
  .object({
    purchaseRef: socialPurchaseRef,
    body: z.string(),
    idempotencyKey: z.string().uuid(),
  })
  .strict();
export const socialEligibilitySchema = z.object({
  eligible: z.boolean(),
  reason: z.string().nullable(),
  state: z.enum(["missing", "pending", "verified", "revoked"]),
  minimumNotionalUsd: decimal,
  grossNotionalUsd: decimal.nullable(),
  existingThesisId: uuid.nullable(),
  policyRevision: z.string(),
});
export const socialInstrumentSchema = z.object({
  marketId: z.string(),
  eventId: z.string().nullable(),
  tokenId: z.string().nullable(),
  outcome: z.enum(["YES", "NO"]),
  generation: z.string(),
  expiry: timestamp.nullable(),
  venue: z.string(),
  title: z.string().nullable(),
  outcomeLabel: z.string().nullable(),
  image: z.string().nullable(),
});
export const socialPositionSchema = z.object({
  state: z.enum(["open", "pending", "win", "loss", "fractional", "void"]),
  entryPrice: decimal.nullable(),
  markPrice: decimal.nullable(),
  markedValueUsd: decimal.nullable(),
  pnlUsd: decimal.nullable(),
  returnFraction: decimal.nullable(),
  potentialPayoutUsd: decimal,
  feeTreatment: z.literal("excluded"),
});
export const socialThesisSchema = z.object({
  kind: z.literal("thesis"),
  purchaseMode: z.enum(["real", "paper"]),
  entryQuoteAsOf: timestamp.nullable(),
  sources: z.array(thesisSourceSchema),
  simulation: z.literal("top_ask_no_depth_fees_or_slippage").nullable(),
  previousThesisId: uuid.nullable().optional(),
  changeReason: z.string().nullable().optional(),
  id: uuid,
  author: socialProfileSchema,
  body: z.string(),
  publishedAt: timestamp,
  purchasedAt: timestamp,
  instrument: socialInstrumentSchema,
  grossNotionalUsd: decimal,
  netShares: decimal,
  position: socialPositionSchema,
  commentCount: z.number().int(),
  likeCount: z.number().int().nonnegative(),
  isLiked: z.boolean(),
  copyCount: z.number().int(),
  canCopy: z.boolean(),
  visibility: z.enum([
    "public",
    "author_hidden",
    "moderation_hidden",
    "invalidated",
  ]),
});
export const socialHunchSchema = z.object({
  ...intelTagFields,
  kind: z.literal("hunch"),
  id: uuid,
  noteType: z.enum(["signal", "context"]),
  title: z.string(),
  summary: z.string(),
  publishedAt: timestamp,
  marketId: z.string(),
  eventId: z.string().nullable(),
  side: z.enum(["YES", "NO"]).nullable(),
  strength: z.enum(["good", "strong", "neutral"]),
  commentCount: z.number().int(),
  likeCount: z.number().int().nonnegative(),
  isLiked: z.boolean(),
  copyCount: z.number().int(),
  canCopy: z.boolean(),
});
export const socialScopedFeedResponse = z.object({
  items: z.array(
    z.discriminatedUnion("kind", [socialThesisSchema, socialHunchSchema]),
  ),
  nextCursor: z.string().nullable(),
});
export const socialFeedResponse = socialScopedFeedResponse.extend({
  items: z.array(
    z.discriminatedUnion("kind", [
      socialThesisSchema,
      socialHunchSchema,
      curatedFeedItemSchema,
    ]),
  ),
});
export const socialCommentTarget = z.object({
  kind: z.enum(["thesis", "hunch"]),
  id: uuid,
});
export const socialCommentsQuery = socialPageQuery.extend({
  targetKind: z.enum(["thesis", "hunch"]),
  targetId: uuid,
});
export const socialCommentBody = z
  .object({
    target: socialCommentTarget,
    body: z.string(),
    idempotencyKey: uuid,
  })
  .strict();
export const socialCommentSchema = z.object({
  id: uuid,
  author: socialProfileSchema,
  body: z.string(),
  createdAt: timestamp,
  observedRevisionId: uuid.nullable(),
  revisionAvailable: z.boolean(),
  likeCount: z.number().int().nonnegative(),
  isLiked: z.boolean(),
});
export const socialCommentsResponse = z.object({
  items: z.array(socialCommentSchema),
  nextCursor: z.string().nullable(),
});
export const socialReportBody = z
  .object({
    targetKind: z.enum(["profile", "thesis", "comment"]),
    targetId: uuid,
    reason: z.string(),
  })
  .strict();
export const socialReportSchema = z.object({
  id: uuid,
  targetKind: z.enum(["profile", "thesis", "comment"]),
  targetId: uuid,
  reason: z.string(),
  status: z.enum(["open", "resolved"]),
  createdAt: timestamp,
});
export const socialReportsQuery = socialPageQuery.extend({
  status: z.enum(["open", "resolved"]).default("open"),
});
export const socialReportsResponse = z.object({
  items: z.array(socialReportSchema),
  nextCursor: z.string().nullable(),
});
export const socialModerationBody = z
  .object({
    targetKind: z.enum(["profile", "thesis", "comment"]),
    targetId: uuid,
    action: z.enum(["hide", "unhide", "suspend", "unsuspend"]),
    reason: z.string(),
    reportId: uuid.optional(),
  })
  .strict();
