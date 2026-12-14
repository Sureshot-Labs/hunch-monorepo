import type { DbQuery } from "../db.js";
import { resolveIntelPolicy } from "./runtime-policies.js";
import { currentSlot } from "./fortuna-collector.js";

export async function inbox(db: DbQuery, filter: string, after: number) {
  const [sources, run, posts, policy] = await Promise.all([
    db.query(
      `select handle,enabled,account_slug as "accountSlug",display_name as "displayName",checked_at as "checkedAt" from fortuna_sources order by enabled desc,handle`,
    ),
    db.query(`select r.run_id as id,r.started_at as "startedAt",r.finished_at as "finishedAt",r.next_allowed_at as "retryAt",r.run_summary as summary,
 exists(select 1 from pg_locks where locktype='advisory' and classid=73141 and objid=314 and objsubid=2 and granted and database=(select oid from pg_database where datname=current_database())) as running,
 coalesce((select spent_micros from fortuna_cost where billing_date=(now() at time zone 'UTC')::date),0) as micros
 from fortuna_run r where singleton`),
    db.query(
      `with candidates as (
 select lead.*,case when dismissed then 'dismissed' when decision='skip' and from_feed and original_text not like '@%' then 'review' else decision end as bucket
 from fortuna_inbox lead where draft_id is null
 ), ranked as (
 select c.*,row_number() over(partition by author_handle order by source_at desc,tweet_id desc) as author_rank
 from candidates c where case when $1='all' then (bucket in ('intel','thesis','review') or (bucket='pending' and tweet_id=(select run_summary->>'imported' from fortuna_run where singleton))) else bucket=$1 end
 )
 select (select count(*)::int from candidates where bucket in ('intel','thesis','review')) as ready,
 (select count(*)::int from candidates where bucket='pending') as pending,
 (select count(*)::int from ranked) as total,
 coalesce((select json_agg(page_rows) from (
 select tweet_id as id,author_handle as handle,source_url as url,source_at as "postedAt",original_text as "originalText",
 content_hash as hash,from_feed as "fromFeed",is_quote as "isQuote",bucket as category,model_revision as model,
 (select p.id from curated_feed_profiles p where lower(p.x_handle)=r.author_handle limit 1) as "profileId",
 array(select m.id from unified_markets m where m.venue='polymarket' and m.slug=any(r.market_slugs) limit 3) as "marketIds"
 from ranked r order by (r.tweet_id is not distinct from (select run_summary->>'imported' from fortuna_run where singleton)) desc,(bucket='review'),author_rank,source_at desc,tweet_id desc limit 25 offset $2
 ) page_rows),'[]') as items`,
      [filter, after],
    ),
    resolveIntelPolicy(db, "fortuna"),
  ]);
  return {
    ...posts.rows[0],
    sources: sources.rows,
    run: run.rows[0],
    nextSlot: new Date(+currentSlot(new Date()) + 43200000),
    policy: {
      ...policy.effective,
      enabled: !policy.invalidOverride && policy.effective.enabled,
    },
  };
}
