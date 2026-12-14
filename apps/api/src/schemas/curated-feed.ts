import { z } from "zod";

const uuid = z.string().uuid();
const side = z.enum(["YES", "NO"]);
const revision = z.number().int().positive();
const marketId = z
  .string()
  .trim()
  .min(3)
  .max(240)
  .regex(/^[a-z][a-z0-9_-]*:[^\s/?#]+$/);

function isSourceLink(value: string) {
  // WHATWG URL without a base accepts "https:x.com/…", but a browser
  // opening that raw string from an HTTPS page treats it as relative.
  if (!/^https:\/\/[^/\\]/i.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      (url.hostname === "x.com" ||
        url.hostname === "twitter.com" ||
        url.hostname === "www.x.com" ||
        url.hostname === "www.twitter.com") &&
      !url.username &&
      !url.password &&
      !url.port &&
      /^\/[A-Za-z0-9_]{1,15}\/status\/\d+\/?$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export const curatedProfileInput = z
  .object({
    displayName: z.string().trim().min(1).max(100),
    xHandle: z
      .string()
      .trim()
      .regex(/^@?[A-Za-z0-9_]{1,15}$/)
      .transform((s) => s.replace(/^@/, "")),
    avatarAssetId: uuid.nullable(),
  })
  .strict();
export const curatedPostInput = z
  .object({
    profileId: uuid,
    expectedProfileRevision: revision,
    body: z.string().trim().min(1).max(4000),
    sourceUrl: z
      .string()
      .trim()
      .max(512)
      .refine(isSourceLink)
      .transform((value) => new URL(value).href)
      .nullable(),
    marketId,
    side: side.nullable(),
  })
  .strict();
export const curatedProfileCreate = curatedProfileInput
  .extend({ id: uuid })
  .strict();
export const curatedProfilePatch = curatedProfileInput
  .extend({ expectedRevision: revision })
  .strict();
export const curatedPostCreate = curatedPostInput
  .extend({
    id: uuid,
    lead: z
      .object({
        id: z.string().regex(/^[1-9]\d{0,19}$/),
        hash: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .optional(),
  })
  .strict();
export const curatedPostPatch = curatedPostInput
  .extend({ expectedRevision: revision })
  .strict();
export const curatedIdParams = z.object({ id: uuid });
export const curatedRevisionBody = z
  .object({ expectedRevision: revision })
  .strict();
export const curatedPublishBody = curatedRevisionBody.extend({
  expectedProfileRevision: revision,
});
export const curatedMarketQuery = z.object({ marketId });
const polymarketSlug = z
  .string()
  .max(240)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
export const curatedPolymarketEventQuery = z
  .object({
    eventSlug: polymarketSlug,
    marketSlug: polymarketSlug.optional(),
    q: z.string().trim().min(1).max(80).optional(),
  })
  .strict();
export const curatedListQuery = z.object({
  cursor: z.string().max(600).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
});

export const curatedMarketSchema = z.object({
  marketId,
  eventId: z.string().nullable(),
  title: z.string(),
  image: z.string().nullable(),
  availability: z.enum(["open", "closed", "unavailable"]),
  side: side.nullable(),
});
export const editorMarketSchema = curatedMarketSchema.extend({
  eventTitle: z.string().nullable().optional(),
  question: z.string().nullable().optional(),
  deadline: z.string().nullable().optional(),
  volume: z.number().nullable().optional(),
  venue: z.string().optional(),
  slug: z.string().nullable().optional(),
  rules: z.string().nullable().optional(),
  outcomes: z.array(z.string()).optional(),
  quotes: z
    .record(
      z.string(),
      z.object({ ask: z.number().nullable(), asOf: z.string().nullable() }),
    )
    .optional(),
});
export const curatedPolymarketEventSchema = z.object({
  eventTitle: z.string(),
  items: z.array(editorMarketSchema),
  hasMore: z.boolean(),
});
export const curatedAuthorSchema = z.object({
  id: uuid,
  displayName: z.string(),
  xHandle: z.string(),
  avatarUrl: z.string().nullable(),
});
export const curatedFeedItemSchema = z.object({
  kind: z.literal("curated"),
  id: uuid,
  publisher: z.literal("hunch"),
  author: curatedAuthorSchema,
  body: z.string(),
  sourceUrl: z.string().nullable(),
  market: curatedMarketSchema,
  publishedAt: z.string(),
  updatedAt: z.string(),
});

export const curatedAdminProfileSchema = curatedAuthorSchema.extend({
  avatarAssetId: uuid.nullable(),
  revision,
});
export const curatedAdminPostSchema = z.object({
  sourceLocked: z.boolean(),
  sourceKind: z.string().nullable().optional(),
  id: uuid,
  profileId: uuid,
  profileRevision: revision,
  revision,
  body: z.string(),
  sourceUrl: z.string().nullable(),
  market: editorMarketSchema,
  author: curatedAuthorSchema,
  status: z.enum(["draft", "published", "removed"]),
  publishedAt: z.string().nullable(),
  updatedAt: z.string(),
});

export type CuratedProfileInput = z.infer<typeof curatedProfileInput>;
export type CuratedPostInput = z.infer<typeof curatedPostInput>;
export type CuratedMarket = z.infer<typeof curatedMarketSchema>;
