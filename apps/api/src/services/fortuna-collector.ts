import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "@hunch/infra";
import type { DbQuery } from "../db.js";
import { createFortunaClient, FortunaError } from "./fortuna.js";
import { classify, activePolicy } from "./fortuna-ai.js";
import { SocialError } from "./social-primitives.js";

import { automate, type ObservedPosts } from "./fortuna-automation.js";
import { linkApproved } from "./fortuna-research.js";
function avatar(value?: string | null) {
  return value &&
    /^https:\/\/pbs\.twimg\.com\/profile_images\/[\w./-]+$/i.test(value) &&
    value.length < 500
    ? value
    : null;
}
export const channels = [
  "feed",
  "Polymarket",
  "wallet",
  "trader",
  "bought",
  "position",
  "¢",
  // Scoped lexical search requires a nonempty substring. Broaden recall beyond trading jargon.
  ".",
  "I",
];
export function asHandle(raw: string) {
  const name = raw
    .trim()
    .match(
      /^(?:(?:https:\/\/(?:www\.)?(?:x|twitter)\.com\/)|@)?([a-z0-9_]{1,15})\/?$/i,
    )?.[1];
  if (!name) throw new SocialError("fortuna_handle", 400);
  return name.toLowerCase();
}
export function asTweet(url: string) {
  const m =
    /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/([a-z0-9_]{1,15})\/status\/([1-9]\d{0,19})(?:\/)?(?:[?#].*)?$/i.exec(
      url.trim(),
    );
  if (!m) return null;
  const handle = m[1].toLowerCase();
  return {
    handle,
    id: m[2],
    url: "https://x.com/" + handle + "/status/" + m[2],
  };
}
type Client = ReturnType<typeof createFortunaClient>;
type Feed = Awaited<ReturnType<Client["feedPage"]>>["items"][number];
type Post = Awaited<ReturnType<Client["searchPosts"]>>["items"][number];
function clip(value: string, n: number) {
  return Array.from(value.replaceAll("\0", "").replace(/[\uD800-\uDFFF]/gu, ""))
    .slice(0, n)
    .join("");
}
export function normalizePost(
  item: Feed | Post,
  authors?: Map<string, string>,
) {
  const search = "external_id" in item;
  const source = asTweet((search ? item.url : item.source_url) ?? "");
  if (
    !source ||
    item.handle.replace(/^@/, "").toLowerCase() !== source.handle ||
    (authors &&
      authors.get(source.handle) !== item.account_slug.toLowerCase()) ||
    (search && (item.platform !== "twitter" || item.external_id !== source.id))
  )
    return null;
  const text = (search ? item.content : item.source_content)
    .trim()
    .replaceAll("\0", "");
  const theses = search ? (item.theses ?? []) : [item];
  if (
    !text ||
    /^RT\s+@/i.test(text) ||
    theses.some((t) => t.repost?.kind === "retweet")
  )
    return null;
  const slugs = theses.flatMap((t) => {
    const m = t.match?.market;
    return m?.venue === "polymarket" &&
      m.slug &&
      /^[a-z0-9][a-z0-9-]{0,239}$/.test(m.slug)
      ? [m.slug]
      : [];
  });
  return {
    ...source,
    text,
    at: item.posted_at,
    hash: createHash("sha256").update(text).digest("hex"),
    slugs,
    notes: theses
      .flatMap((t) =>
        t.prediction && (!t.match || t.match.market.venue === "polymarket")
          ? [
              {
                prediction: clip(t.prediction, 600),
                reasoning: t.reasoning ? clip(t.reasoning, 900) : null,
                slug:
                  t.match?.market.slug && slugs.includes(t.match.market.slug)
                    ? t.match.market.slug
                    : null,
              },
            ]
          : [],
      )
      .slice(0, 8),
    avatar: avatar(item.avatar_url),
    fromFeed: !search,
    quote: theses.some((t) => t.repost?.kind === "quote"),
  };
}
type RecordInput = NonNullable<ReturnType<typeof normalizePost>>;
export async function saveLead(db: DbQuery, p: RecordInput) {
  const mergedHints =
    "array(select distinct pm_slug from unnest(lead.market_slugs||excluded.market_slugs) as hint(pm_slug) order by pm_slug limit 12)";
  // Search is the original; don't replace it with a truncated derivative from Feed.
  const { rows } = await db.query<{ tweet_id: string }>(
    `insert into fortuna_inbox as lead
 (tweet_id,author_handle,source_url,source_at,original_text,content_hash,from_feed,is_quote,market_slugs,fortuna_notes)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
 on conflict(tweet_id) do update set
 fortuna_notes=case when not excluded.from_feed and excluded.content_hash<>lead.content_hash then excluded.fortuna_notes else coalesce((select jsonb_agg(note) from (select distinct note from jsonb_array_elements(lead.fortuna_notes||excluded.fortuna_notes) as terms(note) order by note limit 8) clipped),'[]'::jsonb) end,
 match_report=case when (not excluded.from_feed and excluded.content_hash<>lead.content_hash) or not lead.market_slugs @> ${mergedHints} then null else lead.match_report end,
 market_slugs=${mergedHints},
 from_feed=lead.from_feed or excluded.from_feed,is_quote=lead.is_quote or excluded.is_quote,
 original_text=case when excluded.from_feed then lead.original_text else excluded.original_text end,
 content_hash=case when excluded.from_feed then lead.content_hash else excluded.content_hash end,
 decision=case when not excluded.from_feed and excluded.content_hash<>lead.content_hash then 'pending' else lead.decision end
 where lead.author_handle=excluded.author_handle and not lead.dismissed and lead.draft_id is null
 returning tweet_id`,
    [
      p.id,
      p.handle,
      p.url,
      p.at,
      p.text,
      p.hash,
      p.fromFeed,
      p.quote,
      [...new Set(p.slugs)].slice(0, 12),
      JSON.stringify(p.notes),
    ],
  );
  return rows.length;
}

export async function addSources(db: DbQuery, handles: string[]) {
  const names = [...new Set(handles.map(asHandle))];
  return (
    await db.query(
      "insert into fortuna_sources(handle) select unnest($1::text[]) on conflict do nothing returning handle",
      [names],
    )
  ).rowCount;
}
export function currentSlot(now: Date) {
  return new Date(
    Math.floor((now.getTime() - 8 * 3600000) / 43200000) * 43200000 +
      8 * 3600000,
  );
}
export function issue(error: unknown) {
  return error instanceof FortunaError
    ? "fortuna_" + error.code
    : error instanceof SocialError
      ? error.code
      : "fortuna_internal";
}
type Progress = {
  since: number;
  until: number;
  cursor?: string;
  lastComplete?: number;
  pages?: number;
};
type Source = {
  handle: string;
  account_slug: string | null;
  checked_at: Date | null;
};
export type Settings = {
  apiKey: string;
  aiKey: string;
  request?: typeof fetch;
};
type Job = { scheduled?: boolean; handle?: string; url?: string };
type Summary = {
  unique: number;
  added: number;
  authors: Record<string, number>;
  automated?: { drafted: number; published: number; failed: number };
  scanned: number;
  ignored: number;
  pages: number;
  issues: string[];
  classified: number;
  imported?: string;
};

async function collect(
  db: DbQuery,
  client: Client,
  job: Job,
  summary: Summary,
  seen: Set<string>,
  originals: ObservedPosts,
  now: Date,
) {
  if (job.url) {
    const target = asTweet(job.url);
    if (!target) throw new SocialError("fortuna_link", 400);
    const page = await client.searchPosts(target.url);
    const post = page.items
      .map((item) => normalizePost(item))
      .find((p) => p?.url === target.url);
    if (!post) throw new SocialError("fortuna_not_found", 404);
    if (!(await saveLead(db, post)))
      throw new SocialError("fortuna_already_handled", 409);
    await db.query(
      "update fortuna_inbox set decision='review' where tweet_id=$1 and decision='skip' and not dismissed and draft_id is null",
      [post.id],
    );
    summary.imported = post.id;
    summary.scanned = 1;
    summary.pages = 1;
    return;
  }
  const sources = await db.query<Source>(
    "select handle,account_slug,checked_at from fortuna_sources where enabled and ($1::text is null or handle=$1) order by handle",
    [job.handle ?? null],
  );
  const matched = new Map<string, string>();
  for (const row of sources.rows) {
    let slug = row.account_slug;
    if (
      !slug ||
      job.handle ||
      !row.checked_at ||
      now.getTime() - row.checked_at.getTime() > 7 * 86400000
    ) {
      try {
        const account = await client.findAccount(row.handle);
        slug = account?.slug.toLowerCase() ?? null;
        await db.query(
          "update fortuna_sources set checked_at=now(),account_slug=$2,display_name=$3,avatar_url=coalesce($4,avatar_url) where handle=$1",
          [
            row.handle,
            slug,
            account?.display_name ?? null,
            avatar(account?.avatar_url),
          ],
        );
      } catch (e) {
        if (
          e instanceof FortunaError &&
          ["auth", "rate_limit"].includes(e.code)
        )
          throw e;
        summary.issues.push(row.handle + ": " + issue(e));
        continue;
      }
    }
    if (slug) matched.set(row.handle, slug);
    else summary.issues.push(row.handle + ": not indexed");
  }
  const end = Math.floor(now.getTime() / 1000);
  // Fixed, ordered groups keep page cursors valid and don't lose a daily sweep on a manual refresh.
  const entries = [...matched];
  const rejected = new Set<string>();
  const reject = (id: string) => {
    rejected.add(id);
    originals.delete(id);
  };
  for (let i = 0; i < entries.length; i += 20) {
    const verified: ObservedPosts = new Map();
    const authors = new Map(entries.slice(i, i + 20));
    const accounts = [...authors.values()];
    const groupId = createHash("sha256")
      .update(JSON.stringify([...authors]))
      .digest("hex");
    for (const channel of channels) {
      const channelId = groupId + ":" + channel;
      const { rows } = await db.query<{ progress: Progress }>(
        "select progress from fortuna_channels where channel_id=$1",
        [channelId],
      );
      const saved = rows[0]?.progress;
      const lookback =
        !job.scheduled || currentSlot(now).getUTCHours() === 8 || !saved
          ? 72
          : 18;
      let progress: Progress =
        saved && !saved.lastComplete
          ? saved
          : {
              since: Math.min(
                end - 3600 * lookback,
                (saved?.lastComplete ?? end) - 3600,
              ),
              until: end,
            };
      for (let page = 0; page < 4; page++) {
        try {
          const opts = {
            accounts,
            since: progress.since,
            until: progress.until,
            cursor: progress.cursor,
          };
          const data =
            channel === "feed"
              ? await client.feedPage(opts)
              : await client.searchPosts(channel, opts);
          summary.pages++;
          for (const item of data.items) {
            const p = normalizePost(item, authors);
            if (!p) {
              // A retweet / attribution conflict must not be rescued by a
              // less detailed record for the same tweet on another channel.
              const source = asTweet(
                ("external_id" in item ? item.url : item.source_url) ?? "",
              );
              if (source) reject(source.id);
              if ("external_id" in item) reject(item.external_id);
            } else {
              // Check all sightings, even if the upsert declines a conflicting
              // author or the record is outside this channel's shorter window.
              const prior = verified.get(p.id) ?? originals.get(p.id);
              const at = Date.parse(p.at);
              if (
                prior &&
                (prior.url !== p.url ||
                  prior.at !== at ||
                  prior.hash !== p.hash)
              ) {
                reject(p.id);
              } else if (!prior || !p.fromFeed) {
                verified.set(p.id, {
                  url: p.url,
                  hash: p.hash,
                  at,
                  fromFeed: p.fromFeed,
                });
              }
            }
            summary.scanned++;
            if (
              !p ||
              Date.parse(p.at) < progress.since * 1000 ||
              Date.parse(p.at) > (progress.until + 1) * 1000
            ) {
              summary.ignored++;
              continue;
            }
            if (!(await saveLead(db, p))) reject(p.id);
            if (!seen.has(p.id)) {
              summary.authors[p.handle] = (summary.authors[p.handle] ?? 0) + 1;
              seen.add(p.id);
            }
            if (p.avatar)
              await db.query(
                "update fortuna_sources set avatar_url=$2 where handle=$1 and avatar_url is distinct from $2",
                [p.handle, p.avatar],
              );
          }
          progress = {
            ...progress,
            cursor: data.nextCursor ?? undefined,
            pages: (progress.pages ?? 0) + 1,
            ...(!data.nextCursor ? { lastComplete: progress.until } : {}),
          };
          await db.query(
            "insert into fortuna_channels(channel_id,progress) values($1,$2) on conflict(channel_id) do update set progress=excluded.progress",
            [channelId, progress],
          );
          if (!data.nextCursor) break;
          if (page === 3) summary.issues.push(channel + ": more pages");
        } catch (e) {
          if (
            e instanceof FortunaError &&
            ["auth", "rate_limit"].includes(e.code)
          )
            throw e;
          if (
            progress.cursor &&
            e instanceof FortunaError &&
            e.status === 400
          ) {
            // Shorten oversized windows when opaque cursors expire between checks.
            const span = progress.until - progress.since;
            progress = {
              since: progress.since,
              until:
                page === 0 && (progress.pages ?? 0) >= 4 && span > 3600
                  ? progress.since + Math.ceil(span / 2)
                  : progress.until,
            };
            await db.query(
              "update fortuna_channels set progress=$2 where channel_id=$1",
              [channelId, progress],
            );
          }
          summary.issues.push(channel + ": " + issue(e));
          break;
        }
      }
    }
    for (const [id, post] of verified) {
      if (seen.has(id) && !rejected.has(id)) originals.set(id, post);
    }
  }
}
// The session owns the lock AND performs the writes. No transaction spans a network call.
export async function beginCheck(
  pool: Pool,
  settings: Settings,
  job: Job = {},
  now = new Date(),
) {
  if (!settings.apiKey) throw new SocialError("fortuna_unconfigured", 503);
  if (job.handle) job = { ...job, handle: asHandle(job.handle) };
  if (job.url && !asTweet(job.url)) throw new SocialError("fortuna_link", 400);
  const db = await pool.connect();
  const onDisconnect = () => {}; // Subsequent queries reject; a lost session cannot finalize a newer run.
  db.on("error", onDisconnect);
  let locked = false;
  async function release() {
    let discard = false;
    if (locked)
      try {
        await db.query("select pg_advisory_unlock(73141,314)");
      } catch {
        discard = true;
      }
    db.off("error", onDisconnect);
    db.release(discard);
  }
  const id = randomUUID();
  try {
    locked = (
      await db.query("select pg_try_advisory_lock(73141,314) as acquired")
    ).rows[0].acquired;
    if (!locked) throw new SocialError("fortuna_running", 409);
    await activePolicy(db);
    const slot = job.scheduled ? currentSlot(now) : null;
    const started = await db.query(
      `update fortuna_run set run_id=$1, started_at=now(),finished_at=null,run_summary='{}',
 scheduled_slot=coalesce($2::timestamptz,scheduled_slot)
 where singleton and (next_allowed_at is null or next_allowed_at<=now()) and ($2::timestamptz is null or scheduled_slot is null or scheduled_slot<$2)
 and ($3::boolean or exists(select 1 from fortuna_sources where enabled and ($4::text is null or handle=$4))) returning singleton`,
      [id, slot, !!job.url, job.handle ?? null],
    );
    if (!started.rowCount)
      throw new SocialError("fortuna_not_due_or_no_sources", 409);
  } catch (e) {
    await release();
    throw e;
  }
  const done = (async () => {
    const summary: Summary = {
      unique: 0,
      added: 0,
      authors: Object.create(null),
      scanned: 0,
      ignored: 0,
      pages: 0,
      issues: [],
      classified: 0,
    };
    const seen = new Set<string>();
    const originals: ObservedPosts = new Map();
    let cooldown: number | null = null;
    try {
      try {
        await collect(
          db,
          createFortunaClient(settings.apiKey, settings.request),
          job,
          summary,
          seen,
          originals,
          now,
        );
      } catch (e) {
        summary.issues.push(issue(e));
        if (e instanceof FortunaError && e.code === "rate_limit")
          cooldown = Math.max(e.retryAfterMs ?? 60000, 1000);
      }
      try {
        if (summary.imported) seen.add(summary.imported);
        summary.unique = seen.size;
        summary.added = (
          await db.query(
            "select count(*)::int as n from fortuna_inbox where tweet_id=any($1::text[]) and created_at>=(select started_at from fortuna_run where run_id=$2)",
            [[...seen], id],
          )
        ).rows[0].n;
        const matchScope = { id: summary.imported, handle: job.handle };
        const matching = job.url ? summary.imported : summary.pages > 0;
        let analysisComplete = false;
        try {
          if (matching)
            summary.classified = await classify(
              db,
              settings.aiKey,
              settings.request,
              {
                id: summary.imported,
                handle: job.handle,
                onProgress: (count) => {
                  summary.classified = count;
                },
              },
            );
          if (summary.imported)
            await db.query(
              "update fortuna_inbox set decision='review' where tweet_id=$1 and decision='skip' and not dismissed and draft_id is null",
              [summary.imported],
            );
          if (matching)
            await linkApproved(
              db,
              settings.aiKey,
              settings.request,
              matchScope,
            );
          analysisComplete = true;
        } catch (e) {
          // An unrelated AI failure must not discard already screened,
          // matched items. Do not recover a lost lock or broken DB session.
          if (!(e instanceof SocialError)) throw e;
          summary.issues.push(issue(e));
        }
        if (job.scheduled && originals.size) {
          summary.automated = await automate(
            pool,
            originals,
            settings.aiKey,
            settings.request,
            summary.issues,
          );
          if (summary.automated.failed)
            summary.issues.push(
              "automation: " + summary.automated.failed + " held for review",
            );
        }
        // Optional re-analysis must never delay or spend ahead of fresh posts.
        if (matching && analysisComplete)
          await linkApproved(db, settings.aiKey, settings.request, {
            ...matchScope,
            legacy: true,
          });
      } catch (e) {
        summary.issues.push(issue(e));
      }
      await db.query(
        `with completed as (update fortuna_run set finished_at=now(),run_summary=$2,
 next_allowed_at=now()+$3::double precision*interval '1 millisecond' where run_id=$1 returning *)
 insert into fortuna_history(run_id,started_at,finished_at,scheduled,summary)
 select run_id,started_at,finished_at,$4,run_summary from completed`,
        [id, summary, cooldown, !!job.scheduled],
      );
      return summary;
    } finally {
      await release();
    }
  })();
  return { id, done };
}

export function startInbox(
  pool: Pool,
  settings: Settings,
  report: (reason: string) => void,
) {
  let running: Promise<void> | undefined;
  async function tick() {
    const due = await pool.query(
      `select 1 from fortuna_run where singleton and (scheduled_slot is null or scheduled_slot<$1)
 and (next_allowed_at is null or next_allowed_at<=now()) and exists(select 1 from fortuna_sources where enabled)`,
      [currentSlot(new Date())],
    );
    if (!due.rowCount) return;
    const result = await beginCheck(pool, settings, { scheduled: true });
    const summary = await result.done;
    if (summary.issues.length) report(summary.issues.join(", "));
  }
  const timer = setInterval(() => {
    if (!running)
      running = tick()
        .catch((e) => {
          if (!(e instanceof SocialError && e.statusCode === 409))
            report(issue(e));
        })
        .finally(() => {
          running = undefined;
        });
  }, 60000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
