import type { DbQuery } from "../db.js";
import { resolveIntelPolicy } from "./runtime-policies.js";
import { editorMarkets } from "./curated-feed.js";
import { fingerprint } from "./fortuna-research.js";
import { currentSlot } from "./fortuna-collector.js";

export async function inbox(
  db: DbQuery,
  filter: string,
  after: number,
  draftId?: string,
) {
  const [sources, run, posts, policy] = await Promise.all([
    db.query(
      `select handle,enabled,automation,configured_at as "configuredAt",(select max(source_at) from fortuna_inbox where author_handle=s.handle) as "latestPost",(select count(*)::int from fortuna_inbox where author_handle=s.handle) as "collected",avatar_url as "avatarUrl",(select count(*)::int from fortuna_inbox i where i.author_handle=s.handle and not i.dismissed and i.draft_id is null and (i.decision in ('thesis','intel','review') or (i.decision='skip' and i.from_feed and i.original_text not like '@%'))) as "inboxCount",(select count(*)::int from curated_feed_posts p where lower(p.author_x_handle)=s.handle and p.status='published') as "publishedCount",account_slug as "accountSlug",display_name as "displayName",checked_at as "checkedAt" from fortuna_sources s order by enabled desc,handle`,
    ),
    db.query(`select (select json_agg(h) from (select started_at as "startedAt",finished_at as "finishedAt",scheduled,summary from fortuna_history order by started_at desc limit 14) h) as history,r.run_id as id,r.started_at as "startedAt",r.finished_at as "finishedAt",r.next_allowed_at as "retryAt",r.run_summary as summary,
 exists(select 1 from pg_locks where locktype='advisory' and classid=73141 and objid=314 and objsubid=2 and granted and database=(select oid from pg_database where datname=current_database())) as running,
 coalesce((select spent_micros from fortuna_cost where billing_date=(now() at time zone 'UTC')::date),0) as micros
 from fortuna_run r where singleton`),
    db.query(
      `with candidates as (
 select lead.*,case when dismissed then 'dismissed' when decision='skip' and from_feed and original_text not like '@%' then 'review' else decision end as bucket
 from fortuna_inbox lead where ${draftId ? "draft_id=$3" : "draft_id is null"}
 ), ranked as (
 select c.*,row_number() over(partition by author_handle order by source_at desc,tweet_id desc) as author_rank
 from candidates c where case when $1='linked' then true when $1='all' then (bucket in ('intel','thesis','review') or (bucket='pending' and tweet_id=(select run_summary->>'imported' from fortuna_run where singleton))) else bucket=$1 end
 )
 select (select count(*)::int from candidates where bucket in ('intel','thesis','review')) as ready,
 (select count(*)::int from candidates where bucket='pending') as pending,
 (select count(*)::int from ranked) as total,
 coalesce((select json_agg(page_rows) from (
 select tweet_id as id,author_handle as handle,source_url as url,source_at as "postedAt",original_text as "originalText",
 fortuna_notes as notes,market_slugs as "fortunaSlugs",match_report as report,content_hash as hash,from_feed as "fromFeed",is_quote as "isQuote",bucket as category,model_revision as model,
 (select p.id from curated_feed_profiles p where lower(p.x_handle)=r.author_handle limit 1) as "profileId",
 array(select m.id from unified_markets m where m.venue='polymarket' and m.slug=any(r.market_slugs||array(select hint->>'slug' from jsonb_array_elements(r.match_report->'picks') hint)) limit 15) as "marketIds"
 from ranked r order by (r.tweet_id is not distinct from (select run_summary->>'imported' from fortuna_run where singleton)) desc,(bucket='review'),author_rank,source_at desc,tweet_id desc limit 25 offset $2
 ) page_rows),'[]') as items`,
      [draftId ? "linked" : filter, after, ...(draftId ? [draftId] : [])],
    ),
    resolveIntelPolicy(db, "fortuna"),
  ]);
  const page = posts.rows[0];
  const ids = [
    ...new Set<string>(
      page.items.flatMap((item: { marketIds: string[] }) => item.marketIds),
    ),
  ];
  const markets = await editorMarkets(db, ids);
  for (const item of page.items) {
    if (!item.report) continue;
    const safe = new Set<string>();
    item.report.picks = item.report.picks.filter(
      (pick: { slug: string; signature: string }) => {
        const matched = markets.filter(
          (m) =>
            m.venue === "polymarket" &&
            m.slug === pick.slug &&
            item.marketIds.includes(m.marketId),
        );
        if (
          matched.length !== 1 ||
          fingerprint(matched[0].marketId) !== pick.signature
        )
          return false;
        safe.add(pick.slug);
        return true;
      },
    );
    item.report.positions = item.report.positions.filter(
      (pos: { slug: string }) => safe.has(pos.slug),
    );
  }
  return {
    ...page,
    markets,
    sources: sources.rows,
    run: run.rows[0],
    nextSlot: new Date(+currentSlot(new Date()) + 43200000),
    policy: {
      ...policy.effective,
      enabled: !policy.invalidOverride && policy.effective.enabled,
    },
  };
}
