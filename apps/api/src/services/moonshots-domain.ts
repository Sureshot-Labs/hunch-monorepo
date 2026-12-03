import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { liquiditySchema } from "@hunch/shared";
import { discoveryItemSchema } from "../schemas/discovery.js";

export const DAY = 86_400_000,
  IDEAS_MS = 15 * 60_000,
  BOOK_MS = 60_000;
export const REVISION = "moonshots-v2-one-link";
export const factSchema = z.object({
  url: z.string().url().max(1200),
  headline: z.string().min(1).max(400),
  summary: z.string().max(900),
  publishedAt: z.string().datetime(),
});
export type Fact = z.infer<typeof factSchema>;
export const baseCard = discoveryItemSchema.pick({
  market: true,
  selection: true,
  timing: true,
});
export type Base = z.infer<typeof baseCard>;
export type Idea = {
  card: Base;
  facts: Fact[];
  score: number;
  digest: string;
  acceptanceUnknown?: boolean;
  quote?: { bid: string | null; ask: string | null; asOf: string | null };
};
export const decisionSchema = z
  .object({
    action: z.enum(["publish", "skip"]),
    driver: z.enum(["outcome", "attention", "speculation", "none"]),
    trend: z.string(),
    next: z.string(),
    invalidatedBy: z.string(),
    reason: z.string(),
    sourceIndexes: z.array(z.number().int()),
    reviewBy: z.string(),
  })
  .strict();
export type Decision = z.infer<typeof decisionSchema>;
export { bookCheck, liquiditySchema } from "@hunch/shared";
export const itemSchema = baseCard.extend({
  id: z.string(),
  reason: z.object({
    kind: z.literal("moonshot"),
    driver: z.enum(["outcome", "attention", "speculation"]),
    trend: z.string(),
    next: z.string(),
    invalidatedBy: z.string(),
    sources: z.array(factSchema.omit({ summary: true })),
    reviewBy: z.string(),
  }),
  liquidity: liquiditySchema,
});
export const snapshotSchema = z.object({
  section: z.literal("moonshots"),
  status: z
    .enum(["ready", "checking", "no_qualifying_picks"])
    .default("checking"),
  snapshotId: z.string().uuid(),
  generatedAt: z.string().datetime(),
  sourceAsOf: z.string().datetime(),
  items: z.array(itemSchema),
  nextCursor: z.null(),
  diagnostics: z.record(z.string(), z.number().int().nonnegative()),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
export function cleanFacts(rows: Fact[], now: number) {
  const seen = new Set<string>();
  return rows
    .filter((x) => {
      try {
        const u = new URL(x.url),
          h = u.hostname.toLowerCase();
        return (
          ["https:", "http:"].includes(u.protocol) &&
          !u.username &&
          !u.password &&
          !u.port &&
          h.includes(".") &&
          !isIP(h) &&
          !h.startsWith("[") &&
          !/\.(?:localhost|local|internal|test|invalid)$/.test(h) &&
          Date.parse(x.publishedAt) <= now &&
          Date.parse(x.publishedAt) > now - 14 * DAY
        );
      } catch {
        return false;
      }
    })
    .sort(
      (a, b) =>
        b.publishedAt.localeCompare(a.publishedAt) ||
        a.url.localeCompare(b.url),
    )
    .filter((x) => {
      const headline = x.headline
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
      const url = x.url.split("#")[0];
      if (!headline || seen.has(headline) || seen.has(url)) return false;
      seen.add(headline);
      seen.add(url);
      return true;
    });
}
export function eligibleCard(c: Base, now: number) {
  const end = [c.timing.closeAt, c.timing.marketEndAt, c.timing.eventEndAt]
    .filter((v): v is string => !!v)
    .map(Date.parse);
  return (
    c.market.venue === "polymarket" &&
    !!c.selection.instrument &&
    !!c.market.resolutionCondition.trim() &&
    end.length > 0 &&
    Math.min(...end) >= now + 90 * DAY &&
    !/\bsports?\b|\besports?\b|\bOscars?\b|\bGrammys?\b|\bEmmys?\b|\bawards? (?:show|ceremony)\b/i.test(
      [c.market.category, c.market.eventTitle].join(" "),
    )
  );
}
export function identity(c: Base) {
  return [
    c.market.marketId,
    c.selection.side,
    c.selection.instrument?.generation,
    c.selection.instrument?.tokenId,
  ].join("/");
}
export function ideaDigest(c: Base, facts: Fact[]) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        REVISION,
        identity(c),
        c.market.eventTitle,
        c.market.title,
        c.market.resolutionCondition,
        c.selection.outcomeLabel,
        c.timing,
        facts,
      ]),
    )
    .digest("hex");
}
export function publishable(d: Decision, f: Fact[], now: number) {
  return (
    d.action === "publish" &&
    d.driver !== "none" &&
    [d.trend, d.next, d.invalidatedBy].every(
      (v) => v.trim().length > 0 && v.length <= 480,
    ) &&
    d.sourceIndexes.length > 0 &&
    d.sourceIndexes.every(
      (i) =>
        i >= 0 && i < f.length && Date.parse(f[i].publishedAt) > now - 14 * DAY,
    ) &&
    Number.isFinite(Date.parse(d.reviewBy)) &&
    Date.parse(d.reviewBy) > now
  );
}
