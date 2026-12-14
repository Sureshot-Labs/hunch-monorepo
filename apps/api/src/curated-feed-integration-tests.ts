// @api-integration
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";
import { registerAdminCuratedFeedRoutes } from "./routes/admin-curated-feed.js";
import { curatedAdminPostSchema } from "./schemas/curated-feed.js";
import {
  socialFeedResponse,
  socialScopedFeedResponse,
} from "./schemas/social.js";
import {
  deleteContentAsset,
  listContentAssets,
} from "./services/content-assets.js";
import { listCurated } from "./services/curated-feed.js";
import { SocialService } from "./services/social-service.js";
import { adminContentActor } from "./services/content-actor.js";
import { createIntegrationTestPool } from "./test-database-target.js";

const db = await createIntegrationTestPool({
  max: 4,
  options: "-c statement_timeout=10000 -c lock_timeout=2000",
});
const actor = randomUUID();
const profileId = randomUUID();
const avatar = randomUUID();
const newAvatar = randomUUID();
const personal = randomUUID();
const owner = randomUUID();
const eventId = `limitless:${randomUUID()}`;
const marketId = `limitless:${randomUUID()}`;
const polymarketEventId = `polymarket:${randomUUID()}`;
const duplicateEventId = `polymarket:${randomUUID()}`;
const eventSlug = `fixture-election-${randomUUID()}`;
const candidateSlug = "will-alexandria-win";
const hunchId = randomUUID();
const postIds: string[] = [randomUUID(), randomUUID(), randomUUID()];
const handle = `fixture_${actor.slice(0, 7)}`;
const prefix = "/admin/content/curated";
const feed = new SocialService(db, undefined, {
  feedCursorSecret: "curated-fixture-key",
});
const home = { mode: "all", source: "all", includeCurated: true } as const;
const app = Fastify();
app.setValidatorCompiler(validatorCompiler);
app.setSerializerCompiler(serializerCompiler);
registerAdminCuratedFeedRoutes(app, {
  db,
  authorize: (permission) => async (request, reply) => {
    const role = request.headers["x-fixture-role"];
    if (role === "writer" && permission === "content:publish") {
      await reply.code(403).send({ error: "forbidden" });
      return;
    }
    request.adminActor = {
      id: actor,
      kind: role === "legacy" ? "legacy_user" : "admin_account",
    };
  },
  canPublish: (request) => request.headers["x-fixture-role"] !== "writer",
});
function call(
  method: "GET" | "POST" | "PATCH",
  route: string,
  payload?: object,
  role = "publisher",
) {
  return app.inject({
    method,
    url: prefix + route,
    payload,
    headers: { "x-fixture-role": role },
  });
}
function readPost(response: Awaited<ReturnType<typeof call>>) {
  assert.equal(response.statusCode, 200, response.body);
  return curatedAdminPostSchema.parse(response.json().post);
}
const profile = {
  displayName: "Editorial Source",
  xHandle: handle,
  avatarAssetId: avatar,
};
const input = {
  profileId,
  expectedProfileRevision: 1,
  body: "Editorial text with a linked market.",
  sourceUrl: `https://x.com/${handle}/status/12345`,
  marketId,
  side: "YES",
};
async function publish(id: string) {
  const draft = readPost(await call("GET", `/posts/${id}`));
  return readPost(
    await call("POST", `/posts/${id}/publish`, {
      expectedRevision: draft.revision,
      expectedProfileRevision: draft.profileRevision,
    }),
  );
}

