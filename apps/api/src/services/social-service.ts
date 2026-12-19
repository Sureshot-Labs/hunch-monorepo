import {
  requireAllowedSocialText,
  isSocialTextAllowed,
} from "./social-content-filter.js";
import { tx, type Pool } from "@hunch/infra";
import type { DbQuery } from "../db.js";
import { readDflowNativeAcceptingOrders } from "../lib/market-availability.js";
import { publicHunchAcceptingOrders } from "./hunch-market-availability.js";
import { loadCuratedFeedItems } from "./curated-feed.js";
import {
  DEFAULT_SOCIAL_POLICY,
  resolveSocialPolicy,
  SocialPolicyUnavailableError,
  type SocialPolicy,
} from "./social-policy.js";
import {
  readVerifiedBuy,
  requestVerifiedBuyRefresh,
  type VerifiedBuyFacts,
} from "./verified-buy.js";
import {
  decodeSocialCursor,
  divideSocialDecimal,
  encodeSocialCursor,
  normalizeSocialHandle,
  socialFingerprint,
  SocialError,
  socialPositionMetrics,
  socialText,
  subtractSocialDecimal,
} from "./social-primitives.js";
import {
  SOCIAL_PUBLIC_AI,
  SOCIAL_PUBLIC_AUTHOR as publicAuthor,
  SOCIAL_NO_BLOCK as noBlock,
  SOCIAL_PUBLIC_THESIS as publicThesis,
  SOCIAL_VALID_ROOT_JOIN,
} from "./social-visibility.js";
import { meetsPublicationMinimum } from "./social-publication-minimum.js";
import { buildSocialInstrument } from "./social-instrument.js";
import { readFilledOrderThesisSnapshot } from "./social-thesis-purchase.js";
import {
  verifiedBuyFactsSchema,
  filledOrderThesisSnapshotSchema,
  paperBuySnapshotSchema,
  type SocialBuySnapshot,
} from "../schemas/social-trade.js";
import { recordOnboardingProfileWrite } from "./onboarding-service.js";
import {
  decodeTraderRankingCursor,
  encodeTraderRankingCursor,
} from "./social-trader-ranking-cursor.js";
import { buildSocialTraderStatisticsRevision } from "./social-trader-statistics-policy.js";
import { paperPerformanceSchema } from "../schemas/social.js";
import { loadIntelTags } from "./intel-tags-loader.js";
import { emptyIntelTags } from "./intel-tags.js";
import { publicPaperAtFeedCutoffSql } from "./paper-revision-identity.js";

type Row = {
  is_agent?: boolean;
  id: string;
  handle: string | null;
  display_name: string | null;
  bio: string | null;
  avatar_url: string | null;
  joined_at: string;
  is_following: boolean;
  is_blocked: boolean;
  follower_count: number;
  following_count: number;
  venue: string;
  status: string;
  close_time: Date | null;
  open_time?: Date | null;
  is_initialized?: boolean;
  expiration_time: Date | null;
  event_end_time: Date | null;
  event_status: string | null;
  resolved_outcome: string | null;
  pm_accepting_orders: boolean | null;
  metadata: unknown;
  outcomes: unknown;
  current_token_id: string | null;
  event_id: string | null;
  list_statistics?: {
    wins: number;
    losses: number;
    winRate: string | null;
    primaryCategory: string | null;
  } | null;
};
type PurchaseRef = { kind: "order" | "execution"; id: string };
type Target = { kind: "thesis" | "hunch"; id: string };
type LikeTarget = { kind: "thesis" | "hunch" | "comment"; id: string };
type Page = { cursor?: string; limit?: number };
export type SocialFeedInput = Page & {
  mode: "all" | "following";
  source: "all" | "thesis" | "hunch";
  authorId?: string;
  marketId?: string;
  eventId?: string;
  includeCurated?: boolean;
};

const profileColumns = `u.id, u.is_agent, u.handle, u.display_name, u.bio, coalesce(a.public_url,u.avatar_url) as avatar_url,
  u.created_at::text as joined_at,
  exists(select 1 from user_follows f where f.follower_user_id=$1::uuid and f.followed_user_id=u.id) as is_following,
  exists(select 1 from user_blocks b where b.blocker_user_id=$1::uuid and b.blocked_user_id=u.id) as is_blocked,
  (select count(*)::int from user_follows f where f.followed_user_id=u.id) as follower_count,
  (select count(*)::int from user_follows f where f.follower_user_id=u.id) as following_count`;

const likeTargetColumns = {
  thesis: "thesis_id",
  hunch: "ai_note_id",
  comment: "comment_id",
} as const;

// Only called by bounded item hydration, never by feed candidate selection.
// Target-first indexes bound these aggregates to each selected post/comment.
function likeColumns(kind: LikeTarget["kind"], targetId: string): string {
  const column = likeTargetColumns[kind];
  // Preserve target-index order before the author join even when a popular
  // unrelated target dominates estimates. Otherwise a correlated count can
  // choose a whole-likes-table scan once per selected item.
  return `(select count(*)::int from (
      select liked.user_id from social_likes liked where liked.${column}=${targetId}
      order by liked.${column},liked.user_id offset 0
    ) target_likes where (select liker.is_active and liker.social_suspended_at is null
      from users liker where liker.id=target_likes.user_id)) as like_count,
    exists(select 1 from social_likes liked where liked.${column}=${targetId} and liked.user_id=$1::uuid) as is_liked`;
}

function profile(row: Row) {
  return {
    id: row.id,
    isAgent: Boolean(row.is_agent),
    handle: row.handle && isSocialTextAllowed(row.handle) ? row.handle : null,
    displayName: isSocialTextAllowed(row.display_name ?? "")
      ? row.display_name?.trim() ||
        (row.handle && isSocialTextAllowed(row.handle)
          ? row.handle
          : "Hunch trader")
      : "Hunch trader",
    bio: isSocialTextAllowed(row.bio ?? "") ? (row.bio ?? null) : null,
    avatarUrl: row.avatar_url ?? null,
    joinedAt: row.joined_at,
    isFollowing: Boolean(row.is_following),
    isBlocked: Boolean(row.is_blocked),
    followerCount: row.follower_count ?? 0,
    followingCount: row.following_count ?? 0,
    ...(row.list_statistics !== undefined
      ? { statistics: row.list_statistics }
      : {}),
  };
}
function limitFor(
  requested: number | undefined,
  policy: { pageSize: number; maxPageSize: number },
): number {
  return Math.min(requested ?? policy.pageSize, policy.maxPageSize);
}
async function actor(db: DbQuery, userId: string, allowSuspended = false) {
  const { rows } = await db.query(
    `select id,social_suspended_at from users where id=$1 and is_active for update`,
    [userId],
  );
  if (!rows[0]) throw new SocialError("user_unavailable", 403);
  if (!allowSuspended && rows[0].social_suspended_at)
    throw new SocialError("social_suspended", 403);
}

async function readPagePolicy(db: DbQuery) {
  try {
    return (await resolveSocialPolicy(db)).policy;
  } catch (error) {
    if (!(error instanceof SocialPolicyUnavailableError)) throw error;
    // Only structural pagination falls back. Config never claims this is current.
    return {
      pageSize: DEFAULT_SOCIAL_POLICY.pageSize,
      maxPageSize: DEFAULT_SOCIAL_POLICY.maxPageSize,
    };
  }
}

export async function readSocialMarket(
  db: DbQuery,
  marketId: string,
  lock = false,
): Promise<Row | null> {
  const { rows } = await db.query(
    `select m.*, e.status as event_status,e.end_date as event_end_time,pm.accepting_orders as pm_accepting_orders
    from unified_markets m left join unified_events e on e.id=m.event_id
    left join polymarket_markets pm on m.venue='polymarket' and pm.id=m.venue_market_id
    where m.id=$1 ${lock ? "for share of m" : ""}`,
    [marketId],
  );
  return rows[0] ?? null;
}
export function socialMarketAccepting(row: Row | null): boolean {
  return (
    row !== null &&
    publicHunchAcceptingOrders({
      venue: row.venue,
      world: {
        openTime: row.open_time,
        initialized: row.is_initialized,
        metadata: row.metadata,
      },
      status: row.status,
      closeTime: row.close_time,
      expirationTime: row.expiration_time,
      eventEndTime: row.event_end_time,
      eventStatus: row.event_status,
      resolvedOutcome: row.resolved_outcome,
      pmAcceptingOrders: row.pm_accepting_orders,
      dflowNativeAcceptingOrders: readDflowNativeAcceptingOrders(row.metadata),
    })
  );
}
const market = readSocialMarket;
const accepting = socialMarketAccepting;

