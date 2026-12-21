import { catalogValue } from "../world/metrics.js";
import { parseMarketOutcomes } from "./wallet-intel-helpers.js";
import { tx, type Pool } from "@hunch/infra";
import type { DbQuery } from "../db.js";
import {
  listedVenueSql,
  readDflowNativeAcceptingOrders,
} from "../lib/market-availability.js";
import { EDITORIAL_CONTENT_ASSET_SQL } from "./content-assets.js";
import type {
  CuratedMarket,
  CuratedPostInput,
  CuratedProfileInput,
} from "../schemas/curated-feed.js";
import { publicHunchAcceptingOrders } from "./hunch-market-availability.js";
import { requireAllowedSocialText } from "./social-content-filter.js";
import {
  decodeSocialCursor,
  encodeSocialCursor,
  SocialError,
  socialFingerprint,
  socialText,
} from "./social-primitives.js";

export const CURATED_AVATAR_MAX_BYTES = 5_000_000;

type MarketDescriptor = Pick<
  CuratedMarket,
  "marketId" | "eventId" | "title" | "image"
>;
type ProfileRow = {
  id: string;
  display_name: string;
  x_handle: string;
  avatar_asset_id: string | null;
  avatar_url: string | null;
  revision: number;
};
type State = "draft" | "published" | "removed";
type PostRow = {
  source_locked: boolean;
  source_kind?: string | null;
  id: string;
  profile_id: string;
  revision: number;
  status: State;
  body: string;
  source_url: string | null;
  market_id: string;
  outcome_side: CuratedMarket["side"];
  market_snapshot: MarketDescriptor | null;
  author_display_name: string | null;
  author_x_handle: string | null;
  author_avatar_asset_id: string | null;
  published_at: string | null;
  updated_at: string;
  display_name: string;
  x_handle: string;
  avatar_url: string | null;
  profile_revision: number;
  live_market: LiveMarket | null;
};

type LiveMarket = MarketDescriptor & {
  venue: string;
  closeTime: string | null;
  expirationTime: string | null;
  eventEndTime: string | null;
  eventTitle: string | null;
  question: string | null;
  volume: number | null;
  slug: string | null;
  outcomes: unknown;
  rules: string | null;
} & Parameters<typeof publicHunchAcceptingOrders>[0] & {
    dflowAcceptingOrders: unknown;
    resolvedOutcomePct: number | null;
  };

const projection = (admin: boolean) => `jsonb_build_object(
 'marketId',market_row.id,'eventId',market_row.event_id,
 'title',market_row.title,'image',coalesce(market_row.image,market_row.icon${admin ? ",event_row.image,event_row.icon" : ""}),
 ${admin ? "'question',case when market_row.venue='polymarket' then market_row.metadata->>'question' end,'eventTitle',event_row.title,'volume',market_row.volume_total::float8,'slug',market_row.slug,'outcomes',market_row.outcomes,'rules',left(market_row.description,550)," : ""}
  'venue',market_row.venue,'status',market_row.status,
  'closeTime',market_row.close_time,'expirationTime',market_row.expiration_time,
  'eventStatus',event_row.status,'eventEndTime',event_row.end_date,
  'resolvedOutcome',market_row.resolved_outcome,'resolvedOutcomePct',market_row.resolved_outcome_pct,
  'world',case when market_row.venue='world' then jsonb_build_object(
    'initialized',market_row.is_initialized,'openTime',market_row.open_time,
    'metadata',jsonb_build_object('status',market_row.metadata->'status','closedAt',market_row.metadata->'closedAt')) end,
  'pmAcceptingOrders',polymarket_row.accepting_orders,
  'dflowAcceptingOrders',case when market_row.venue='kalshi' then market_row.metadata->'dflowNativeAcceptingOrders' end)`;

const marketProjection = projection(true);
const marketJoins = `left join unified_events event_row on event_row.id=market_row.event_id
  left join polymarket_markets polymarket_row on market_row.venue='polymarket' and polymarket_row.id=market_row.venue_market_id`;

