import { z } from "zod";
import { CASH, worldId } from "./catalog.js";
import { address, atoms, ensure, signature, USDC } from "./trade-contract.js";
import type { Provider } from "./trade-provider.js";

const raw = z
  .string()
  .regex(/^[0-9]{1,20}(?:\.0+)?$/)
  .transform((s) => s.split(".")[0].replace(/^0+(?=\d)/, ""))
  .pipe(atoms);
// Mark-to-market and average-cost valuations can include fractional microdollars.
// Round once for the integer USD projection. Never round actual token quantities.
const valuation = z
  .string()
  .max(64)
  .regex(/^\d{1,20}(?:\.\d+)?$/)
  .transform((v) => {
    const [units, frac] = v.split(".");
    return (
      BigInt(units) + (frac && frac.charAt(0) >= "5" ? 1n : 0n)
    ).toString();
  })
  .pipe(atoms);
const price = z
  .string()
  .max(48)
  .regex(/^(0(\.\d+)?|1(\.0+)?)$/);
const base = z.object({
  marketTicker: z.string().min(1).max(256),
  eventTicker: z.string().min(1).max(256),
  marketTitle: z.string(),
  outcome: z.enum(["yes", "no"]),
  outcomeMint: address,
  settlementMint: z.literal(CASH),
});
const pnl = z
  .string()
  .max(48)
  .regex(/^-?\d+(?:\.\d+)?$/)
  .nullish();
export const positionPage = z.object({
  positions: z.array(
    base.extend({
      size: raw,
      avgEntryPrice: price,
      costBasisUsd: valuation,
      marketValueUsd: valuation.nullish(),
      markPrice: price.nullish(),
      unrealizedPnlUsd: pnl,
      status: z.string(),
    }),
  ),
});
export const activityPage = z.object({
  cursor: z.string().max(256).nullish(),
  activity: z.array(
    base
      .extend({
        signature,
        eventIndex: z.int().nonnegative(),
        blockTimestamp: z.int().nonnegative(),
        kind: z.enum(["swap", "redeem", "burn"]),
        side: z.string(),
        outcomeAmount: raw,
        totalUsd: raw.nullish(),
        price: price.nullish(),
        realizedPnlUsd: pnl,
        isAutoRedeem: z.boolean().nullish(),
        receiver: address.nullish(),
      })
      .refine((row) =>
        row.kind === "swap"
          ? ["buy_" + row.outcome, "sell_" + row.outcome].includes(row.side)
          : row.side === row.kind + "_" + row.outcome,
      ),
  ),
});
export type Holding = {
  mint: string;
  amount: bigint;
  decimals: number;
  associatedRaw?: string;
};
export function balance(holdings: Holding[], mint: string) {
  return holdings
    .filter((h) => h.mint === mint)
    .reduce((sum, h) => {
      ensure(h.decimals === 6 && h.amount >= 0n, "invalid_token_balance");
      return sum + h.amount;
    }, 0n);
}
function identity(row: z.infer<typeof base>) {
  return {
    venue: "world",
    marketId: worldId(row.marketTicker),
    eventId: worldId(row.eventTicker),
    title: row.marketTitle,
    tokenId: worldId(row.outcomeMint),
    outcome: row.outcome.toUpperCase(),
  };
}
export function activityRows(page: z.infer<typeof activityPage>) {
  const seen = new Set<string>();
  const items = page.activity
    .map((row) => ({
      ...identity(row),
      id: worldId(row.signature + ":" + row.eventIndex),
      signature: row.signature,
      kind: row.kind,
      action: row.side.split("_")[0].toUpperCase(),
      at: row.blockTimestamp,
      sharesRaw: row.outcomeAmount,
      settlementRaw: row.totalUsd ?? null,
      // A receiver can be different from the outcome holder. Never infer
      // wallet income from a win, the current balance, or another receiver.
      creditedRaw: row.kind === "burn" ? "0" : (null as string | null),
      price: row.price ?? null,
      realizedPnlRaw: row.realizedPnlUsd ?? null,
      auto: row.isAutoRedeem ?? null,
      receiver: row.receiver ?? null,
    }))
    .filter((item) => !seen.has(item.id) && seen.add(item.id));
  return { items, nextCursor: page.cursor ?? null };
}

// Never overwrite a wallet's positions with an empty set on upstream lag.
// A mark is not a bid. Missing price, accounting and proceeds stay unknown.
export async function portfolio(
  provider: Pick<Provider, "positions">,
  wallet: string,
  read: () => Promise<Holding[]>,
  recent: readonly {
    marketId: string;
    tokenId: string;
    outcome: string;
    eventId?: string;
    title?: string;
  }[] = [],
  lookup?: (ids: string[]) => Promise<
    {
      marketId: string;
      tokenId: string;
      eventId: string;
      title: string;
      outcome: string;
    }[]
  >,
  includeZero = false,
) {
  const [book, assets] = await Promise.allSettled([
    provider.positions(wallet),
    read(),
  ]);
  ensure(
    book.status === "fulfilled" || assets.status === "fulfilled",
    "portfolio_unavailable",
  );
  const held = (mint: string) =>
    assets.status === "fulfilled"
      ? balance(assets.value, mint).toString()
      : null;
  const rows = book.status === "fulfilled" ? book.value.positions : [];
  const distinct = new Map(rows.map((p) => [p.outcomeMint, p]));
  let partial = distinct.size !== rows.length;
  const positions = [...distinct.values()].map((p) => {
    const current = held(p.outcomeMint);
    const synced = current === null || p.size === current;
    return {
      ...identity(p),
      sizeRaw: current ?? p.size,
      accountingPending: !synced,
      averagePrice: synced ? p.avgEntryPrice : null,
      costRaw: synced ? p.costBasisUsd : null,
      mark: p.markPrice ?? null,
      valueRaw: synced ? (p.marketValueUsd ?? null) : null,
      unrealizedPnlRaw: synced ? (p.unrealizedPnlUsd ?? null) : null,
      status: p.status,
    };
  });
  const known = new Set(positions.map((p) => p.tokenId));
  const missing =
    assets.status === "fulfilled"
      ? assets.value
          .filter(
            (h) =>
              h.amount > 0n &&
              h.mint !== USDC &&
              h.mint !== CASH &&
              !known.has(worldId(h.mint)),
          )
          .map((h) => worldId(h.mint))
      : [];
  const local = lookup
    ? await lookup(missing).catch(() => {
        partial = true;
        return [];
      })
    : [];
  for (const p of [...local, ...recent]) {
    if (known.has(p.tokenId)) continue;
    const current = held(p.tokenId.slice(6));
    if (current === null || (!includeZero && current === "0")) continue;
    known.add(p.tokenId);
    positions.push({
      venue: "world",
      marketId: p.marketId,
      eventId: p.eventId ?? "",
      title: p.title ?? p.marketId,
      tokenId: p.tokenId,
      outcome: p.outcome,
      sizeRaw: current,
      // Chain-confirmed flat and absent from the position book is a normal exit.
      accountingPending: current !== "0",
      averagePrice: null,
      costRaw: null,
      mark: null,
      valueRaw: null,
      unrealizedPnlRaw: null,
      status: "syncing",
    });
  }
  return {
    wallet,
    cashRaw: held(CASH),
    usdcRaw: held(USDC),
    partial:
      partial ||
      book.status !== "fulfilled" ||
      assets.status !== "fulfilled" ||
      positions.some((p) => p.accountingPending),
    positions: includeZero
      ? positions
      : positions.filter((p) => p.sizeRaw !== "0"),
  };
}