export function socialInstrumentMatches(
  instrument: SocialBuySnapshot["instrument"],
  row: Pick<Row, "venue" | "current_token_id" | "expiration_time" | "metadata">,
  limitlessPositionContract?: string,
): boolean {
  const current = buildSocialInstrument({
    marketId: instrument.marketId,
    venue: row.venue,
    outcome: instrument.outcome,
    tokenId: row.current_token_id,
    expiry: row.expiration_time
      ? new Date(row.expiration_time).toISOString()
      : null,
    metadata: row.metadata,
    limitlessPositionContract,
  });
  return (
    current !== null &&
    current.tokenId === instrument.tokenId &&
    current.generation === instrument.generation &&
    current.expiry === instrument.expiry
  );
}
function outcomeLabel(row: Row, outcome: string) {
  try {
    const values =
      typeof row.outcomes === "string"
        ? JSON.parse(row.outcomes)
        : row.outcomes;
    return Array.isArray(values)
      ? (values[outcome === "NO" ? 1 : 0] ?? outcome)
      : outcome;
  } catch {
    return outcome;
  }
}

export class SocialService {
  constructor(
    private readonly db: Pool,
    private readonly checkWrite: (
      userId: string,
      policy: SocialPolicy,
      kind: "write" | "comment" | "report" | "like",
    ) => Promise<void> = async () => {},
    private readonly options: {
      limitlessPositionContract?: string;
      feedCursorSecret?: string;
      worldConfigured?: boolean;
    } = {},
  ) {}

  private async worldCopyAccess(
    viewerId: string | null,
    rows: readonly { venue: string }[],
  ) {
    if (
      !viewerId ||
      !this.options.worldConfigured ||
      !rows.some((r) => r.venue === "world")
    )
      return false;
    const { canBuyWorld } = await import("./venue-lifecycle.js");
    return canBuyWorld(this.db, viewerId).catch(() => false);
  }

  private instrumentMatches(
    instrument: VerifiedBuyFacts["instrument"],
    row: Row,
  ): boolean {
    return socialInstrumentMatches(
      instrument,
      row,
      this.options.limitlessPositionContract,
    );
  }

  private async purchaseMarket(
    db: DbQuery,
    facts: Pick<SocialBuySnapshot, "instrument">,
    lock = false,
  ) {
    const selected = await market(db, facts.instrument.marketId, lock);
    if (!selected) return null;
    const token = await db.query(
      `select token_id from unified_tokens where token_id=$1 and market_id=$2 and side=$3`,
      [
        facts.instrument.tokenId,
        facts.instrument.marketId,
        facts.instrument.outcome,
      ],
    );
    selected.current_token_id = token.rows[0]?.token_id ?? null;
    return this.instrumentMatches(facts.instrument, selected) ? selected : null;
  }

  async getProfile(viewerId: string | null, userId: string) {
    const { rows } = await this.db.query(
      `select ${profileColumns} from users u left join content_assets a on a.id=u.avatar_asset_id and a.status='ready'
      where u.id=$2 and ${publicAuthor} and ${noBlock}`,
      [viewerId, userId],
    );
    if (!rows[0]) throw new SocialError("profile_not_found", 404);
    let statistics: Awaited<
      ReturnType<SocialService["profileStatistics"]>
    > | null;
    try {
      statistics = await this.profileStatistics(userId);
    } catch (error) {
      if (!(error instanceof SocialPolicyUnavailableError)) throw error;
      statistics = null;
    }
    return {
      profile: profile(rows[0]),
      statistics,
      paperPerformance: rows[0].is_agent
        ? await this.readPaperPerformance(userId)
        : null,
    };
  }

  private async readPaperPerformance(userId: string) {
    const { rows } = await this.db.query(
      `select statistics->'paperPerformance' as performance,computed_at
       from social_trader_statistics where user_id=$1`,
      [userId],
    );
    const parsed = paperPerformanceSchema.safeParse(rows[0]?.performance);
    return parsed.success
      ? {
          ...parsed.data,
          computedAt: new Date(rows[0].computed_at).toISOString(),
        }
      : null;
  }

  /** Background statistics refresh only; public reads use the existing derived cache. */
  async paperPerformance(userId: string) {
    // Author-indexed history includes hidden theses: moderation must not erase losses.
    // Stream bounded pages instead of loading the author's entire history into memory.
    let after: { at: string; id: string } | null = null;
    let settled = 0,
      pending = 0,
      voided = 0,
      unknown = 0;
    let costUsd = "0",
      pnlUsd = "0";
    for (;;) {
      const result = await this.db.query(
        `with selected_theses as materialized (
          select t.* from user_theses t where t.author_id=$1
          ${after ? "and (t.published_at,t.id)<($2::timestamptz,$3::uuid)" : ""}
          order by t.published_at desc,t.id desc limit 200
        ) select t.*,t.published_at::text as sort_at,m.venue,m.metadata,m.expiration_time,m.status as market_status,
          m.resolved_outcome,m.resolved_outcome_pct::text,
          tok.token_id as current_token_id
          from selected_theses t left join unified_markets m on m.id=t.market_id
          left join unified_tokens tok on tok.token_id=t.token_id and tok.market_id=t.market_id and tok.side=t.outcome
          order by t.published_at desc,t.id desc`,
        after ? [userId, after.at, after.id] : [userId],
      );
      for (const row of result.rows) {
        if (row.purchase_mode !== "paper") continue;
        const parsed = paperBuySnapshotSchema.safeParse(row.buy_snapshot);
        if (
          !parsed.success ||
          row.proof_invalidated_at ||
          !this.instrumentMatches(parsed.data.instrument, row)
        ) {
          unknown++;
          continue;
        }
        const facts = parsed.data;
        const metrics = socialPositionMetrics({
          notional: facts.grossNotionalUsd,
          grossShares: facts.grossShares,
          netShares: facts.netShares,
          outcome: facts.instrument.outcome,
          resolvedOutcome: row.resolved_outcome,
          resolvedOutcomePct: row.resolved_outcome_pct,
          active: false,
          mark: null,
        });
        if (metrics.state === "void") voided++;
        else if (metrics.pnlUsd === null) {
          if (row.market_status === "SETTLED") unknown++;
          else pending++;
        } else {
          settled++;
          costUsd = subtractSocialDecimal(
            costUsd,
            `-${facts.grossNotionalUsd}`,
          );
          pnlUsd = subtractSocialDecimal(
            pnlUsd,
            metrics.pnlUsd.startsWith("-")
              ? metrics.pnlUsd.slice(1)
              : `-${metrics.pnlUsd}`,
          );
        }
      }
      if (result.rows.length < 200) break;
      const last: { sort_at: string; id: string } =
        result.rows[result.rows.length - 1];
      after = { at: last.sort_at, id: last.id };
    }
    return {
      settled,
      pending,
      void: voided,
      unknown,
      costUsd,
      pnlUsd,
      returnFraction: divideSocialDecimal(pnlUsd, costUsd),
      basis: "settled_paper_purchases" as const,
    };
  }

  async profileByHandle(viewerId: string | null, handle: string) {
    const { rows } = await this.db.query(
      `select id from users where handle=lower($1) and is_active and social_suspended_at is null`,
      [handle.trim()],
    );
    if (!rows[0]) throw new SocialError("profile_not_found", 404);
    return this.getProfile(viewerId, rows[0].id);
  }

  async handleAvailability(userId: string | null, raw: string) {
    const { policy } = await resolveSocialPolicy(this.db);
    const handle = normalizeSocialHandle(
      raw,
      policy.handleMinLength,
      policy.handleMaxLength,
    );
    requireAllowedSocialText(handle);
    const { rows } = await this.db.query(
      `select id from users where handle=$1`,
      [handle],
    );
    return { handle, available: !rows[0] || rows[0].id === userId };
  }