function describeMarket(row: LiveMarket): Omit<CuratedMarket, "side"> {
  const { marketId, eventId, title, image } = row;
  const open =
    row.resolvedOutcomePct == null &&
    publicHunchAcceptingOrders({
      ...row,
      dflowNativeAcceptingOrders: readDflowNativeAcceptingOrders({
        dflowNativeAcceptingOrders: row.dflowAcceptingOrders,
      }),
    });
  return {
    marketId,
    eventId,
    title,
    image,
    availability: open ? "open" : "closed",
  };
}

function adminMarket(row: LiveMarket) {
  const outcomes = parseMarketOutcomes(row.outcomes) ?? [];
  return {
    ...describeMarket(row),
    side: null,
    slug: row.slug,
    venue: row.venue,
    eventTitle: row.eventTitle,
    question: row.question,
    volume: row.volume == null ? null : catalogValue(row.venue, row.volume),
    deadline: row.closeTime ?? row.expirationTime ?? row.eventEndTime ?? null,
    rules: row.rules,
    outcomes,
  };
}
import { loadClusterMarketNativeQuotes } from "./cluster-execution-quotes.js";
export async function addQuotes<T extends CuratedMarket>(
  db: DbQuery,
  markets: T[],
) {
  const quotes = await loadClusterMarketNativeQuotes(
    db,
    markets.filter((m) => m.availability === "open").map((m) => m.marketId),
  );
  return markets.map((m) => {
    const q = quotes.get(m.marketId);
    return q?.orderable ? { ...m, quotes: { YES: q.yes, NO: q.no } } : m;
  });
}
export async function editorMarkets(db: DbQuery, ids: string[]) {
  if (!ids.length) return [];
  const { rows } = await db.query<{ market: LiveMarket }>(
    `select ${marketProjection} as market from unified_markets market_row ${marketJoins} where market_row.id=any($1::text[]) and ${listedVenueSql("market_row")} order by array_position($1::text[],market_row.id)`,
    [ids],
  );
  return addQuotes(
    db,
    rows.map((r) => adminMarket(r.market)),
  );
}
export async function readCuratedMarket(db: DbQuery, id: string) {
  const { rows } = await db.query<{ market: LiveMarket }>(
    `select ${marketProjection} as market from unified_markets market_row ${marketJoins} where market_row.id=$1 and ${listedVenueSql("market_row")}`,
    [id],
  );
  if (!rows[0]) throw new SocialError("curated_market_not_found", 404);
  return adminMarket(rows[0].market);
}

export async function listCuratedPolymarketEventMarkets(
  db: DbQuery,
  input: { eventSlug: string; marketSlug?: string; q?: string },
) {
  const { rows: events } = await db.query<{ id: string; title: string }>(
    `select id,title from unified_events where slug=$1 and venue='polymarket' limit 2`,
    [input.eventSlug],
  );
  const [event] = events;
  if (!event) throw new SocialError("curated_event_not_found", 404);
  if (events.length > 1) throw new SocialError("curated_event_ambiguous", 409);

  const limit = 30;
  const { rows } = await db.query<{ market: LiveMarket }>(
    `select ${marketProjection} as market from (
      select candidate.* from unified_markets candidate
      where candidate.event_id=$1 and candidate.venue='polymarket'
        and ($2::text is null or candidate.slug=$2)
        and ($3::text is null or strpos(lower(candidate.title),lower($3))>0
          or strpos(lower(candidate.slug),lower($3))>0)
      order by candidate.id limit $4
    ) market_row ${marketJoins} order by market_row.id`,
    [event.id, input.marketSlug ?? null, input.q ?? null, limit + 1],
  );
  return {
    eventTitle: event.title,
    items: await addQuotes(
      db,
      rows.slice(0, limit).map(({ market }) => adminMarket(market)),
    ),
    hasMore: rows.length > limit,
  };
}

