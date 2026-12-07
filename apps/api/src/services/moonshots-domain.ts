import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { liquiditySchema } from "@hunch/shared";
import { discoveryItemSchema } from "../schemas/discovery.js";
import { normalizeMapEvidenceUrl } from "../lib/map-search-evidence-url.js";

export const DAY = 86_400_000,
  IDEAS_MS = 15 * 60_000,
  BOOK_MS = 60_000,
  BOOK_TICK_MS = 25_000,
  PUBLISHED_BOOK_REFRESH_MS = 20_000;
export const MOON_MIN_HORIZON_DAYS = 7;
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
  evidenceKey?: string;
  sourceRevised?: boolean;
  rerouted?: boolean;
  rerouteWarmAt?: number;
  link?: "direct" | "attention";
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
const storyCardSchema = baseCard.extend({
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
});
export const itemSchema = storyCardSchema.extend({
  liquidity: liquiditySchema,
});
export const watchReasonSchema = z.enum([
  "book_unavailable",
  "invalid_book",
  "one_sided",
  "price",
  "spread",
  "entry_depth",
  "exit_depth",
]);
const watchItemSchema = storyCardSchema.extend({
  availability: z.literal("watch_only"),
  watchReason: watchReasonSchema,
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
  watchItems: z.array(watchItemSchema).optional(),
  nextCursor: z.null(),
  diagnostics: z.record(z.string(), z.number().int().nonnegative()),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
export function moonFactContentKey(f: Fact) {
  const normalize = (s: string) =>
    s
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .match(/[\p{L}\p{N}\p{Sc}%+-]+/gu)
      ?.join(" ") ?? "";
  return createHash("sha256")
    .update(JSON.stringify([normalize(f.headline), normalize(f.summary)]))
    .digest("hex");
}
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
      const signature = moonFactContentKey(x),
        url = x.url.split("#")[0];
      if (
        !/[\p{L}\p{N}]/u.test(x.headline) ||
        seen.has(signature) ||
        seen.has(url)
      )
        return false;
      seen.add(signature);
      seen.add(url);
      return true;
    });
}
export function eligibleCard(c: Base, now: number) {
  const end = [
    c.timing.closeAt,
    c.timing.marketEndAt,
    c.timing.eventEndAt,
    explicitOutcomeCutoff(c.market.title, c.market.resolutionCondition),
  ]
    .filter((v): v is string => !!v)
    .map(Date.parse);
  return (
    c.market.venue === "polymarket" &&
    !!c.selection.instrument &&
    !!c.market.resolutionCondition.trim() &&
    end.length > 0 &&
    Math.min(...end) >= now + MOON_MIN_HORIZON_DAYS * DAY &&
    !/\bsports?\b|\besports?\b|\bOscars?\b|\bGrammys?\b|\bEmmys?\b|\bawards? (?:show|ceremony)\b/i.test(
      [c.market.category, c.market.eventTitle].join(" "),
    )
  );
}
const months =
  "january february march april may june july august september october november december".split(
    " ",
  );
const monthNames = [...months, ...months.map((s) => s.slice(0, 3)), "sept"];
const namedDate = `(${monthNames.join("|")})\\.?(?: (\\d{1,2}),?)? (20\\d\\d)`;
const dateLabel = new RegExp(`^(before )?${namedDate}(?: or earlier)?$`, "i");
const cutoffClause = () =>
  new RegExp(
    `\\b(no later than|on or before|by|before|through|for any (?:date|day) between (?:the date of )?market (?:creation|opening) and) (?:the )?(?:end of (20\\d\\d)|${namedDate}|(20\\d\\d)-(\\d{2})-(\\d{2}))(?!\\d)`,
    "gi",
  );
// A venue may keep a closed observation window open for delayed or corrected
// source data. A date attached to that housekeeping is not an outcome cutoff.
const administrativeDate =
  /\b(?:(?:data|quotes?|values?|results?)\s+(?:(?:is|are|was|were)\s+)?delayed|(?:delayed|corrected|revised)\s+(?:data|quotes?|values?|results?)\s+(?:(?:will|may|can)\s+)?(?:be\s+)?accepted|(?:market|contract)\s+(?:(?:will|may|can)\s+)?remain\s+open)\b/i;
const useFallback =
  /\b(?:use|using|switch to|rely on)\s+(?:(?:a|an|the)\s+)?(?:backup|fallback|alternate)\s+(?:provider|source)\b/i;
