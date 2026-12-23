import {
  deriveExactWindowDurationMinutes,
  type UnifiedEventRow,
  type UnifiedMarketRow,
} from "@hunch/db";
import bs58 from "bs58";
import { z } from "zod";

import { CASH } from "./cash.js";
export { CASH };
export const worldId = (value: string) => "world:" + value;
const ticker = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s:\p{Cc}]+$/u);
const unix = z.int().nonnegative().max(253402300799);
const mint = z
  .string()
  .min(32)
  .max(44)
  .refine((value) => {
    try {
      return bs58.decode(value).length === 32;
    } catch {
      return false;
    }
  });
const text = z.string().max(4096).nullish();
export const worldPrice = z
  .string()
  .regex(/^(0(\.\d+)?|1(\.0+)?)$/)
  .transform(Number)
  .nullable();
const price = worldPrice.optional();
const metric = z.number().nonnegative().nullish();
// Optional provider copy must not invalidate an otherwise tradeable book.
const MAX_COPY = 32768;
const providerText = z.string().trim().min(1).max(MAX_COPY);
const descriptionText = providerText.optional().catch(undefined);
const ruleValue = z.discriminatedUnion("type", [
  z.object({ type: z.literal("string"), value: providerText }),
  z.object({ type: z.literal("timestamp"), value: unix }),
]);
// World sends an independent dictionary per rule. Render it once, as
// text. Never display partial terms if a required value cannot be read.
const ruleText = z
  .union([
    providerText,
    z
      .object({
        template: providerText,
        tokens: z.record(z.string(), z.unknown()).optional(),
      })
      .transform(({ template, tokens }) => {
        let remaining = MAX_COPY;
        const result = template.replace(
          /\{([^{}]+)\}/g,
          (placeholder, key: string) => {
            if (!tokens || !Object.hasOwn(tokens, key) || remaining < 0)
              return placeholder;
            const token = ruleValue.safeParse(tokens[key]);
            if (!token.success) return placeholder;
            const value =
              token.data.type === "timestamp"
                ? new Date(token.data.value * 1000)
                    .toISOString()
                    .replace("T", " ")
                    .replace(".000Z", " UTC")
                : token.data.value;
            remaining -= value.length;
            return remaining >= 0 ? value : placeholder;
          },
        );
        return result.length <= MAX_COPY && !/[{}]/.test(result)
          ? result
          : undefined;
      }),
  ])
  .optional()
  .catch(undefined);
function description(...parts: (string | null | undefined)[]) {
  const lines = parts
    .map((part) => part?.trim())
    .filter((line): line is string => !!line);
  return [...new Set(lines)].join("\n\n") || undefined;
}
const common = {
  ticker,
  title: z.string().max(4096),
  subtitle: text,
  description: descriptionText,
  imageUrl: text,
  marketKind: text,
  volume: metric,
  volume24h: metric,
  openInterest: metric,
  trades24h: metric,
};
export const eventSchema = z.object({
  ...common,
  settlementSources: z
    .array(z.object({ name: z.string().trim().min(1).max(256) }))
    .max(32)
    .optional()
    .catch(undefined),
  updatedAt: unix.nullish(),
  seriesTicker: text,
  category: text,
  strikeDate: unix.nullish(),
  gameEventTicker: ticker.nullish(),
  mutuallyExclusive: z.boolean().optional(),
  liquidity: metric,
});
export const marketSchema = z.object({
  ...common,
  rulesPrimary: ruleText,
  rulesSecondary: ruleText,
  updatedAt: unix,
  eventTicker: ticker,
  marketType: text,
  yesSubTitle: text,
  noSubTitle: text,
  openTime: unix,
  closeTime: unix,
  expirationTime: unix.nullish(),
  closedAt: unix.nullish(),
  status: z.enum([
    "initialized",
    "active",
    "inactive",
    "determined",
    "finalized",
  ]),
  result: z.string().max(32),
  line: z.number().nullish(),
  side: text,
  subject: text,
  yesBid: price,
  yesAsk: price,
  noBid: price,
  noAsk: price,
  volume24hFp: z
    .string()
    .regex(/^\d+(\.\d+)?$/)
    .transform(Number)
    .pipe(z.number())
    .nullish(),
  accounts: z.object({
    [CASH]: z
      .object({
        yesMint: mint,
        noMint: mint,
        marketLedger: mint,
        isInitialized: z.boolean(),
        redemptionStatus: text,
        scalarOutcomePct: z.int().min(0).max(10000).nullish(),
      })
      .refine((a) => a.yesMint !== a.noMint),
  }),
});
export type WorldMarket = z.infer<typeof marketSchema>;
export type WorldEvent = z.infer<typeof eventSchema>;
const instant = (seconds: number | null | undefined) =>
  seconds == null ? undefined : new Date(seconds * 1000);