function mapProfile(row: ProfileRow) {
  return {
    id: row.id,
    displayName: row.display_name,
    xHandle: row.x_handle,
    avatarAssetId: row.avatar_asset_id,
    avatarUrl: row.avatar_url,
    revision: row.revision,
  };
}

async function loadProfiles(db: DbQuery, ids: string[]) {
  if (!ids.length) return [];
  const { rows } = await db.query<ProfileRow>(
    `select profile.*,coalesce(asset.public_url,(select avatar_url from fortuna_sources where handle=lower(profile.x_handle))) as avatar_url
      from curated_feed_profiles profile left join content_assets asset
        on asset.id=profile.avatar_asset_id and asset.status='ready'
      where profile.id=any($1::uuid[])`,
    [ids],
  );
  return rows.map(mapProfile);
}

function mapPost(row: PostRow, admin: boolean) {
  const market = row.live_market
    ? admin
      ? adminMarket(row.live_market)
      : describeMarket(row.live_market)
    : {
        marketId: row.market_id,
        eventId: row.market_snapshot?.eventId ?? null,
        title: row.market_snapshot?.title ?? "Market unavailable",
        image: row.market_snapshot?.image ?? null,
        availability: "unavailable" as const,
      };
  return {
    id: row.id,
    profileId: row.profile_id,
    sourceLocked: row.source_locked,
    sourceKind: row.source_kind ?? null,
    profileRevision: row.profile_revision,
    revision: row.revision,
    status: row.status,
    body: row.body,
    sourceUrl: row.source_url,
    publishedAt: row.published_at,
    updatedAt: row.updated_at,
    author: {
      id: row.profile_id,
      displayName: row.author_display_name ?? row.display_name,
      xHandle: row.author_x_handle ?? row.x_handle,
      avatarUrl: row.avatar_url,
    },
    market: { ...market, side: row.outcome_side },
  };
}

async function loadPosts(db: DbQuery, ids: string[], publicOnly: boolean) {
  if (!ids.length) return [];
  const { rows } = await db.query<PostRow>(
    `select post.*,${publicOnly ? "false" : "exists(select 1 from fortuna_inbox lead where lead.draft_id=post.id)"} as source_locked,${publicOnly ? "null" : "(select case when lead.from_feed then 'Fortuna Feed' else 'Fortuna Search' end from fortuna_inbox lead where lead.draft_id=post.id)"} as source_kind,post.published_at::text as published_at,post.updated_at::text as updated_at,
       profile.display_name,profile.x_handle,profile.revision as profile_revision,coalesce(asset.public_url,case when post.published_at is not null then post.source_avatar_url else (select avatar_url from fortuna_sources where handle=lower(profile.x_handle)) end) as avatar_url,
       case when market_row.id is not null then ${projection(!publicOnly)} end as live_market
     from curated_feed_posts post join curated_feed_profiles profile on profile.id=post.profile_id
     left join content_assets asset on asset.status='ready' and asset.id=
       case when post.published_at is not null then post.author_avatar_asset_id else profile.avatar_asset_id end
     left join unified_markets market_row on market_row.id=post.market_id
     ${marketJoins}
     where post.id=any($1::uuid[]) ${publicOnly ? "and post.status='published'" : ""}`,
    [ids],
  );
  const posts = rows.map((row) => mapPost(row, !publicOnly));
  if (!publicOnly) {
    const markets = await addQuotes(
      db,
      posts.map((p) => p.market),
    );
    return posts.map((post, i) => ({ ...post, market: markets[i] }));
  }
  return posts;
}

export async function loadCuratedFeedItems(db: DbQuery, ids: string[]) {
  const posts = await loadPosts(db, ids, true);
  return posts.flatMap(
    ({ id, author, body, sourceUrl, market, publishedAt, updatedAt }) =>
      publishedAt
        ? [
            {
              kind: "curated" as const,
              publisher: "hunch" as const,
              id,
              author,
              body,
              sourceUrl,
              market,
              publishedAt,
              updatedAt,
            },
          ]
        : [],
  );
}

