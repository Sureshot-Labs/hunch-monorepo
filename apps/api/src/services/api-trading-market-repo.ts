import type { Pool } from "@hunch/infra";
import { buildCanonicalMarketTop, TRADE_ADAPTER_VENUES } from "@hunch/shared";

import type { User } from "../auth.js";
import type { DbQuery } from "../db.js";
import {
  computeAcceptingOrders,
  readDflowNativeAcceptingOrders,
} from "../lib/market-availability.js";
import type { SupportedBotTradingVenue } from "./api-trading-types.js";
import type {
  TradingReadiness,
  VenueTradingCapabilities,
} from "./trading-types.js";
import { tradingError } from "./api-trading-utils.js";
import { canonicalMarketTokenIdSql } from "../repos/canonical-market-token-sql.js";

export type ApiTradeMarket = {
  accepting_orders: boolean | null;
  best_ask: string | null;
  best_bid: string | null;
  clob_token_ids: string | null;
  close_time: Date | null;
  condition_id?: string | null;
  event_id: string;
  event_end_time: Date | null;
  event_title: string | null;
  expiration_time: Date | null;
  id: string;
  is_initialized: boolean | null;
  last_price: string | null;
  metadata: unknown;
  neg_risk?: boolean | null;
  neg_risk_parent_condition_id?: string | null;
  neg_risk_request_id?: string | null;
  outcomes: string | null;
  question_id?: string | null;
  slug: string | null;
  status: string;
  title: string;
  token_no: string | null;
  token_yes: string | null;
  updated_at: Date | string | null;
  venue: SupportedBotTradingVenue;
  venue_market_id: string;
};

// Static adapter list only. A new catalog venue must never win a raw ticker,
// slug or outcome collision by virtue of having been indexed more recently.
const adapterVenuesSql = TRADE_ADAPTER_VENUES.map((v) => "'" + v + "'").join(
  ",",
);
const TRADE_MARKET_SELECT_SQL = `SELECT
       m.id,
       m.venue::text AS venue,
       m.venue_market_id,
       m.event_id,
       e.title AS event_title,
       e.end_date AS event_end_time,
       m.title,
       m.slug,
       m.status::text AS status,
       m.outcomes,
       m.metadata,
       m.is_initialized,
       ${canonicalMarketTokenIdSql("m", "YES")} AS token_yes,
       ${canonicalMarketTokenIdSql("m", "NO")} AS token_no,
       m.clob_token_ids,
       coalesce(m.condition_id, pm.condition_id) AS condition_id,
       pm.neg_risk AS neg_risk,
       pm_parent.condition_id AS neg_risk_parent_condition_id,
       pm.neg_risk_request_id AS neg_risk_request_id,
       pm.question_id AS question_id,
       pm.accepting_orders AS accepting_orders,
       m.close_time,
       m.expiration_time,
       m.best_bid,
       m.best_ask,
       m.last_price,
       m.updated_at
     FROM unified_markets m
     LEFT JOIN unified_events e ON e.id = m.event_id
     LEFT JOIN polymarket_markets pm
       ON pm.id = m.venue_market_id
      AND m.venue = 'polymarket'
     LEFT JOIN polymarket_markets pm_parent
       ON pm_parent.question_id = coalesce(pm.neg_risk_market_id, pm.raw->>'negRiskMarketID')`;

export async function findTradeMarketById(
  db: DbQuery,
  marketId: string,
): Promise<ApiTradeMarket | null> {
  const { rows } = await db.query<ApiTradeMarket>(
    `${TRADE_MARKET_SELECT_SQL}
     WHERE m.id = $1
       AND m.venue IN (${adapterVenuesSql})
     LIMIT 1`,
    [marketId],
  );
  return rows[0] ?? null;
}

type CanonicalMarketRefMatch = Readonly<{
  marketId: string;
  side: "YES" | "NO" | null;
}>;