  async updateProfile(
    userId: string,
    input: {
      handle?: string;
      displayName?: string;
      bio?: string;
      avatarAssetId?: string | null;
    },
  ) {
    const { policy } = await resolveSocialPolicy(this.db);
    if (!policy.enabled) throw new SocialError("social_disabled", 503);
    await this.checkWrite(userId, policy, "write");
    const handle =
      input.handle === undefined
        ? undefined
        : requireAllowedSocialText(
            normalizeSocialHandle(
              input.handle,
              policy.handleMinLength,
              policy.handleMaxLength,
            ),
          );
    const displayName =
      input.displayName === undefined
        ? undefined
        : requireAllowedSocialText(
            socialText(input.displayName, policy.displayNameMaxGraphemes),
          );
    const bio =
      input.bio === undefined
        ? undefined
        : requireAllowedSocialText(
            socialText(input.bio, policy.bioMaxGraphemes, true),
          );
    try {
      await tx(this.db, async (db) => {
        await actor(db, userId);
        let avatarUrl: string | null = null;
        if (input.avatarAssetId) {
          const assets = await db.query(
            `select public_url from content_assets where id=$1 and owner_user_id=$2 and kind='image' and status='ready' and metadata @> '{"avatarModerationConsentVersion":1}'::jsonb for update`,
            [input.avatarAssetId, userId],
          );
          if (!assets.rows[0]) throw new SocialError("avatar_unavailable", 409);
          avatarUrl = assets.rows[0].public_url;
        }
        const { rows } = await db.query(
          `select handle,handle_changed_at from users where id=$1`,
          [userId],
        );
        if (
          handle !== undefined &&
          handle !== rows[0].handle &&
          rows[0].handle_changed_at &&
          Date.now() - new Date(rows[0].handle_changed_at).getTime() <
            policy.handleCooldownSeconds * 1000
        )
          throw new SocialError("handle_cooldown", 409);
        await db.query(
          `update users set
          handle=case when $2::boolean then $3 else handle end,
          handle_changed_at=case when $2::boolean and handle is distinct from $3 then now() else handle_changed_at end,
          display_name=case when $4::boolean then $5 else display_name end,
          bio=case when $6::boolean then $7 else bio end,
          avatar_asset_id=case when $8::boolean then $9::uuid else avatar_asset_id end,
          avatar_url=case when $8::boolean then $10 else avatar_url end,
          profile_name_edited_at=case when $4::boolean then now() else profile_name_edited_at end,
          profile_avatar_edited_at=case when $8::boolean then now() else profile_avatar_edited_at end,
          updated_at=now() where id=$1`,
          [
            userId,
            handle !== undefined,
            handle ?? null,
            displayName !== undefined,
            displayName ?? null,
            bio !== undefined,
            bio ?? null,
            input.avatarAssetId !== undefined,
            input.avatarAssetId ?? null,
            avatarUrl,
          ],
        );
        await recordOnboardingProfileWrite(db, userId, {
          handle,
          avatarAssetId: input.avatarAssetId,
        });
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23505")
        throw new SocialError("handle_taken", 409);
      throw error;
    }
    return this.getProfile(userId, userId);
  }

  async profileStatistics(userId: string, acceptedPolicy?: SocialPolicy) {
    const policy =
      acceptedPolicy ?? (await resolveSocialPolicy(this.db)).policy;
    const { rows } = await this.db.query(
      `with thesis_groups as (
      select t.market_id,t.outcome,t.instrument_generation,t.token_id,t.expiry,bool_or(t.proof_invalidated_at is null) as valid
      from user_theses t where t.author_id=$1 and ($2::int is null or t.published_at>=now()-($2::int*interval '1 day'))
      group by t.market_id,t.outcome,t.instrument_generation,t.token_id,t.expiry
    ) select g.*,m.venue,m.metadata,m.expiration_time,m.resolved_outcome,m.resolved_outcome_pct::text,m.event_id,m.category,current_token.token_id as current_token_id
      from thesis_groups g left join unified_markets m on m.id=g.market_id
      left join unified_tokens current_token on current_token.token_id=g.token_id and current_token.market_id=g.market_id and current_token.side=g.outcome`,
      [userId, policy.profileStatsWindowDays],
    );
    let wins = 0,
      losses = 0,
      fractional = 0,
      voided = 0,
      pending = 0,
      invalidated = 0;
    const events = new Set<string>();
    const categories = new Map<string, number>();
    for (const row of rows) {
      if (!row.valid) {
        invalidated++;
        continue;
      }
      if (row.event_id) events.add(row.event_id);
      if (row.category)
        categories.set(row.category, (categories.get(row.category) ?? 0) + 1);
      const matching = this.instrumentMatches(
        {
          marketId: row.market_id,
          venue: row.venue,
          tokenId: row.token_id,
          outcome: row.outcome,
          generation: row.instrument_generation,
          expiry: row.expiry ? new Date(row.expiry).toISOString() : null,
        },
        row,
      );
      const result = socialPositionMetrics({
        notional: "1",
        grossShares: "1",
        netShares: "1",
        outcome: row.outcome,
        resolvedOutcome: matching ? row.resolved_outcome : null,
        resolvedOutcomePct: matching ? row.resolved_outcome_pct : null,
        active: false,
        mark: null,
      });
      if (result.state === "win") wins++;
      else if (result.state === "loss") losses++;
      else if (result.state === "fractional") fractional++;
      else if (result.state === "void") voided++;
      else pending++;
    }
    return {
      wins,
      losses,
      fractional,
      void: voided,
      pending,
      totalGroups: rows.length,
      invalidated,
      eventCount: events.size,
      winRate:
        wins + losses >= policy.profileStatsMinResolved
          ? divideSocialDecimal(String(wins), String(wins + losses))
          : null,
      primaryCategory:
        [...categories].sort(
          (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
        )[0]?.[0] ?? null,
      badges: null,
      basis: "published_theses" as const,
    };
  }

  async setFollow(userId: string, targetId: string, follow: boolean) {
    if (userId === targetId) throw new SocialError("self_follow", 400);
    await tx(this.db, async (db) => {
      // Lock both users in UUID order, shared with block, to serialize conflicting edges.
      await db.query(
        `select id from users where id=any($1::uuid[]) order by id for update`,
        [[userId, targetId]],
      );
      await actor(db, userId, !follow);
      if (!follow) {
        await db.query(
          `delete from user_follows where follower_user_id=$1 and followed_user_id=$2`,
          [userId, targetId],
        );
        return;
      }
      const existing = await db.query(
        `select 1 from user_follows where follower_user_id=$1 and followed_user_id=$2`,
        [userId, targetId],
      );
      if (existing.rows.length) return;
      const { policy } = await resolveSocialPolicy(db);
      if (!policy.enabled) throw new SocialError("social_disabled", 503);
      await this.checkWrite(userId, policy, "write");
      const target = await db.query(
        `select u.id from users u where u.id=$2 and ${publicAuthor} and ${noBlock}`,
        [userId, targetId],
      );
      if (!target.rows[0]) throw new SocialError("profile_not_found", 404);
      await db.query(
        `insert into user_follows(follower_user_id,followed_user_id) values($1,$2) on conflict do nothing`,
        [userId, targetId],
      );
    });
    return { ok: true as const };
  }

  async setBlock(userId: string, targetId: string, blocked: boolean) {
    if (userId === targetId) throw new SocialError("self_block", 400);
    await tx(this.db, async (db) => {
      await db.query(
        `select id from users where id=any($1::uuid[]) order by id for update`,
        [[userId, targetId]],
      );
      await actor(db, userId, true);
      if (!blocked) {
        await db.query(
          `delete from user_blocks where blocker_user_id=$1 and blocked_user_id=$2`,
          [userId, targetId],
        );
        return;
      }
      const exists = await db.query(
        `select id from users where id=$1 and is_active`,
        [targetId],
      );
      if (!exists.rows[0]) throw new SocialError("profile_not_found", 404);
      await db.query(
        `insert into user_blocks(blocker_user_id,blocked_user_id) values($1,$2) on conflict do nothing`,
        [userId, targetId],
      );
      await db.query(
        `delete from user_follows where (follower_user_id=$1 and followed_user_id=$2) or (follower_user_id=$2 and followed_user_id=$1)`,
        [userId, targetId],
      );
    });
    return { ok: true as const };
  }

  async setLike(userId: string, target: LikeTarget, liked: boolean) {
    const targetColumn = likeTargetColumns[target.kind];
    await tx(this.db, async (db) => {
      // Shared with block/account lifecycle operations: a new like must observe
      // blocks committed before this actor lock, or finish before the block.
      await actor(db, userId, true);
      if (!liked) {
        await db.query(
          `delete from social_likes where user_id=$1 and ${targetColumn}=$2`,
          [userId, target.id],
        );
        return;
      }
      const existing = await db.query(
        `select 1 from social_likes where user_id=$1 and ${targetColumn}=$2`,
        [userId, target.id],
      );
      // Safe retries and removal do not depend on current content or policy.
      if (existing.rows.length) return;
      await actor(db, userId);
      const { policy } = await resolveSocialPolicy(db);
      if (!policy.enabled || !policy.likesEnabled)
        throw new SocialError("likes_disabled", 503);
      await this.checkWrite(userId, policy, "like");
      if (target.kind === "comment")
        await this.visibleComment(db, userId, target.id);
      else if (target.kind === "thesis")
        await this.commentTarget(db, userId, { kind: "thesis", id: target.id });
      else {
        // Unlike comments, likes belong to this exact public revision, not its
        // canonical discussion root. Public context notes are also likeable.
        const visible = await db.query(
          `select n.id from ai_notes n where n.id=$1 and ${SOCIAL_PUBLIC_AI}`,
          [target.id],
        );
        if (!visible.rows[0]) throw new SocialError("hunch_not_found", 404);
      }
      await db.query(
        `insert into social_likes(user_id,${targetColumn}) values($1,$2) on conflict do nothing`,
        [userId, target.id],
      );
    });
    return { ok: true as const };
  }

  async listProfiles(
    viewerId: string | null,
    input: Page & {
      kind: "followers" | "following" | "blocked" | "suggestions";
      userId?: string;
    },
  ) {
    const policy = await readPagePolicy(this.db);
    const limit = limitFor(input.limit, policy);
    const scope = socialFingerprint([
      "profiles",
      viewerId,
      input.kind,
      input.userId ?? null,
    ]);
    const cursor = decodeSocialCursor(input.cursor, scope);
    if (input.kind === "blocked" && !viewerId)
      throw new SocialError("unauthorized", 401);
    if (input.kind === "followers" || input.kind === "following") {
      const visible = await this.db.query(
        `select u.id from users u where u.id=$2 and ${publicAuthor} and ${noBlock}`,
        [viewerId, input.userId ?? viewerId],
      );
      if (!visible.rows.length) throw new SocialError("profile_not_found", 404);
    }
    let selected: string;
    const values: unknown[] = [
      viewerId,
      input.userId ?? viewerId,
      cursor?.timestamp ?? null,
      cursor?.id ?? null,
      limit + 1,
      "version" in policy ? buildSocialTraderStatisticsRevision(policy) : null,
    ];
    if (input.kind === "suggestions")
      selected = `select u.id,latest.published_at as sort_at from users u
      cross join lateral (select t.published_at from user_theses t where t.author_id=u.id
        and t.author_hidden_at is null and t.moderation_hidden_at is null and t.proof_invalidated_at is null
        order by t.published_at desc,t.id desc limit 1) latest
      where ${publicAuthor} and ${noBlock} and u.id is distinct from $1::uuid and not exists(select 1 from user_follows f where f.follower_user_id=$1::uuid and f.followed_user_id=u.id)`;
    else if (input.kind === "blocked")
      selected = `select u.id,b.created_at as sort_at from user_blocks b join users u on u.id=b.blocked_user_id where b.blocker_user_id=$1::uuid`;
    else
      selected = `select u.id,f.created_at as sort_at from user_follows f join users u on u.id=f.${input.kind === "followers" ? "follower_user_id" : "followed_user_id"}
      where f.${input.kind === "followers" ? "followed_user_id" : "follower_user_id"}=$2::uuid and ${publicAuthor} and ${noBlock}`;
    const { rows } = await this.db.query(
      `with candidates as (${selected}), selected as (
      select * from candidates where ($3::timestamptz is null or (sort_at,id)<($3::timestamptz,$4::uuid)) order by sort_at desc,id desc limit $5
    ) select ${profileColumns},stats.statistics as list_statistics,$2::uuid as subject_id,s.sort_at::text as sort_at from selected s join users u on u.id=s.id left join content_assets a on a.id=u.avatar_asset_id and a.status='ready'
      left join social_trader_statistics stats on stats.user_id=u.id and stats.policy_revision=$6
      order by s.sort_at desc,u.id desc`,
      values,
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(profile),
      nextCursor:
        rows.length > limit && last
          ? encodeSocialCursor({
              scope,
              timestamp: last.sort_at,
              kind: "user",
              id: last.id,
            })
          : null,
    };
  }

  async rankedProfiles(viewerId: string | null, input: Page) {
    const { policy } = await resolveSocialPolicy(this.db);
    const revision = buildSocialTraderStatisticsRevision(policy);
    const scope = socialFingerprint(["trader-ranking", viewerId, revision]);
    const cursor = decodeTraderRankingCursor(input.cursor, scope);
    const { rows: snapshots } = await this.db.query<{ id: string }>(
      `select id from social_trader_ranking_snapshots
      where policy_revision=$1 and ($2::uuid is null or id=$2) and created_at>now()-interval '1 hour'
      order by created_at desc,id desc limit 1`,
      [revision, cursor?.snapshot ?? null],
    );
    const snapshot = snapshots[0];
    if (!snapshot) {
      if (cursor) throw new SocialError("trader_ranking_expired", 409);
      return { items: [], nextCursor: null };
    }
    const limit = limitFor(input.limit, policy);
    const { rows } = await this.db.query(
      `select ${profileColumns},r.statistics as list_statistics,r.rank
      from social_trader_ranking_entries r join users u on u.id=r.user_id
      left join content_assets a on a.id=u.avatar_asset_id and a.status='ready'
      where r.snapshot_id=$2 and r.rank>$3 and ${publicAuthor} and ${noBlock} and u.id is distinct from $1::uuid
      order by r.rank limit $4`,
      [viewerId, snapshot.id, cursor?.after ?? 0, limit + 1],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(profile),
      nextCursor:
        rows.length > limit && last
          ? encodeTraderRankingCursor({
              scope,
              snapshot: snapshot.id,
              after: last.rank,
            })
          : null,
    };
  }

  private async publicationDecision(
    db: DbQuery,
    userId: string,
    purchaseRef: PurchaseRef,
    policy: SocialPolicy,
    lock = false,
  ) {
    const filledOrder = await this.filledOrderPublication(
      db,
      userId,
      purchaseRef,
      lock,
    );
    const verified = filledOrder
      ? null
      : await readVerifiedBuy(db, { userId, purchaseRef, lock });
    const snapshot = filledOrder?.snapshot ?? verified?.facts ?? null;
    let existingThesisId: string | null = null;
    if (snapshot) {
      const existing = await db.query<{ id: string }>(
        `select id from user_theses
         where (canonical_purchase_key=$1 or (order_id=$3 and author_id=$2))
           and ($4::boolean or author_id=$2) limit 1`,
        [
          snapshot.canonicalPurchaseKey,
          userId,
          purchaseRef.kind === "order" ? purchaseRef.id : null,
          lock,
        ],
      );
      existingThesisId = existing.rows[0]?.id ?? null;
    }
    let reason: string | null = null;
    let eventId = filledOrder?.eventId ?? null;
    if (existingThesisId) reason = "already_published";
    else if (!snapshot || (!filledOrder && verified?.state !== "verified"))
      reason = verified?.reason ?? verified?.state ?? "buy_not_verified";
    else if (!policy.enabled || !policy.publicationsEnabled)
      reason = "publications_disabled";
    else if (
      !filledOrder &&
      verified?.facts &&
      !meetsPublicationMinimum(
        verified.facts.grossNotionalUsd,
        policy.minimumNotionalUsd,
      )
    )
      reason = "below_minimum";
    else if (!filledOrder) {
      const selectedMarket = await this.purchaseMarket(db, snapshot, lock);
      if (!selectedMarket || !accepting(selectedMarket))
        reason = "market_closed_or_instrument_changed";
      else eventId = selectedMarket.event_id;
    }
    return {
      snapshot,
      eventId,
      existingThesisId,
      reason,
      // Released clients treat `pending` as disabling the editor even when eligible=true.
      // This is the publication decision, not a write to verified_buy_state.
      state: filledOrder
        ? ("verified" as const)
        : (verified?.state ?? ("missing" as const)),
      grossNotionalUsd:
        filledOrder?.notionalHint ?? verified?.facts?.grossNotionalUsd ?? null,
      qualifyingNotional: verified?.facts?.grossNotionalUsd ?? null,
    };
  }

  private filledOrderPublication(
    db: DbQuery,
    userId: string,
    purchaseRef: PurchaseRef,
    lock = false,
  ) {
    return purchaseRef.kind === "order"
      ? readFilledOrderThesisSnapshot(db, {
          orderId: purchaseRef.id,
          userId,
          lock,
          limitlessPositionContract: this.options.limitlessPositionContract,
        })
      : null;
  }

  async eligibility(userId: string, purchaseRef: PurchaseRef) {
    const resolved = await resolveSocialPolicy(this.db);
    const result = await this.publicationDecision(
      this.db,
      userId,
      purchaseRef,
      resolved.policy,
    );
    return {
      eligible: result.reason === null,
      reason: result.reason,
      state: result.state,
      minimumNotionalUsd: resolved.policy.minimumNotionalUsd,
      grossNotionalUsd: result.grossNotionalUsd,
      existingThesisId: result.existingThesisId,
      policyRevision: resolved.revision,
    };
  }

  async refreshEligibility(userId: string, purchaseRef: PurchaseRef) {
    const { policy } = await resolveSocialPolicy(this.db);
    await this.checkWrite(userId, policy, "write");
    // Older clients refresh on opening the editor even when already eligible.
    if (await this.filledOrderPublication(this.db, userId, purchaseRef))
      return { ok: true as const };
    if (!(await requestVerifiedBuyRefresh(this.db, { userId, purchaseRef })))
      throw new SocialError("purchase_not_found", 404);
    return { ok: true as const };
  }

  async publish(
    userId: string,
    input: { purchaseRef: PurchaseRef; body: string; idempotencyKey: string },
  ) {
    const payloadHash = socialFingerprint({
      purchaseRef: input.purchaseRef,
      body: input.body.normalize("NFC").trim(),
    });
    const thesisId = await tx(this.db, async (db) => {
      await actor(db, userId, true);
      const prior = await db.query(
        `select id,payload_hash from user_theses where author_id=$1 and idempotency_key=$2`,
        [userId, input.idempotencyKey],
      );
      if (prior.rows[0]) {
        if (prior.rows[0].payload_hash !== payloadHash)
          throw new SocialError("idempotency_conflict", 409);
        return prior.rows[0].id as string;
      }
      await actor(db, userId);
      const { policy, revision } = await resolveSocialPolicy(db);
      if (!policy.enabled || !policy.publicationsEnabled)
        throw new SocialError("publications_disabled", 503);
      await this.checkWrite(userId, policy, "write");
      const body = requireAllowedSocialText(
        socialText(input.body, policy.thesisMaxGraphemes),
      );
      const decision = await this.publicationDecision(
        db,
        userId,
        input.purchaseRef,
        policy,
        true,
      );
      const { snapshot: facts, eventId } = decision;
      if (decision.reason || !facts)
        throw new SocialError(
          decision.reason === "already_published"
            ? "purchase_already_published"
            : (decision.reason ?? "buy_not_verified"),
          409,
        );
      const created = await db.query(
        `insert into user_theses(author_id,canonical_purchase_key,market_id,event_id,token_id,outcome,instrument_generation,body,buy_snapshot,policy_revision,qualifying_notional,idempotency_key,payload_hash,order_id,execution_id,expiry)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11::numeric,$12,$13,$14,$15,$16) returning id`,
        [
          userId,
          facts.canonicalPurchaseKey,
          facts.instrument.marketId,
          eventId,
          facts.instrument.tokenId,
          facts.instrument.outcome,
          facts.instrument.generation,
          body,
          JSON.stringify(facts),
          revision,
          decision.qualifyingNotional,
          input.idempotencyKey,
          payloadHash,
          input.purchaseRef.kind === "order" ? input.purchaseRef.id : null,
          input.purchaseRef.kind === "execution" ? input.purchaseRef.id : null,
          facts.instrument.expiry,
        ],
      );
      return created.rows[0].id as string;
    });
    return this.getThesis(userId, thesisId, true);
  }

  async hideThesis(userId: string, id: string) {
    const result = await this.db.query(
      `update user_theses set author_hidden_at=coalesce(author_hidden_at,now()) where id=$1 and author_id=$2 returning id`,
      [id, userId],
    );
    if (!result.rows[0]) throw new SocialError("thesis_not_found", 404);
    return { ok: true as const };
  }

  async getThesis(
    viewerId: string | null,
    id: string,
    includeOwnHidden = false,
  ) {
    const items = await this.loadTheses(viewerId, [id], includeOwnHidden);
    if (!items[0]) throw new SocialError("thesis_not_found", 404);
    return items[0];
  }

  async loadTheses(
    viewerId: string | null,
    ids: string[],
    includeOwnHidden = false,
  ) {
    if (!ids.length) return [];
    let policy: SocialPolicy | null = null;
    try {
      policy = (await resolveSocialPolicy(this.db)).policy;
    } catch (error) {
      if (!(error instanceof SocialPolicyUnavailableError)) throw error;
    }
    const { rows } = await this.db.query(
      `select t.*,t.id as thesis_id,t.published_at::text as published_at,${profileColumns},
      m.title,m.outcomes,coalesce(m.image,e.image) as image,m.status,m.venue,m.resolved_outcome,m.resolved_outcome_pct::text,m.open_time,m.is_initialized,m.close_time,m.expiration_time,m.metadata,
      e.status as event_status,e.end_date as event_end_time,pm.accepting_orders as pm_accepting_orders,
      current_token.token_id as current_token_id,${likeColumns("thesis", "t.id")},
      (select prior.id from user_theses prior
        where prior.id=case when t.buy_snapshot#>>'{provenance,previousThesisId}' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then (t.buy_snapshot#>>'{provenance,previousThesisId}')::uuid end
        and prior.purchase_mode='paper' and prior.author_id=t.author_id
        and prior.market_id=t.market_id
        and (case when t.paper_revision_checked then t.paper_revision_parent_id=prior.id
          else prior.outcome=t.outcome and prior.token_id=t.token_id
            and prior.instrument_generation=t.instrument_generation end)
        and prior.expiry is not distinct from t.expiry
        and (prior.published_at,prior.id)<(t.published_at,t.id)
        and prior.author_hidden_at is null and prior.moderation_hidden_at is null
        and prior.proof_invalidated_at is null) as public_previous_thesis_id,
      case when q.ts<=now() and q.ts>=now()-($4::int*interval '1 second') then coalesce(q.mid,(q.best_bid+q.best_ask)/2)::text end as mark,
      (select count(*)::int from social_comments c join users cu on cu.id=c.author_id where c.thesis_id=t.id and c.author_hidden_at is null and c.moderation_hidden_at is null and cu.is_active and cu.social_suspended_at is null
        and not exists(select 1 from user_blocks b where (b.blocker_user_id=$1::uuid and b.blocked_user_id=cu.id) or (b.blocked_user_id=$1::uuid and b.blocker_user_id=cu.id))) as comment_count,
      (select count(distinct ca.copier_user_id)::int from copy_attributions ca where ca.source_thesis_id=t.id and ca.state='confirmed' and ca.copier_user_id is distinct from t.author_id) as copy_count
      from user_theses t join users u on u.id=t.author_id left join content_assets a on a.id=u.avatar_asset_id and a.status='ready'
      left join unified_markets m on m.id=t.market_id left join unified_events e on e.id=m.event_id
      left join polymarket_markets pm on m.venue='polymarket' and pm.id=m.venue_market_id
      left join unified_tokens current_token on current_token.token_id=t.token_id and current_token.market_id=t.market_id and current_token.side=t.outcome
      left join unified_token_top_latest q on q.token_id=t.token_id
      where t.id=any($2::uuid[]) and ((${publicThesis}) or ($3 and t.author_id=$1::uuid))`,
      [viewerId, ids, includeOwnHidden, policy?.markMaxAgeSeconds ?? null],
    );
    const worldCopy = await this.worldCopyAccess(viewerId, rows);
    return rows.map((row) => {
      const filledOrder =
        row.buy_snapshot?.basis === "filled_order"
          ? filledOrderThesisSnapshotSchema.parse(row.buy_snapshot)
          : null;
      const facts = filledOrder ?? (row.buy_snapshot as SocialBuySnapshot);
      const paper =
        row.purchase_mode === "paper"
          ? paperBuySnapshotSchema.safeParse(row.buy_snapshot)
          : null;
      const matching = this.instrumentMatches(facts.instrument, row);
      const canTrade = matching && accepting(row);
      const visibility = row.proof_invalidated_at
        ? ("invalidated" as const)
        : row.moderation_hidden_at
          ? ("moderation_hidden" as const)
          : row.author_hidden_at
            ? ("author_hidden" as const)
            : ("public" as const);
      return {
        kind: "thesis" as const,
        purchaseMode:
          row.purchase_mode === "paper"
            ? ("paper" as const)
            : ("real" as const),
        entryQuoteAsOf: paper?.success ? paper.data.quoteAsOf : null,
        sources: paper?.success ? paper.data.provenance.sources : [],
        simulation: paper?.success ? paper.data.simulation : null,
        ...(paper?.success && visibility === "public"
          ? {
              previousThesisId: row.public_previous_thesis_id ?? null,
              changeReason:
                row.public_previous_thesis_id &&
                paper.data.provenance.changeReason &&
                isSocialTextAllowed(paper.data.provenance.changeReason)
                  ? paper.data.provenance.changeReason
                  : null,
            }
          : {}),
        id: row.thesis_id,
        author: profile(row),
        body: isSocialTextAllowed(row.body)
          ? row.body
          : "Content removed under the Community guidelines.",
        publishedAt: row.published_at,
        purchasedAt: facts.purchasedAt,
        instrument: {
          ...facts.instrument,
          eventId: row.event_id,
          title: row.title ?? null,
          outcomeLabel: outcomeLabel(row, facts.instrument.outcome),
          image: row.image ?? null,
        },
        grossNotionalUsd: facts.grossNotionalUsd,
        netShares: facts.netShares,
        position: socialPositionMetrics({
          notional: facts.grossNotionalUsd,
          grossShares: facts.grossShares,
          netShares: facts.netShares,
          outcome: facts.instrument.outcome,
          resolvedOutcome:
            matching && !filledOrder ? row.resolved_outcome : null,
          resolvedOutcomePct:
            matching && !filledOrder ? row.resolved_outcome_pct : null,
          active: canTrade && !filledOrder,
          mark: row.mark,
        }),
        commentCount: row.comment_count,
        likeCount: row.like_count,
        isLiked: Boolean(row.is_liked),
        copyCount: row.copy_count,
        canCopy:
          Boolean(policy?.enabled && policy.copyEnabled) &&
          canTrade &&
          (row.venue !== "world" || worldCopy) &&
          visibility === "public" &&
          viewerId !== row.author_id,
        visibility,
      };
    });
  }

  feed(
    viewerId: string | null,
    input: SocialFeedInput & { includeCurated?: false },
  ): Promise<{
    items: Array<
      | Awaited<ReturnType<SocialService["loadTheses"]>>[number]
      | Awaited<ReturnType<SocialService["loadHunches"]>>[number]
    >;
    nextCursor: string | null;
  }>;
  feed(
    viewerId: string | null,
    input: SocialFeedInput,
  ): Promise<{
    items: Array<
      | Awaited<ReturnType<SocialService["loadTheses"]>>[number]
      | Awaited<ReturnType<SocialService["loadHunches"]>>[number]
      | Awaited<ReturnType<typeof loadCuratedFeedItems>>[number]
    >;
    nextCursor: string | null;
  }>;
  async feed(viewerId: string | null, input: SocialFeedInput) {
    if (input.mode === "following" && !viewerId)
      throw new SocialError("unauthorized", 401);
    const policy = await readPagePolicy(this.db);
    const limit = limitFor(input.limit, policy);
    const collapseRevisions =
      input.mode === "all" &&
      !input.authorId &&
      !input.marketId &&
      !input.eventId;
    const includeCurated =
      input.includeCurated === true &&
      input.source === "all" &&
      collapseRevisions;
    const scope = socialFingerprint([
      "feed",
      viewerId,
      input.mode,
      input.source,
      input.authorId ?? null,
      input.marketId ?? null,
      input.eventId ?? null,
      ...(includeCurated ? ["curated"] : []),
    ]);
    const cursorSecret = collapseRevisions
      ? (this.options.feedCursorSecret ?? process.env.JWT_SECRET)
      : undefined;
    const cursor = decodeSocialCursor(input.cursor, scope, cursorSecret);
    const asOf = collapseRevisions
      ? new Date(
          Math.min(
            Date.now(),
            cursor?.asOf ? Date.parse(cursor.asOf) : Infinity,
          ),
        ).toISOString()
      : null;
    const paperVisibility =
      asOf && input.source !== "hunch"
        ? (cursor?.paperVisibility ??
          (
            await this.db.query<{ snapshot: string }>(
              "select pg_current_snapshot()::text as snapshot",
            )
          ).rows[0].snapshot)
        : null;
    const values = [
      viewerId,
      input.marketId ?? null,
      input.eventId ?? null,
      input.authorId ?? null,
      cursor?.timestamp ?? null,
      cursor?.kind ?? null,
      cursor?.id ?? null,
      limit + 1,
      ...(asOf
        ? [asOf, ...(input.source !== "hunch" ? [paperVisibility] : [])]
        : []),
    ];
    // Separate query shapes keep generic plans selective; nullable-OR filters can scan an entire empty market tail.
    const thesisFilters = `${input.marketId ? "and t.market_id=$2::text" : ""} ${input.eventId ? "and t.event_id=$3::text" : ""} ${input.authorId ? "and t.author_id=$4::uuid" : ""}
      ${cursor ? "and (t.published_at,'thesis'::text,t.id)<($5::timestamptz,$6::text,$7::uuid)" : ""}`;
    // Following keeps scope equality alongside its author ANY/order prefix so
    // the author+market/event public indexes constrain both keys. A second ANY
    // scope can become a residual filter on PG16, scanning unrelated history.
    // ANY(single scope) retains the leading market/event ordering key in generic plans.
    // With plain equality PG can discard that key and scan the global time index for a sparse/empty scope.
    const thesisBranch =
      input.mode === "following"
        ? `select candidate.id,candidate.sort_at,'thesis'::text as item_kind
      from (select $1::uuid as author_id union select followed_user_id from user_follows where follower_user_id=$1::uuid) followed
      join users u on u.id=followed.author_id
      cross join lateral (
        select t.id,t.published_at as sort_at from user_theses t where t.author_id=any(array[followed.author_id]) and ${publicThesis}
          ${thesisFilters}
        order by t.author_id,t.published_at desc,t.id desc limit $8
      ) candidate order by candidate.sort_at desc,candidate.id desc limit $8`
        : input.marketId
          ? `select candidate.id,candidate.sort_at,'thesis'::text as item_kind from unified_markets scoped_market
          cross join lateral (select t.id,t.published_at as sort_at from user_theses t join users u on u.id=t.author_id
            where t.market_id=any(array[scoped_market.id]) and ${publicThesis}
              ${input.eventId ? "and t.event_id=$3::text" : ""} ${input.authorId ? "and t.author_id=$4::uuid" : ""}
              ${cursor ? "and (t.published_at,'thesis'::text,t.id)<($5::timestamptz,$6::text,$7::uuid)" : ""}
            order by t.market_id,t.published_at desc,t.id desc limit $8) candidate
          where scoped_market.id=$2::text order by candidate.sort_at desc,candidate.id desc limit $8`
          : input.eventId
            ? `select candidate.id,candidate.sort_at,'thesis'::text as item_kind from unified_events scoped_event
          cross join lateral (select t.id,t.published_at as sort_at from user_theses t join users u on u.id=t.author_id
            where t.event_id=any(array[scoped_event.id]) and ${publicThesis} ${input.authorId ? "and t.author_id=$4::uuid" : ""}
              ${cursor ? "and (t.published_at,'thesis'::text,t.id)<($5::timestamptz,$6::text,$7::uuid)" : ""}
            order by t.event_id,t.published_at desc,t.id desc limit $8) candidate
          where scoped_event.id=$3::text order by candidate.sort_at desc,candidate.id desc limit $8`
            : collapseRevisions
              ? `select t.id,t.published_at as sort_at,'thesis'::text as item_kind from user_theses t
      where t.author_hidden_at is null and t.moderation_hidden_at is null and t.proof_invalidated_at is null
      and coalesce((select true from users u where u.id=t.author_id and ${publicAuthor} and ${noBlock} offset 0),false)
      ${cursor ? "and t.published_at <= $5::timestamptz" : ""}
      ${thesisFilters}
      and t.published_at <= $9::timestamptz
      and (t.purchase_mode <> 'paper' or t.paper_created_xid is null
        or pg_visible_in_snapshot(t.paper_created_xid,$10::pg_snapshot)
        or t.paper_created_xid=pg_current_xact_id_if_assigned())
      and (t.purchase_mode <> 'paper' or ${publicPaperAtFeedCutoffSql("t")})
      and (t.purchase_mode <> 'paper'
        or not coalesce((select u.is_agent from users u where u.id=t.author_id offset 0),false)
        or not exists (
        with recursive descendants as (
          select t.id,t.published_at,t.outcome,t.token_id,t.instrument_generation,false as visible_revision
          union all
          select child.id,child.published_at,child.outcome,child.token_id,child.instrument_generation,
            ${publicPaperAtFeedCutoffSql("child")}
          from descendants parent
          join user_theses child on md5(child.buy_snapshot#>>'{provenance,previousThesisId}')=md5(parent.id::text)
            and child.buy_snapshot#>>'{provenance,previousThesisId}'=parent.id::text
          where not parent.visible_revision and child.purchase_mode='paper'
            and child.author_id=t.author_id and child.market_id=t.market_id
            and child.expiry is not distinct from t.expiry
            and (case when child.paper_revision_checked then child.paper_revision_parent_id=parent.id
              else parent.outcome=child.outcome and parent.token_id=child.token_id
                and parent.instrument_generation=child.instrument_generation end)
            and (child.paper_created_xid is null or pg_visible_in_snapshot(child.paper_created_xid,$10::pg_snapshot)
              or child.paper_created_xid=pg_current_xact_id_if_assigned())
            and child.published_at <= $9::timestamptz
            and (child.published_at,child.id)>(parent.published_at,parent.id)
        )
        select 1 from descendants where visible_revision
      )) order by t.published_at desc,t.id desc limit $8`
              : `select t.id,t.published_at as sort_at,'thesis'::text as item_kind
                 from user_theses t join users u on u.id=t.author_id
                 where ${publicThesis} ${thesisFilters} order by t.published_at desc,t.id desc limit $8`;
    const hunchBranch = input.eventId
      ? `select candidate.id,candidate.sort_at,'hunch'::text as item_kind from unified_markets m
      cross join lateral (select n.id,n.created_at as sort_at from ai_notes n where n.source_id=m.id and ${SOCIAL_PUBLIC_AI}
        ${cursor ? "and (n.created_at,'hunch'::text,n.id)<($5::timestamptz,$6::text,$7::uuid)" : ""}
        order by n.created_at desc,n.id desc limit $8) candidate
      where m.event_id=$3::text ${input.marketId ? "and m.id=$2::text" : ""} order by candidate.sort_at desc,candidate.id desc limit $8`
      : `select n.id,n.created_at as sort_at,'hunch'::text as item_kind from ai_notes n join unified_markets m on m.id=n.source_id
      where ${SOCIAL_PUBLIC_AI} ${input.marketId ? "and n.source_id=$2::text" : ""} ${input.eventId ? "and m.event_id=$3::text" : ""}
      ${asOf ? "and n.created_at <= $9::timestamptz" : ""}
      ${cursor ? "and (n.created_at,'hunch'::text,n.id)<($5::timestamptz,$6::text,$7::uuid)" : ""} order by n.created_at desc,n.id desc limit $8`;
    const branches: string[] = [];
    if (input.source !== "hunch") branches.push(`(${thesisBranch})`);
    if (
      input.source !== "thesis" &&
      input.mode !== "following" &&
      !input.authorId
    )
      branches.push(`(${hunchBranch})`);
    if (includeCurated)
      branches.push(`(select curated.id,curated.published_at as sort_at,'curated'::text as item_kind
        from curated_feed_posts curated where curated.status='published' and curated.published_at<=$9::timestamptz
        and (pg_visible_in_snapshot(curated.published_xid,$10::pg_snapshot)
          or curated.published_xid=pg_current_xact_id_if_assigned())
        ${cursor ? "and curated.published_at<=$5::timestamptz and (curated.published_at,'curated'::text,curated.id)<($5::timestamptz,$6::text,$7::uuid)" : ""}
        order by curated.published_at desc,curated.id desc limit $8)`);
    if (!branches.length) return { items: [], nextCursor: null };
    const { rows } = await this.db.query(
      `with chosen as (${branches.join(" union all ")}) select id,item_kind,$1::uuid as viewer_id,$2::text as market_filter,$3::text as event_filter,$4::uuid as author_filter,$5::timestamptz as cursor_at,$6::text as cursor_kind,$7::uuid as cursor_id,sort_at::text as sort_at from chosen order by chosen.sort_at desc,item_kind desc,id desc limit $8`,
      values,
    );
    const selected = rows.slice(0, limit);
    const theses = await this.loadTheses(
      viewerId,
      selected.filter((row) => row.item_kind === "thesis").map((row) => row.id),
    );
    const hunches = await this.loadHunches(
      viewerId,
      selected.filter((row) => row.item_kind === "hunch").map((row) => row.id),
    );
    const curated = await loadCuratedFeedItems(
      this.db,
      selected
        .filter((row) => row.item_kind === "curated")
        .map((row) => row.id),
    );
    const byId = new Map(
      [...theses, ...hunches, ...curated].map((item) => [
        `${item.kind}:${item.id}`,
        item,
      ]),
    );
    const last = selected.at(-1);
    return {
      items: selected.flatMap((row) => {
        const item = byId.get(`${row.item_kind}:${row.id}`);
        return item ? [item] : [];
      }),
      nextCursor:
        rows.length > limit && last
          ? encodeSocialCursor(
              {
                scope,
                timestamp: last.sort_at,
                kind: last.item_kind,
                id: last.id,
                ...(asOf ? { asOf } : {}),
                ...(paperVisibility ? { paperVisibility } : {}),
              },
              cursorSecret,
            )
          : null,
    };
  }

  private async loadHunches(viewerId: string | null, ids: string[]) {
    if (!ids.length) return [];
    let copyEnabled = false;
    try {
      const { policy } = await resolveSocialPolicy(this.db);
      copyEnabled = policy.enabled && policy.copyEnabled;
    } catch (error) {
      if (!(error instanceof SocialPolicyUnavailableError)) throw error;
    }
    const { rows } = await this.db.query(
      `select n.id,n.note_type,n.title,n.description,n.created_at::text as published_at,n.source_id,m.event_id,n.lineage->>'side' as side,n.metrics #>> '{hunchStrengthV1,grade}' as strength,
      n.metrics->'socialInstrumentV1' as instrument_snapshot,m.venue,m.status,m.metadata,m.open_time,m.is_initialized,m.expiration_time,m.close_time,m.resolved_outcome,
      e.status as event_status,e.end_date as event_end_time,pm.accepting_orders as pm_accepting_orders,current_token.token_id as current_token_id,${likeColumns("hunch", "n.id")},
      (select count(distinct ca.copier_user_id)::int from copy_attributions ca where ca.source_ai_note_id=n.id and ca.state='confirmed') as copy_count,
      (select count(*)::int from social_comments c join users u on u.id=c.author_id where c.ai_note_id=coalesce(valid_root.id,n.id)
        and c.author_hidden_at is null and c.moderation_hidden_at is null and ${publicAuthor} and ${noBlock}) as comment_count
      from ai_notes n join unified_markets m on m.id=n.source_id
      left join unified_events e on e.id=m.event_id
      left join polymarket_markets pm on m.venue='polymarket' and pm.id=m.venue_market_id
      left join unified_tokens current_token on current_token.token_id=n.metrics #>> '{socialInstrumentV1,tokenId}' and current_token.market_id=m.id and current_token.side=upper(n.lineage->>'side')
      ${SOCIAL_VALID_ROOT_JOIN}
      where n.id=any($2::uuid[]) and ${SOCIAL_PUBLIC_AI}`,
      [viewerId, ids],
    );
    const tagResult = await loadIntelTags(
      this.db,
      rows.map((row) => row.id),
      {
        limitlessPositionContract: this.options.limitlessPositionContract,
        onError: (stage) =>
          console.warn("[intel-tags] enrichment unavailable", { stage }),
      },
    );
    const worldCopy = await this.worldCopyAccess(viewerId, rows);
    return rows.map((row) => {
      const instrument = verifiedBuyFactsSchema.shape.instrument.safeParse(
        row.instrument_snapshot,
      );
      return {
        kind: "hunch" as const,
        ...(tagResult.byId.get(row.id) ?? emptyIntelTags()),
        id: row.id,
        noteType: row.note_type as "signal" | "context",
        title: row.title,
        summary: row.description,
        publishedAt: row.published_at,
        marketId: row.source_id,
        eventId: row.event_id,
        side: row.side === "YES" || row.side === "NO" ? row.side : null,
        strength:
          row.note_type === "context"
            ? ("neutral" as const)
            : row.strength === "strong"
              ? ("strong" as const)
              : ("good" as const),
        commentCount: row.comment_count,
        likeCount: row.like_count,
        isLiked: Boolean(row.is_liked),
        copyCount: row.copy_count,
        canCopy:
          copyEnabled &&
          (row.venue !== "world" || worldCopy) &&
          row.note_type === "signal" &&
          instrument.success &&
          this.instrumentMatches(instrument.data, row) &&
          accepting(row),
      };
    });
  }

  private async commentTarget(
    db: DbQuery,
    viewerId: string | null,
    target: Target,
  ) {
    if (target.kind === "thesis") {
      const { rows } = await db.query(
        `select t.id,t.author_id from user_theses t join users u on u.id=t.author_id where t.id=$2 and ${publicThesis}`,
        [viewerId, target.id],
      );
      if (!rows[0]) throw new SocialError("thesis_not_found", 404);
      return { thesisId: target.id, aiNoteId: null, observedAiNoteId: null };
    }
    const { rows } = await db.query(
      `select n.id,coalesce(valid_root.id,n.id) as root_id from ai_notes n
      ${SOCIAL_VALID_ROOT_JOIN}
      where n.id=$1 and ${SOCIAL_PUBLIC_AI}`,
      [target.id],
    );
    if (!rows[0]) throw new SocialError("hunch_not_found", 404);
    return {
      thesisId: null,
      aiNoteId: rows[0].root_id as string,
      observedAiNoteId: target.id,
    };
  }

  async createComment(
    userId: string,
    input: { target: Target; body: string; idempotencyKey: string },
  ) {
    const hash = socialFingerprint([
      input.target,
      input.body.normalize("NFC").trim(),
    ]);
    return tx(this.db, async (db) => {
      await actor(db, userId, true);
      const existing = await db.query(
        `select id,payload_hash from social_comments where author_id=$1 and idempotency_key=$2`,
        [userId, input.idempotencyKey],
      );
      if (existing.rows[0]) {
        if (existing.rows[0].payload_hash !== hash)
          throw new SocialError("idempotency_conflict", 409);
        return { id: existing.rows[0].id as string };
      }
      await actor(db, userId);
      const { policy } = await resolveSocialPolicy(db);
      if (!policy.enabled || !policy.commentsEnabled)
        throw new SocialError("comments_disabled", 503);
      await this.checkWrite(userId, policy, "comment");
      const body = requireAllowedSocialText(
        socialText(input.body, policy.commentMaxGraphemes),
      );
      const target = await this.commentTarget(db, userId, input.target);
      const { rows } = await db.query(
        `insert into social_comments(author_id,thesis_id,ai_note_id,observed_ai_note_id,body,idempotency_key,payload_hash) values($1,$2,$3,$4,$5,$6,$7) returning id`,
        [
          userId,
          target.thesisId,
          target.aiNoteId,
          target.observedAiNoteId,
          body,
          input.idempotencyKey,
          hash,
        ],
      );
      return { id: rows[0].id as string };
    });
  }

  async listComments(
    viewerId: string | null,
    input: Page & { targetKind: "thesis" | "hunch"; targetId: string },
  ) {
    const target = await this.commentTarget(this.db, viewerId, {
      kind: input.targetKind,
      id: input.targetId,
    });
    const policy = await readPagePolicy(this.db);
    const limit = limitFor(input.limit, policy);
    const scope = socialFingerprint([
      "comments",
      viewerId,
      target.thesisId,
      target.aiNoteId,
    ]);
    const cursor = decodeSocialCursor(input.cursor, scope);
    const { rows } = await this.db.query(
      `select c.id as comment_id,c.body,c.created_at::text as comment_created_at,c.observed_ai_note_id,(${SOCIAL_PUBLIC_AI}) as revision_available,${profileColumns},${likeColumns("comment", "c.id")}
      from social_comments c join users u on u.id=c.author_id left join content_assets a on a.id=u.avatar_asset_id and a.status='ready'
      left join ai_notes n on n.id=c.observed_ai_note_id
      where (${target.thesisId ? "c.thesis_id=$2::uuid" : "c.ai_note_id=$2::uuid"}) and c.author_hidden_at is null and c.moderation_hidden_at is null and ${publicAuthor} and ${noBlock}
      and ($3::timestamptz is null or (c.created_at,c.id)<($3::timestamptz,$4::uuid)) order by c.created_at desc,c.id desc limit $5`,
      [
        viewerId,
        target.thesisId ?? target.aiNoteId,
        cursor?.timestamp ?? null,
        cursor?.id ?? null,
        limit + 1,
      ],
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((row) => ({
        id: row.comment_id,
        author: profile(row),
        body: isSocialTextAllowed(row.body)
          ? row.body
          : "Content removed under the Community guidelines.",
        createdAt: row.comment_created_at,
        observedRevisionId: row.observed_ai_note_id,
        revisionAvailable:
          !row.observed_ai_note_id || Boolean(row.revision_available),
        likeCount: row.like_count,
        isLiked: Boolean(row.is_liked),
      })),
      nextCursor:
        rows.length > limit && last
          ? encodeSocialCursor({
              scope,
              timestamp: last.comment_created_at,
              kind: "comment",
              id: last.comment_id,
            })
          : null,
    };
  }

  async hideComment(userId: string, id: string) {
    const { rows } = await this.db.query(
      `update social_comments set author_hidden_at=coalesce(author_hidden_at,now()) where id=$1 and author_id=$2 returning id`,
      [id, userId],
    );
    if (!rows[0]) throw new SocialError("comment_not_found", 404);
    return { ok: true as const };
  }

  private async visibleComment(
    db: DbQuery,
    viewerId: string,
    commentId: string,
  ) {
    const { rows } = await db.query(
      `select c.thesis_id,c.ai_note_id from social_comments c join users u on u.id=c.author_id where c.id=$2 and c.author_hidden_at is null and c.moderation_hidden_at is null and ${publicAuthor} and ${noBlock}`,
      [viewerId, commentId],
    );
    if (!rows[0]) throw new SocialError("comment_not_found", 404);
    if (rows[0].thesis_id) {
      await this.commentTarget(db, viewerId, {
        kind: "thesis",
        id: rows[0].thesis_id,
      });
      return;
    }
    // A visible discussion can outlive the particular revision observed by
    // this comment. Share this indexed canonical-thread check across likes
    // and reports, without exposing a retracted or unrelated legacy payload.
    const thread = await db.query(
      `with thread_revisions as materialized (
        select * from ai_notes where note_type='signal' and producer_type='holder_research'
          and lineage ? 'thesis_key'
          and lineage->>'thesis_key'=(select lineage->>'thesis_key' from ai_notes where id=$1)
      )
      select n.id from ai_notes n where n.id=$1 and ${SOCIAL_PUBLIC_AI}
      union all
      select n.id from thread_revisions n ${SOCIAL_VALID_ROOT_JOIN}
      where valid_root.id=$1 and ${SOCIAL_PUBLIC_AI}
      limit 1`,
      [rows[0].ai_note_id],
    );
    if (!thread.rows[0]) throw new SocialError("hunch_not_found", 404);
  }

  async report(
    userId: string,
    input: {
      targetKind: "profile" | "thesis" | "comment";
      targetId: string;
      reason: string;
    },
  ) {
    return tx(this.db, async (db) => {
      await actor(db, userId, true);
      const { policy } = await resolveSocialPolicy(db);
      await this.checkWrite(userId, policy, "report");
      const reason = socialText(input.reason, policy.reportMaxGraphemes);
      if (input.targetKind === "profile") {
        // Keep this lightweight visibility check on the transaction connection.
        // Public profile hydration/statistics acquire the pool independently.
        const target = await db.query(
          `select u.id from users u where u.id=$2 and ${publicAuthor} and ${noBlock}`,
          [userId, input.targetId],
        );
        if (!target.rows[0]) throw new SocialError("profile_not_found", 404);
      } else if (input.targetKind === "thesis")
        await this.commentTarget(db, userId, {
          kind: "thesis",
          id: input.targetId,
        });
      else await this.visibleComment(db, userId, input.targetId);
      const targetColumn = {
        profile: "target_profile_id",
        thesis: "thesis_id",
        comment: "comment_id",
      }[input.targetKind];
      const { rows } = await db.query(
        `insert into social_reports(reporter_id,${targetColumn},reason,target_kind,target_id) values($1,$2,$3,$4,$2)
        on conflict(reporter_id,target_kind,target_id) do update set reason=social_reports.reason returning id`,
        [
          userId,
          input.targetId,
          reason,
          input.targetKind === "profile" ? "user" : input.targetKind,
        ],
      );
      return { id: rows[0].id as string };
    });
  }
}