export async function getCuratedProfile(db: DbQuery, id: string) {
  const [profile] = await loadProfiles(db, [id]);
  if (!profile) throw new SocialError("curated_profile_not_found", 404);
  return profile;
}

export async function getCuratedPost(db: DbQuery, id: string) {
  const [post] = await loadPosts(db, [id], false);
  if (!post) throw new SocialError("curated_post_not_found", 404);
  return post;
}

export async function listCurated<T extends "profiles" | "posts">(
  db: DbQuery,
  target: T,
  input: { cursor?: string; limit: number; status?: string; q?: string },
) {
  const scope = socialFingerprint([
    "curated-admin",
    target,
    ...(input.status || input.q ? [input.status ?? "", input.q ?? ""] : []),
  ]);
  const cursor = decodeSocialCursor(input.cursor, scope);
  const { rows } = await db.query<{ id: string; created_at: string }>(
    `select item.id,item.created_at::text as created_at
      from ${target === "profiles" ? "curated_feed_profiles" : "curated_feed_posts"} item ${target === "posts" ? "join curated_feed_profiles writer_row on writer_row.id=item.profile_id" : ""}
      where ($2::timestamptz is null or (item.created_at,item.id)<($2::timestamptz,$3::uuid))
      ${target === "posts" ? `and ($4::text is null or item.status=$4) and ($5::text is null or strpos(lower(concat_ws(' ',item.body,coalesce(item.author_x_handle,writer_row.x_handle),coalesce(item.author_display_name,writer_row.display_name),item.market_snapshot->>'title',item.source_url)),lower($5))>0)` : ""}
      order by item.created_at desc,item.id desc limit $1`,
    [
      input.limit + 1,
      cursor?.timestamp ?? null,
      cursor?.id ?? null,
      ...(target === "posts" ? [input.status ?? null, input.q || null] : []),
    ],
  );
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  const ids = page.map((row) => row.id);
  const items = await (target === "profiles"
    ? loadProfiles(db, ids)
    : loadPosts(db, ids, false));
  const byId = new Map(items.map((item) => [item.id, item]));
  return {
    items: ids.flatMap((id) => byId.get(id) ?? []),
    nextCursor:
      last && rows.length > input.limit
        ? encodeSocialCursor({
            scope,
            timestamp: last.created_at,
            kind: "curated",
            id: last.id,
          })
        : null,
  };
}

async function audit(
  db: DbQuery,
  actorId: string,
  action: string,
  entityId: string,
  revision: number,
  automated = false,
) {
  if (automated) {
    await db.query(
      `insert into content_audit_events(action,actor_kind,actor_label,metadata)
      values($1,'system','Fortuna',jsonb_build_object('id',$2::uuid,'revision',$3::int,'configuredBy',$4::uuid))`,
      [action, entityId, revision, actorId],
    );
    return;
  }
  await db.query(
    `insert into content_audit_events(action,actor_kind,actor_admin_id,actor_label,metadata)
     values($1,'admin',$2,'admin:'||$2::uuid::text,jsonb_build_object('id',$3::uuid,'revision',$4::int))`,
    [action, actorId, entityId, revision],
  );
}