const sourceMissing =
  /\b(?:source|provider)\s+(?:fails? to (?:report|publish)|has not (?:reported|published))\s+(?:the\s+)?(?:data|quotes?|values?|results?)\b/i;
const outcomeCondition = /\bresolves? to ["“']?(?:yes|no)["”']? if\b/i;

function parseOutcomeDate(
  before: boolean,
  name: string,
  dayText: string | undefined,
  yearText: string,
) {
  const month = months.findIndex(
      (s) => s.slice(0, 3) === name.toLowerCase().slice(0, 3),
    ),
    year = Number(yearText),
    day = Number(dayText);
  if (
    month < 0 ||
    (dayText &&
      (!Number.isFinite(day) ||
        day < 1 ||
        day > new Date(Date.UTC(year, month + 1, 0)).getUTCDate()))
  )
    return null;
  // Use UTC for a conservative boundary when only a date label is supplied.
  return new Date(
    before
      ? Date.UTC(year, month, dayText ? day : 1)
      : dayText
        ? Date.UTC(year, month, day + 1)
        : Date.UTC(year, month + 1, 1),
  ).toISOString();
}
// Some families keep trading open after the selected contract's explicitly
// named decision date. Read labels and the lead resolution condition, not
// dates from examples, footnotes or prose describing past events.
export function explicitOutcomeCutoff(
  title: string,
  rules = "",
): string | null {
  const label = dateLabel.exec(title.trim());
  const values = label
    ? [parseOutcomeDate(!!label[1], label[2], label[3], label[4])]
    : [];
  const clauses = [
    title,
    ...rules
      .trim()
      .split(/\n\s*\n|(?<=[.!?])\s+(?=[A-Z])/u)
      .filter((line) =>
        /\b(?:market|contract) (?:will |would )?resolves?\b|\b(?:to qualify,? .{0,180}\bmust|resolution deadline)\b/i.test(
          line,
        ),
      ),
  ];
  for (const clause of clauses) {
    for (const match of clause.matchAll(cutoffClause())) {
      const localCondition =
        clause
          .slice(0, match.index)
          .split(/[;,]|\b(?:but|however|otherwise)\b/i)
          .at(-1) ?? "";
      if (
        clause !== title &&
        ((administrativeDate.test(localCondition) &&
          !outcomeCondition.test(localCondition)) ||
          (sourceMissing.test(localCondition) &&
            (useFallback.test(localCondition) ||
              useFallback.test(clause.slice(match.index + match[0].length)))))
      )
        continue;
      const [, op, yearEnd, name, day, year, isoYear, isoMonth, isoDay] = match;
      const before = op.toLowerCase() === "before";
      values.push(
        yearEnd
          ? new Date(Date.UTC(Number(yearEnd) + 1, 0, 1)).toISOString()
          : name
            ? parseOutcomeDate(before, name, day, year)
            : parseOutcomeDate(
                before,
                months[Number(isoMonth) - 1] ?? "",
                isoDay,
                isoYear,
              ),
      );
    }
  }
  return values.filter((x): x is string => x !== null).sort()[0] ?? null;
}
export function identity(c: Base) {
  return [
    c.market.marketId,
    c.selection.side,
    c.selection.instrument?.generation,
    c.selection.instrument?.tokenId,
  ].join("/");
}
const normalizeFactText = (value: string) =>
  value.normalize("NFC").trim().replace(/\s+/gu, " ");
const stableFact = (f: Fact) => [
  normalizeMapEvidenceUrl(f.url),
  normalizeFactText(f.headline),
  normalizeFactText(f.summary),
  f.publishedAt,
];
export function sameMoonEvidence(a: Fact, b: Fact) {
  return JSON.stringify(stableFact(a)) === JSON.stringify(stableFact(b));
}
function hashIdea(c: Base, payload: string[][]) {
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
        payload,
      ]),
    )
    .digest("hex");
}
export function ideaDigest(c: Base, facts: Fact[]) {
  return hashIdea(c, facts.map(stableFact));
}
export function legacyMoonIdeaDigest(c: Base, facts: Fact[]) {
  return hashIdea(
    c,
    facts.map((f) => [f.url, f.headline, f.summary, f.publishedAt]),
  );
}
export function moonIdeaMatches(c: Base, i: Pick<Idea, "facts" | "digest">) {
  return (
    ideaDigest(c, i.facts) === i.digest ||
    // Frozen picks and reroute receipts from the previous release keep
    // their decisions. New assessments get a stable formatting-insensitive key.
    legacyMoonIdeaDigest(c, i.facts) === i.digest
  );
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