async function findCanonicalMarketRefMatch(
  db: DbQuery,
  marketRef: string,
  venue?: SupportedBotTradingVenue,
): Promise<CanonicalMarketRefMatch | null> {
  const venueValues = venue ? [marketRef, venue] : [marketRef];
  const venuePredicate = venue
    ? " AND venue = $2"
    : ` AND venue IN (${adapterVenuesSql})`;

  const byVenueMarketId = await db.query<{ id: string }>(
    `SELECT id
       FROM unified_markets
      WHERE venue_market_id = $1${venuePredicate}
      ORDER BY updated_at_db DESC NULLS LAST
      LIMIT 1`,
    venueValues,
  );
  if (byVenueMarketId.rows[0]) {
    return { marketId: byVenueMarketId.rows[0].id, side: null };
  }

  const bySlug = await db.query<{ id: string }>(
    `SELECT id
       FROM unified_markets
      WHERE slug = $1${venuePredicate}
      ORDER BY updated_at_db DESC NULLS LAST
      LIMIT 1`,
    venueValues,
  );
  if (bySlug.rows[0]) {
    return { marketId: bySlug.rows[0].id, side: null };
  }

  const byToken = await db.query<{
    market_id: string;
    outcome_side: string | null;
  }>(
    `SELECT market_id, outcome_side
       FROM unified_market_tokens
      WHERE token_id = $1${venuePredicate}
      LIMIT 1`,
    venueValues,
  );
  const token = byToken.rows[0];
  if (!token) return null;
  const side = token.outcome_side?.toUpperCase();
  return {
    marketId: token.market_id,
    side: side === "YES" || side === "NO" ? side : null,
  };
}

export type ResolvedTradeMarketRef = Readonly<{
  market: ApiTradeMarket;
  side: "YES" | "NO" | null;
}>;

/**
 * Funding and execution APIs carry venue-local outcome IDs, while the unified
 * token index may store either that local ID or its venue-scoped form. Keep
 * this compatibility at one read boundary and preserve byte-for-byte identity.
 */
export function venueScopedMarketContextCandidates(
  venue: string,
  marketContextId: string,
): readonly string[] {
  const prefix = `${venue}:`;
  const localId = venueLocalMarketContextId(venue, marketContextId);
  if (!venue || !localId) return [];
  return [...new Set([localId, `${prefix}${localId}`])];
}

/**
 * Funding contracts carry venue-local outcome IDs, while the unified index
 * may retain the same outcome with its venue prefix. Normalize only that
 * known representation; arbitrary token contents remain unchanged.
 */
export function venueLocalMarketContextId(
  venue: string,
  marketContextId: string,
): string {
  const prefix = `${venue}:`;
  return marketContextId.startsWith(prefix)
    ? marketContextId.slice(prefix.length)
    : marketContextId;
}

// Funding-only exact lookup. Never add World to the bot or raw-ticker resolver.
export async function findWorldFundingMarket(db: DbQuery, marketId: string) {
  if (!marketId.startsWith("world:")) return null;
  const { rows } = await db.query<{
    id: string;
    venue: "world";
    token_yes: string;
    token_no: string;
    status: string;
    updated_at: Date | string | null;
    accepting_orders: null;
  }>(
    `select m.id,m.token_yes,m.token_no,m.venue::text as venue,m.status::text as status,m.updated_at,null::boolean as accepting_orders
       from unified_markets m where m.id=$1 and m.venue='world' and m.status='ACTIVE'
       and m.is_initialized is true and m.metadata->>'status'='active'
       and m.metadata->>'closedAt' is null and m.open_time<=now() and m.close_time>now()
       and (m.expiration_time is null or m.expiration_time>now())`,
    [marketId],
  );
  return rows[0] ?? null;
}

export async function resolveTradeMarketOutcomeIdentity(
  db: DbQuery,
  input: Readonly<{
    venue: string;
    marketId: string;
    marketContextId: string;
  }>,
) {
  if (input.venue === "world") {
    const market = await findWorldFundingMarket(db, input.marketId);
    if (!market || market.token_yes === market.token_no) return null;
    const token = "world:" + input.marketContextId;
    const side =
      market.token_yes === token
        ? ("YES" as const)
        : market.token_no === token
          ? ("NO" as const)
          : null;
    return side ? { market, side } : null;
  }
  const market = await findTradeMarketById(db, input.marketId);
  if (!market || market.venue !== input.venue) return null;

  const candidates = venueScopedMarketContextCandidates(
    input.venue,
    input.marketContextId,
  );
  if (candidates.length === 0) return null;
  const { rows } = await db.query<{ outcome_side: string | null }>(
    `SELECT outcome_side
       FROM unified_market_tokens
      WHERE market_id = $1
        AND venue = $2
        AND token_id = ANY($3::text[])`,
    [market.id, input.venue, candidates],
  );
  const sides = new Set(
    rows
      .map((row) => row.outcome_side?.toUpperCase())
      .filter((side): side is "YES" | "NO" => side === "YES" || side === "NO"),
  );
  if (sides.size !== 1) return null;
  return { market, side: [...sides][0] ?? null };
}