export async function saveCuratedProfile(
  pool: Pool,
  actor: string,
  id: string,
  input: CuratedProfileInput,
  expected?: number,
) {
  const name = requireAllowedSocialText(socialText(input.displayName, 100));
  return tx(pool, async (db) => {
    if (expected !== undefined) {
      // Publication also locks profile before its avatar FK check.
      const { rowCount } = await db.query(
        "select id from curated_feed_profiles where id=$1 and revision=$2 for update",
        [id, expected],
      );
      if (!rowCount) throw new SocialError("curated_revision_conflict", 409);
    }
    if (input.avatarAssetId) {
      const { rowCount } = await db.query(
        `select id from content_assets where id=$1 and kind='image' and status='ready'
         and ${EDITORIAL_CONTENT_ASSET_SQL} and public_url is not null and byte_size>0 and byte_size<=$2 for update`,
        [input.avatarAssetId, CURATED_AVATAR_MAX_BYTES],
      );
      if (!rowCount) throw new SocialError("curated_avatar_unavailable", 409);
    }
    const {
      rows: [changed],
    } = await db.query<{ revision: number }>(
      expected === undefined
        ? `insert into curated_feed_profiles(id,display_name,x_handle,avatar_asset_id)
           values($1,$2,$3,$4) returning revision`
        : `update curated_feed_profiles set display_name=$2,x_handle=$3,avatar_asset_id=$4,
           revision=revision+1,updated_at=clock_timestamp() where id=$1 and revision=$5 returning revision`,
      [
        id,
        name,
        input.xHandle,
        input.avatarAssetId,
        ...(expected === undefined ? [] : [expected]),
      ],
    );
    if (!changed) throw new SocialError("curated_revision_conflict", 409);
    await audit(
      db,
      actor,
      expected === undefined
        ? "curated_profile_created"
        : "curated_profile_edited",
      id,
      changed.revision,
    );
    return (await loadProfiles(db, [id]))[0];
  });
}

async function lockProfile(db: DbQuery, id: string) {
  const { rows } = await db.query<ProfileRow>(
    "select id, display_name, x_handle, avatar_asset_id, revision from curated_feed_profiles where id=$1 for share",
    [id],
  );
  if (!rows[0]) throw new SocialError("curated_profile_not_found", 404);
  return rows[0];
}

function checkAttribution(sourceUrl: string | null, xHandle: string) {
  if (
    sourceUrl &&
    new URL(sourceUrl).pathname.split("/")[1].toLowerCase() !==
      xHandle.toLowerCase()
  )
    throw new SocialError("curated_source_handle_mismatch", 409);
}

function cleanBody(value: string) {
  return requireAllowedSocialText(socialText(value, 4000));
}

function snapshot({
  marketId,
  eventId,
  title,
  image,
}: CuratedMarket): MarketDescriptor {
  return { marketId, eventId, title, image };
}

export async function createCuratedPost(
  pool: Pool,
  actor: string,
  id: string,
  input: CuratedPostInput & { lead?: { id: string; hash: string } },
) {
  return tx(pool, (db) => createCuratedInTransaction(db, actor, id, input));
}
export async function createCuratedInTransaction(
  db: DbQuery,
  actor: string,
  id: string,
  input: CuratedPostInput & { lead?: { id: string; hash: string } },
  automated = false,
) {
  const body = cleanBody(input.body);
  const profile = await lockProfile(db, input.profileId);
  if (profile.revision !== input.expectedProfileRevision)
    throw new SocialError("curated_profile_revision_conflict", 409);
  checkAttribution(input.sourceUrl, profile.x_handle);
  const market = snapshot(await readCuratedMarket(db, input.marketId));
  await db.query(
    `insert into curated_feed_posts(id,profile_id,body,source_url,market_id,outcome_side,market_snapshot)
       values($1,$2,$3,$4,$5,$6,$7)`,
    [
      id,
      input.profileId,
      body,
      input.sourceUrl,
      input.marketId,
      input.side,
      market,
    ],
  );
  if (input.lead) {
    const result = await db.query(
      `update fortuna_inbox set draft_id=$1 where tweet_id=$2 and content_hash=$3 and source_url=$4 and draft_id is null and not dismissed`,
      [id, input.lead.id, input.lead.hash, input.sourceUrl],
    );
    if (!result.rowCount) throw new SocialError("fortuna_changed", 409);
  }
  await audit(db, actor, "curated_post_created", id, 1, automated);
  return (await loadPosts(db, [id], false))[0];
}

type PostChange =
  | { kind: "edit"; input: CuratedPostInput; canPublish: boolean }
  | { kind: "publish"; expectedProfileRevision: number }
  | { kind: "remove" };