export function mapEvent(e: WorldEvent): UnifiedEventRow {
  const sources = [...new Set(e.settlementSources?.map((s) => s.name))];
  return {
    id: worldId(e.ticker),
    venue: "world",
    venue_event_id: e.ticker,
    title: e.title,
    category: e.category ?? undefined,
    description: description(
      e.description,
      e.subtitle,
      sources.length ? "Settlement sources: " + sources.join(", ") : undefined,
    ),
    series_key: e.seriesTicker ?? undefined,
    image: e.imageUrl ?? undefined,
    status: "ACTIVE",
    volume_total: e.volume ?? undefined,
    volume_24h: e.volume24h ?? undefined,
    liquidity: e.liquidity ?? undefined,
    open_interest: e.openInterest ?? undefined,
    updated_at: instant(e.updatedAt),
    metadata: {
      sourceVersion: e.updatedAt,
      gameEventTicker: e.gameEventTicker,
      marketKind: e.marketKind,
      mutuallyExclusive: e.mutuallyExclusive,
      strikeDate: e.strikeDate,
    },
  };
}

function settlement(m: WorldMarket) {
  if (m.status !== "finalized") return;
  const result = m.result.toLowerCase();
  if (result === "yes" || result === "no")
    return { side: result.toUpperCase(), bps: result === "yes" ? 10000 : 0 };
  const bps = m.accounts[CASH].scalarOutcomePct;
  if ((result === "" || result === "scalar") && bps != null)
    return { side: "SCALAR", bps };
}

export function mapMarket(m: WorldMarket): UnifiedMarketRow {
  const account = m.accounts[CASH];
  const resolved = settlement(m);
  const closed = m.status === "determined" || m.status === "finalized";
  const openTime = instant(m.openTime);
  const closeTime = instant(m.closeTime);
  // Only current, active books contribute quotes. Never synthesize a missing side.
  const quoted = m.status === "active";
  return {
    id: worldId(m.ticker),
    venue: "world",
    venue_market_id: m.ticker,
    event_id: worldId(m.eventTicker),
    title: m.title,
    description: description(
      m.description,
      m.rulesPrimary,
      m.rulesSecondary,
      m.subtitle,
    ),
    market_type: m.marketType ?? "binary",
    image: m.imageUrl ?? undefined,
    status: resolved ? "SETTLED" : closed ? "CLOSED" : "ACTIVE",
    open_time: openTime,
    close_time: closeTime,
    expiration_time: instant(m.expirationTime),
    duration_minutes:
      deriveExactWindowDurationMinutes({ openTime, closeTime }) ?? undefined,
    updated_at: instant(m.updatedAt),
    best_bid: quoted ? (m.yesBid ?? undefined) : undefined,
    best_ask: quoted ? (m.yesAsk ?? undefined) : undefined,
    volume_total: m.volume ?? undefined,
    volume_24h: m.volume24hFp ?? m.volume24h ?? undefined,
    open_interest: m.openInterest ?? undefined,
    token_yes: worldId(account.yesMint),
    token_no: worldId(account.noMint),
    outcomes: JSON.stringify(["Yes", "No"]),
    market_ledger: account.marketLedger,
    settlement_mint: CASH,
    is_initialized: account.isInitialized,
    redemption_status: account.redemptionStatus ?? undefined,
    resolved_outcome: resolved?.side,
    resolved_outcome_pct: resolved?.bps,
    metadata: {
      sourceVersion: m.updatedAt,
      status: m.status,
      closedAt: m.closedAt,
      result: m.result,
      yesMint: account.yesMint,
      noMint: account.noMint,
      yesLabel: m.yesSubTitle,
      noLabel: m.noSubTitle,
      marketKind: m.marketKind,
      line: m.line,
      side: m.side,
      subject: m.subject,
      trades24h: m.trades24h,
      noBid: quoted ? m.noBid : null,
      noAsk: quoted ? m.noAsk : null,
    },
  };
}