export async function resolveTradeMarketByRef(
  db: DbQuery,
  marketRef: string,
): Promise<ResolvedTradeMarketRef | null> {
  const exact = await findTradeMarketById(db, marketRef);
  if (exact) return { market: exact, side: null };
  const match = await findCanonicalMarketRefMatch(db, marketRef);
  if (!match) return null;
  const market = await findTradeMarketById(db, match.marketId);
  return market ? { market, side: match.side } : null;
}

export async function findTradeMarketByRef(
  db: DbQuery,
  marketRef: string,
): Promise<ApiTradeMarket | null> {
  return (await resolveTradeMarketByRef(db, marketRef))?.market ?? null;
}

export async function findTradeMarketByRefForVenue(
  db: DbQuery,
  marketRef: string,
  venue: SupportedBotTradingVenue,
): Promise<ApiTradeMarket | null> {
  const exact = await findTradeMarketById(db, marketRef);
  if (exact) return exact.venue === venue ? exact : null;
  const match = await findCanonicalMarketRefMatch(db, marketRef, venue);
  return match ? findTradeMarketById(db, match.marketId) : null;
}

export async function loadUser(pool: Pool, userId: string): Promise<User> {
  const { rows } = await pool.query<{
    avatar_url: string | null;
    created_at: Date;
    display_name: string | null;
    email: string | null;
    id: string;
    is_active: boolean;
    is_admin: boolean | null;
    is_verified: boolean;
    kalshi_proof_bypass: boolean | null;
    last_login_at: Date | null;
    privy_user_id: string | null;
    updated_at: Date;
    username: string | null;
  }>(
    `SELECT id, privy_user_id, email, username, display_name, avatar_url,
            is_admin, kalshi_proof_bypass, is_active, is_verified, created_at,
            updated_at, last_login_at
       FROM users
      WHERE id = $1
      LIMIT 1`,
    [userId],
  );
  const row = rows[0];
  if (!row) {
    throw tradingError({
      code: "insufficient_readiness",
      message: "User not found.",
      statusCode: 404,
    });
  }
  return {
    id: row.id,
    privyUserId: row.privy_user_id ?? undefined,
    email: row.email ?? undefined,
    username: row.username ?? undefined,
    displayName: row.display_name ?? undefined,
    avatarUrl: row.avatar_url ?? undefined,
    isAdmin: Boolean(row.is_admin),
    kalshiProofBypass: Boolean(row.kalshi_proof_bypass),
    isActive: row.is_active,
    isVerified: row.is_verified,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastLoginAt: row.last_login_at ?? undefined,
  };
}

export async function verifyLinkedWallet(input: {
  pool: Pool;
  userId: string;
  walletAddress: string | null;
  walletChain: string | null | undefined;
}): Promise<boolean> {
  if (!input.walletAddress || !input.walletChain) return false;
  const { rowCount } = await input.pool.query(
    `SELECT 1
       FROM user_wallets
      WHERE user_id = $1
        AND wallet_type = $2
        AND is_verified = true
        AND (
          ($2 = 'ethereum' AND lower(wallet_address) = lower($3))
          OR ($2 <> 'ethereum' AND wallet_address = $3)
        )
      LIMIT 1`,
    [input.userId, input.walletChain, input.walletAddress],
  );
  return (rowCount ?? 0) > 0;
}

export async function loadMarket(
  db: DbQuery,
  marketId: string | null | undefined,
): Promise<ApiTradeMarket> {
  if (!marketId) {
    throw tradingError({
      code: "invalid_trade_request",
      message: "Trade target market id is required.",
      statusCode: 400,
    });
  }
  const row = await findTradeMarketById(db, marketId);
  if (!row) {
    throw tradingError({
      code: "invalid_trade_request",
      message: "Market not found.",
      statusCode: 404,
    });
  }
  if (
    row.venue !== "polymarket" &&
    row.venue !== "limitless" &&
    row.venue !== "kalshi"
  ) {
    throw tradingError({
      code: "unsupported_capability",
      message: "Venue is not supported for Telegram bot trading.",
      venue: row.venue,
    });
  }
  return row;
}