export async function changeCuratedPost(
  pool: Pool,
  actor: string,
  id: string,
  expected: number,
  change: PostChange,
) {
  return tx(pool, (db) =>
    changeCuratedInTransaction(db, actor, id, expected, change),
  );
}
export async function changeCuratedInTransaction(
  db: DbQuery,
  actor: string,
  id: string,
  expected: number,
  change: PostChange,
  automated = false,
) {
  const {
    rows: [current],
  } = await db.query<PostRow>(
    "select post.*,exists(select 1 from fortuna_inbox lead where lead.draft_id=post.id) as source_locked from curated_feed_posts post where post.id=$1 for update of post",
    [id],
  );
  if (!current) throw new SocialError("curated_post_not_found", 404);
  if (current.revision !== expected)
    throw new SocialError("curated_revision_conflict", 409);
  if (
    current.status === "removed" ||
    (change.kind === "publish" && current.status !== "draft")
  )
    throw new SocialError("curated_invalid_transition", 409);
  if (
    change.kind === "edit" &&
    current.status === "published" &&
    !change.canPublish
  )
    throw new SocialError("curated_publish_permission_required", 403);
  const input =
    change.kind === "edit"
      ? change.input
      : {
          profileId: current.profile_id,
          body: current.body,
          sourceUrl: current.source_url,
          marketId: current.market_id,
          side: current.outcome_side,
        };
  if (
    current.source_locked &&
    (input.sourceUrl !== current.source_url ||
      input.profileId !== current.profile_id)
  )
    throw new SocialError("fortuna_source_locked", 409);
  const status =
    change.kind === "publish"
      ? "published"
      : change.kind === "remove"
        ? "removed"
        : current.status;
  let author = {
    name: current.author_display_name,
    handle: current.author_x_handle,
    avatar: current.author_avatar_asset_id,
  };
  let market = current.market_snapshot;
  if (change.kind !== "remove") {
    const profile = await lockProfile(db, input.profileId);
    const expectedProfileRevision =
      change.kind === "publish"
        ? change.expectedProfileRevision
        : change.kind === "edit" &&
            (status === "draft" || input.profileId !== current.profile_id)
          ? change.input.expectedProfileRevision
          : null;
    if (
      expectedProfileRevision !== null &&
      profile.revision !== expectedProfileRevision
    )
      throw new SocialError("curated_profile_revision_conflict", 409);
    if (
      change.kind === "publish" ||
      (status === "published" && input.profileId !== current.profile_id)
    )
      author = {
        name: profile.display_name,
        handle: profile.x_handle,
        avatar: profile.avatar_asset_id,
      };
    checkAttribution(input.sourceUrl, author.handle ?? profile.x_handle);
    if (change.kind === "publish" || input.marketId !== current.market_id)
      market = snapshot(await readCuratedMarket(db, input.marketId));
    input.body = cleanBody(input.body);
  }
  await db.query(
    `update curated_feed_posts set profile_id=$2,body=$3,source_url=$4,market_id=$5,
       outcome_side=$6,market_snapshot=$7,author_display_name=$8,author_x_handle=$9,
       author_avatar_asset_id=$10,status=$11,revision=revision+1,updated_at=clock_timestamp(),
       published_at=case when $11='published' then coalesce(published_at,clock_timestamp()) else published_at end,
       source_avatar_url=case when $11='published' and (published_at is null or profile_id<>$2::uuid) then (select avatar_url from fortuna_sources where handle=lower($9) and $10::uuid is null) else source_avatar_url end,
       published_xid=case when $11='published' then coalesce(published_xid,pg_current_xact_id()) else published_xid end
       where id=$1`,
    [
      id,
      input.profileId,
      input.body,
      input.sourceUrl,
      input.marketId,
      input.side,
      market,
      author.name,
      author.handle,
      author.avatar,
      status,
    ],
  );
  await audit(
    db,
    actor,
    `curated_post_${change.kind === "edit" ? "edited" : change.kind === "publish" ? "published" : "removed"}`,
    id,
    expected + 1,
    automated,
  );
  return (await loadPosts(db, [id], false))[0];
}