try {
  const version = await db.query("show server_version_num");
  assert.equal(
    Math.floor(Number(version.rows[0].server_version_num) / 10_000),
    16,
  );
  await db.query("insert into users(id,display_name) values($1,'Fixture')", [
    owner,
  ]);
  await db.query(
    `insert into content_assets(id,status,kind,storage_key,public_url,original_filename,mime_type,byte_size,ready_at,owner_user_id,checksum_sha256,metadata)
     select fixture.id,'ready','image','fixture/'||fixture.id,'https://media.example.test/'||fixture.id,
       'avatar.png','image/png',100,now(),case when fixture.id=$4 then $5::uuid end,repeat('a',64),
       case when fixture.id=$4 then '{"avatarModerationConsentVersion":1,"socialUploadPolicy":{}}'::jsonb else '{}'::jsonb end
     from unnest(array[$1,$2,$3]::uuid[]) fixture(id)`,
    [avatar, newAvatar, personal, personal, owner],
  );
  await db.query(
    `insert into unified_events(id,venue,venue_event_id,title,status)
     values($1,'limitless',$1,'Curated fixture event','ACTIVE')`,
    [eventId],
  );
  await db.query(
    `insert into unified_markets(id,venue,venue_market_id,event_id,title,status,market_type,outcomes)
     values($1,'limitless',$1,$2,'A fixture market','ACTIVE','binary','["Up","Down"]')`,
    [marketId, eventId],
  );
  await db.query(
    `insert into unified_events(id,venue,venue_event_id,title,status,slug)
      values($1,'polymarket',$1,'Fixture election','ACTIVE',$2)`,
    [polymarketEventId, eventSlug],
  );
  await db.query(
    `insert into unified_markets(id,venue,venue_market_id,event_id,title,status,market_type,slug)
      select $1||':'||lpad(candidate_no::text,2,'0'),'polymarket',$1||':'||candidate_no,$1,
        case when candidate_no=32 then 'Alexandria Ocasio-Cortez' else 'Other candidate '||candidate_no end,
        'ACTIVE','binary',case when candidate_no=32 then $2 else 'other-'||candidate_no end
      from generate_series(1,32) fixture(candidate_no)`,
    [polymarketEventId, candidateSlug],
  );
  const lookup = await call("GET", "/market?marketId=" + marketId);
  assert.equal(lookup.statusCode, 200, lookup.body);
  assert.deepEqual(lookup.json().outcomes, ["Up", "Down"]);
  const search = await call("GET", "/markets?q=Alexandria");
  assert.equal(search.statusCode, 200, search.body);
  assert.ok(
    search
      .json()
      .items.some(
        (item: { eventTitle: string; slug: string }) =>
          item.eventTitle === "Fixture election" && item.slug === candidateSlug,
      ),
  );
  const eventRoute = `/polymarket-event?eventSlug=${eventSlug}`;
  const allEventMarkets = await call("GET", eventRoute);
  assert.equal(allEventMarkets.statusCode, 200, allEventMarkets.body);
  assert.equal(allEventMarkets.json().items.length, 30);
  assert.equal(allEventMarkets.json().hasMore, true);
  assert.equal(
    allEventMarkets
      .json()
      .items.some((item: { title: string }) =>
        item.title.includes("Alexandria"),
      ),
    false,
  );
  for (const selector of [
    `q=${encodeURIComponent("OCASIO")}`,
    `marketSlug=${candidateSlug}`,
  ]) {
    const result = await call("GET", `${eventRoute}&${selector}`);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().eventTitle, "Fixture election");
    assert.deepEqual(
      result
        .json()
        .items.map((item: { marketId: string; side: unknown }) => [
          item.marketId,
          item.side,
        ]),
      [[`${polymarketEventId}:32`, null]],
    );
    assert.equal(result.json().hasMore, false);
  }
  assert.equal(
    (await call("GET", `${eventRoute}&q=%25`)).json().items.length,
    0,
  );
  assert.equal(
    (await call("GET", "/polymarket-event?eventSlug=missing-fixture")).json()
      .error,
    "curated_event_not_found",
  );
  assert.equal(
    (
      await call(
        "GET",
        "/polymarket-event?eventSlug=https%3A%2F%2Fpolymarket.com",
      )
    ).statusCode,
    400,
  );
  assert.equal(
    (await call("GET", eventRoute, undefined, "legacy")).statusCode,
    403,
  );
  await db.query(
    `insert into unified_events(id,venue,venue_event_id,title,status,slug)
      values($1,'polymarket',$1,'Duplicate fixture','ACTIVE',$2)`,
    [duplicateEventId, eventSlug],
  );
  assert.equal(
    (await call("GET", eventRoute)).json().error,
    "curated_event_ambiguous",
  );
  await db.query("delete from unified_events where id=$1", [duplicateEventId]);
  assert.equal(
    (await call("GET", "/posts", undefined, "legacy")).statusCode,
    403,
  );
  assert.equal(
    (
      await call("GET", `/market?marketId=${encodeURIComponent(marketId)}`)
    ).json().availability,
    "open",
  );
  assert.equal(
    (
      await call("POST", "/profiles", {
        id: profileId,
        ...profile,
        avatarAssetId: personal,
      })
    ).json().error,
    "curated_avatar_unavailable",
  );
  assert.deepEqual(
    new Set(
      (
        await listContentAssets(db, {
          editorialOnly: true,
          limit: 50,
          kind: "image",
          status: "ready",
        })
      ).items
        .filter((item) =>
          new Set<string>([avatar, newAvatar, personal]).has(item.id),
        )
        .map((item) => item.id),
    ),
    new Set([avatar, newAvatar]),
  );
  assert.equal(
    (await call("POST", "/profiles", { id: profileId, ...profile })).statusCode,
    200,
  );
  assert.equal(
    (
      await call("POST", "/profiles", {
        ...profile,
        id: randomUUID(),
        xHandle: handle.toUpperCase(),
      })
    ).json().error,
    "curated_handle_exists",
  );
  for (const sourceUrl of [
    "https://x.com.example.test/editor/status/1",
    `https:x.com/${handle}/status/1`,
    `https:/x.com/${handle}/status/1`,
  ]) {
    assert.equal(
      (await call("POST", "/posts", { ...input, id: postIds[0], sourceUrl }))
        .statusCode,
      400,
    );
  }
  assert.equal(
    (
      await call("POST", "/posts", {
        ...input,
        id: postIds[0],
        sourceUrl: "https://x.com/someone/status/1",
      })
    ).json().error,
    "curated_source_handle_mismatch",
  );
  assert.equal(
    (
      await call("POST", "/posts", {
        ...input,
        id: postIds[0],
        marketId: "limitless:missing-fixture",
      })
    ).statusCode,
    404,
  );
  const lead = { id: "12345", hash: "a".repeat(64) };
  await db.query(
    "insert into fortuna_inbox(tweet_id,author_handle,source_url,source_at,original_text,content_hash,from_feed,is_quote,market_slugs) values('12345',$1,$2,now(),'fixture',$3,true,false,'{}')",
    [handle, input.sourceUrl, lead.hash],
  );
  assert.equal(
    (await call("GET", "/inbox", undefined, "legacy")).statusCode,
    403,
  );
  assert.equal(
    (await call("GET", "/inbox?filter=pending"))
      .json()
      .items.find((row: { id: string }) => row.id === lead.id).profileId,
    profileId,
  );
  assert.equal(
    (await call("PATCH", "/inbox", { ...lead, dismissed: true })).statusCode,
    200,
  );
  assert.equal(
    (await call("POST", "/posts", { ...input, id: postIds[0], lead }))
      .statusCode,
    409,
  );
  assert.equal(
    (await call("PATCH", "/inbox", { ...lead, dismissed: false })).statusCode,
    200,
  );
  for (const id of postIds) {
    const draft = readPost(
      await call("POST", "/posts", {
        ...input,
        id,
        ...(id === postIds[0] ? { lead } : {}),
        sourceUrl: input.sourceUrl.replace("x.com", "X.COM:443"),
      }),
    );
    assert.equal(draft.status, "draft");
    assert.equal(draft.profileRevision, 1);
    assert.equal(draft.sourceUrl, input.sourceUrl);
  }
  assert.equal(
    (await call("POST", "/posts", { ...input, id: randomUUID(), lead }))
      .statusCode,
    409,
  );
  assert.equal(
    (await call("GET", "/inbox?filter=pending"))
      .json()
      .items.some((row: { id: string }) => row.id === lead.id),
    false,
  );
  assert.ok(readPost(await call("GET", "/posts/" + postIds[0])).sourceLocked);
  assert.equal(
    (
      await call("PATCH", "/posts/" + postIds[0], {
        ...input,
        sourceUrl: null,
        expectedRevision: 1,
      })
    ).statusCode,
    409,
  );
  const linkedLead = await call("GET", "/inbox/draft/" + postIds[0]);
  assert.equal(linkedLead.statusCode, 200, linkedLead.body);
  assert.equal(linkedLead.json().lead.url, input.sourceUrl);
  const page = await call("GET", "/posts?status=draft&q=Editorial&limit=1");
  assert.equal(page.statusCode, 200, page.body);
  assert.ok(page.json().nextCursor);
  assert.equal(
    (
      await call(
        "GET",
        "/posts?status=draft&q=Editorial&limit=1&cursor=" +
          encodeURIComponent(page.json().nextCursor),
      )
    ).json().items.length,
    1,
  );
  const listingClient = await db.connect();
  try {
    await listingClient.query("begin");
    await listingClient.query("set local time zone 'America/New_York'");
    // The second 01:05 is newer than the first 01:55 in the fall-back hour.
    const dstTimes = [
      "2026-11-01T01:55:00-04:00",
      "2026-11-01T01:05:00-05:00",
      "2026-11-01T01:00:00-04:00",
    ];
    await listingClient.query(
      `update curated_feed_posts post set created_at=fixture.at
       from unnest($1::uuid[],$2::timestamptz[]) fixture(id,at) where post.id=fixture.id`,
      [postIds, dstTimes],
    );
    const first = await listCurated(listingClient, "posts", { limit: 1 });
    assert.equal(first.items[0]?.id, postIds[1]);
    assert(first.nextCursor);
    const remainder = await listCurated(listingClient, "posts", {
      cursor: first.nextCursor,
      limit: 2,
    });
    assert.deepEqual(
      remainder.items.map((item) => item.id),
      [postIds[0], postIds[2]],
    );
  } finally {
    await listingClient.query("rollback");
    listingClient.release();
  }
  assert.equal(
    (await feed.feed(null, home)).items.some((item) =>
      postIds.includes(item.id),
    ),
    false,
  );
  assert.equal(
    (
      await call(
        "POST",
        `/posts/${postIds[0]}/publish`,
        { expectedRevision: 1, expectedProfileRevision: 1 },
        "writer",
      )
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await call("PATCH", `/profiles/${profileId}`, {
        ...profile,
        displayName: "Reviewed attribution",
        expectedRevision: 1,
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await call("POST", `/posts/${postIds[0]}/publish`, {
        expectedRevision: 1,
        expectedProfileRevision: 1,
      })
    ).json().error,
    "curated_profile_revision_conflict",
  );
  const older = await publish(postIds[0]);
  const lateCommit = await db.connect();
  let firstCursor: string;
  try {
    await lateCommit.query("begin");
    await lateCommit.query(
      `update curated_feed_posts set status='published',published_at=clock_timestamp(),published_xid=pg_current_xact_id(),
         author_display_name='Late commit',author_x_handle=$2 where id=$1`,
      [postIds[1], handle],
    );
    const newer = await publish(postIds[2]);
    const first = socialFeedResponse.parse(
      await feed.feed(null, { ...home, limit: 1 }),
    );
    assert.equal(first.items[0]?.id, newer.id);
    assert(first.nextCursor);
    firstCursor = first.nextCursor;
    await lateCommit.query("commit");
  } finally {
    await lateCommit.query("rollback");
    lateCommit.release();
  }
  assert.deepEqual(
    (
      await feed.feed(null, { ...home, limit: 1, cursor: firstCursor })
    ).items.map((item) => item.id),
    [older.id],
  );
  assert(
    (await feed.feed(null, home)).items.some((item) => item.id === postIds[1]),
  );
  await assert.rejects(
    feed.feed(null, { mode: "all", source: "all", cursor: firstCursor }),
    { code: "invalid_cursor" },
  );

  await db.query(
    `insert into ai_notes(id,note_key,note_type,status,title,description,source_kind,source_id,producer_type,producer_run_id,lineage,metrics)
     values($1::uuid,$1::text,'context','active','A legacy note','An unchanged Hunch note','market',$2,
       'holder_research','fixture','{}','{"publicContextV1":{}}')`,
    [hunchId, marketId],
  );
  const legacy = socialScopedFeedResponse.parse(
    await feed.feed(null, { mode: "all", source: "all" }),
  );
  assert(legacy.items.some((item) => item.id === hunchId));
  const mixed = socialFeedResponse.parse(await feed.feed(null, home));
  assert(
    mixed.items.some((item) => item.id === hunchId && item.kind === "hunch"),
  );
  const item = mixed.items.find((item) => item.id === older.id);
  assert(item?.kind === "curated");
  assert.equal(item.publisher, "hunch");
  assert.equal(item.author.displayName, "Reviewed attribution");
  assert.equal(item.market.side, "YES");
  assert.equal(item.sourceUrl, input.sourceUrl);
  assert(!("canCopy" in item));
  for (const scope of [
    { marketId },
    { eventId },
    { authorId: owner },
  ] as const) {
    assert(
      !(await feed.feed(null, { ...home, ...scope })).items.some(
        (item) => item.kind === "curated",
      ),
    );
  }
  assert(
    !(await feed.feed(owner, { ...home, mode: "following" })).items.some(
      (item) => item.kind === "curated",
    ),
  );
  assert(
    !(await feed.feed(null, { ...home, source: "hunch" })).items.some(
      (item) => item.kind === "curated",
    ),
  );

  // Model a retained user upload: erasure keeps the bytes for existing CMS
  // references while the FK clears the original owner.
  await db.query("delete from users where id=$1", [owner]);
  const retainedAsset = await db.query(
    "select owner_user_id,status from content_assets where id=$1",
    [personal],
  );
  assert.deepEqual(retainedAsset.rows[0], {
    owner_user_id: null,
    status: "ready",
  });
  assert.equal(
    (
      await call("PATCH", `/profiles/${profileId}`, {
        ...profile,
        avatarAssetId: personal,
        expectedRevision: 2,
      })
    ).json().error,
    "curated_avatar_unavailable",
  );
  assert(
    !(
      await listContentAssets(db, {
        editorialOnly: true,
        limit: 50,
        kind: "image",
        status: "ready",
      })
    ).items.some((item) => item.id === personal),
  );

  assert.equal(
    (
      await call("PATCH", `/profiles/${profileId}`, {
        ...profile,
        displayName: "Updated profile",
        avatarAssetId: newAvatar,
        expectedRevision: 2,
      })
    ).statusCode,
    200,
  );
  assert.equal(
    readPost(await call("GET", `/posts/${older.id}`)).author.avatarUrl,
    `https://media.example.test/${avatar}`,
  );
  await assert.rejects(
    deleteContentAsset(db, avatar, adminContentActor(actor)),
    { code: "content_asset_in_use" },
  );
  assert.equal(
    (
      await call(
        "PATCH",
        `/posts/${older.id}`,
        { ...input, expectedRevision: older.revision },
        "writer",
      )
    ).statusCode,
    403,
  );
  const edits = await Promise.all(
    ["First", "Second"].map((body) =>
      call("PATCH", `/posts/${older.id}`, {
        ...input,
        body,
        expectedRevision: older.revision,
      }),
    ),
  );
  assert.deepEqual(
    edits.map((response) => response.statusCode).sort(),
    [200, 409],
  );
  const edited = readPost(await call("GET", `/posts/${older.id}`));
  assert.equal(edited.publishedAt, older.publishedAt);
  assert.equal(edited.author.displayName, older.author.displayName);

  await db.query("update unified_events set status='CLOSED' where id=$1", [
    eventId,
  ]);
  assert.equal(
    readPost(await call("GET", `/posts/${older.id}`)).market.availability,
    "closed",
  );
  await db.query("delete from ai_notes where id=$1", [hunchId]);
  // The actual retention report sees these as surviving annotations, not
  // protected references or derived rows to delete.
  await db.query(
    "update unified_markets set status='CLOSED',close_time=now()-interval '120 days' where id=$1",
    [marketId],
  );
  const { queryBatchSummary } = await import("./market-retention-selector.js");
  const reportClient = await db.connect();
  try {
    await reportClient.query("begin read only");
    const report = await queryBatchSummary(reportClient, {
      confirmDelete: false,
      cutoffDays: 90,
      execute: false,
      json: true,
      limit: 50,
      sampleLimit: 5,
      statementTimeoutSec: 10,
      statuses: ["CLOSED"],
      venues: ["limitless"],
    });
    const surviving = report.find(
      (row) =>
        row.section === "preserved_by_table" &&
        row.label === "curated_feed_posts",
    );
    assert(Number(surviving?.rows) >= 3);
    assert(
      !report.some(
        (row) =>
          row.section === "protected_by_reason" &&
          row.label === "curated_feed_posts",
      ),
    );
  } finally {
    await reportClient.query("rollback");
    reportClient.release();
  }
  await db.query("delete from unified_markets where id=$1", [marketId]);
  const retained = readPost(await call("GET", `/posts/${older.id}`));
  assert.equal(retained.market.availability, "unavailable");
  assert.equal(retained.market.title, "A fixture market");
  const removed = readPost(
    await call("POST", `/posts/${older.id}/remove`, {
      expectedRevision: retained.revision,
    }),
  );
  assert.equal(removed.status, "removed");
  assert.equal(
    (await feed.feed(null, home)).items.some((item) => item.id === removed.id),
    false,
  );
  const audit = await db.query<{ action: string }>(
    "select action from content_audit_events where actor_admin_id=$1",
    [actor],
  );
  assert(audit.rows.some((row) => row.action === "curated_post_published"));
  assert(audit.rows.some((row) => row.action === "curated_post_removed"));
  console.log(
    "PG16 curated feed: permissions, assets, attribution, concurrent publication, legacy/mixed feed, catalog retention and removal PASS",
  );
} finally {
  await app.close();
  try {
    await db.query("delete from content_audit_events where actor_admin_id=$1", [
      actor,
    ]);
    await db.query("delete from ai_notes where id=$1", [hunchId]);
    await db.query(
      "delete from fortuna_inbox where tweet_id='12345' and author_handle=$1",
      [handle],
    );
    await db.query("delete from curated_feed_posts where id=any($1::uuid[])", [
      postIds,
    ]);
    await db.query("delete from curated_feed_profiles where id=$1", [
      profileId,
    ]);
    await db.query("delete from content_assets where id=any($1::uuid[])", [
      [avatar, newAvatar, personal],
    ]);
    await db.query("delete from unified_markets where id=$1", [marketId]);
    await db.query("delete from unified_events where id=$1", [eventId]);
    await db.query("delete from unified_markets where event_id=$1", [
      polymarketEventId,
    ]);
    await db.query("delete from unified_events where id=any($1::text[])", [
      [polymarketEventId, duplicateEventId],
    ]);
    await db.query("delete from users where id=$1", [owner]);
  } finally {
    await db.end();
  }
}