export async function loadMarketForVenue(
  db: DbQuery,
  marketId: string | null | undefined,
  venue: SupportedBotTradingVenue,
): Promise<ApiTradeMarket> {
  const market = await loadMarket(db, marketId);
  if (market.venue !== venue) {
    throw tradingError({
      code: "invalid_trade_request",
      message: `Market venue mismatch. Expected ${venue}, got ${market.venue}.`,
      statusCode: 400,
      venue,
    });
  }
  return market;
}

export function isOrderable(
  market: Pick<
    ApiTradeMarket,
    | "accepting_orders"
    | "close_time"
    | "event_end_time"
    | "expiration_time"
    | "metadata"
    | "status"
    | "venue"
  >,
): boolean {
  return computeAcceptingOrders({
    venue: market.venue,
    status: market.status,
    pmAcceptingOrders: market.accepting_orders,
    closeTime: market.close_time,
    expirationTime: market.expiration_time,
    eventEndTime: market.event_end_time,
    dflowNativeAcceptingOrders: readDflowNativeAcceptingOrders(market.metadata),
  });
}

export function isKalshiMarketMintContextValid(input: {
  inputMint: string | null | undefined;
  market: Pick<ApiTradeMarket, "token_no" | "token_yes">;
  outputMint: string | null | undefined;
  usdcMint: string;
}): boolean {
  const normalizeMint = (mint: string | null | undefined) => {
    const trimmed = mint?.trim() ?? "";
    return trimmed.startsWith("sol:") ? trimmed.slice(4) : trimmed;
  };
  const expectedUsdc = normalizeMint(input.usdcMint);
  const inputMint = normalizeMint(input.inputMint);
  const outputMint = normalizeMint(input.outputMint);
  if (!expectedUsdc || inputMint !== expectedUsdc || !outputMint) return false;
  return [input.market.token_yes, input.market.token_no]
    .map(normalizeMint)
    .filter(Boolean)
    .includes(outputMint);
}

export function tokenForSide(
  market: ApiTradeMarket,
  side: "NO" | "YES",
): string {
  const token = side === "YES" ? market.token_yes : market.token_no;
  if (!token) {
    throw tradingError({
      code: "invalid_trade_request",
      message: "Market token for requested side is unavailable.",
      venue: market.venue,
    });
  }
  return token;
}

export function readiness(
  venue: SupportedBotTradingVenue,
  capabilities: VenueTradingCapabilities,
  input:
    | {
        ok: true;
        maxExecutableBuyUsd?: number | null;
        message?: string | null;
        raw?: unknown;
      }
    | {
        ok: false;
        code: string;
        maxExecutableBuyUsd?: number | null;
        message: string;
        repair?: TradingReadiness["repair"];
        raw?: unknown;
        setupRequired?: boolean;
      },
): TradingReadiness {
  return {
    ready: input.ok,
    executable: input.ok,
    reasonCode: input.ok ? null : input.code,
    message: input.ok ? (input.message ?? null) : input.message,
    setupRequired: input.ok ? false : (input.setupRequired ?? false),
    capabilities,
    ...(input.maxExecutableBuyUsd !== undefined
      ? { maxExecutableBuyUsd: input.maxExecutableBuyUsd }
      : {}),
    ...(!input.ok && input.repair ? { repair: input.repair } : {}),
    ...(input.raw !== undefined ? { raw: input.raw } : {}),
  };
}

export async function bestAskForToken(
  pool: Pool,
  tokenId: string,
): Promise<number | null> {
  const { rows } = await pool.query<{
    best_ask: string | null;
    best_bid: string | null;
    ts: Date | string | null;
  }>(
    `
      select ts, best_bid, best_ask
      from unified_token_top_latest
      where token_id = $1
      limit 1
    `,
    [tokenId],
  );
  const row = rows[0];
  const ask = buildCanonicalMarketTop({
    yesTop: row
      ? {
          bestAsk: row.best_ask,
          bestBid: row.best_bid,
          ts: row.ts,
        }
      : null,
  }).yesAsk;
  return ask != null && ask > 0 && ask < 1 ? ask : null;
}
