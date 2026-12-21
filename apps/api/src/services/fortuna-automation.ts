import { randomUUID } from "node:crypto";
import { tx, type Pool } from "@hunch/infra";
import { z } from "zod";
import { suggestCopy, activePolicy } from "./fortuna-ai.js";
import { fingerprint } from "./fortuna-research.js";
import {
  createCuratedInTransaction,
  changeCuratedInTransaction,
  readCuratedMarket,
} from "./curated-feed.js";
import { SocialError } from "./social-primitives.js";

// X text is literal. Mirror the plain-text branch of the admin curated-text codec.
const tokens =
  /\\([\\*~[\]])|\[((?:\\.|[^\\[\]\n])+)\]\((https?:\/\/[^\s()\\]+)\)|(?=\*|~~)(\*{0,3})((?:~~)?)((?:\\.|[^\\*~\n])+)\5\4/g;
function literalBody(text: string) {
  return text.search(tokens) === -1 ? text : text.replace(/[\\*~[\]]/g, "\\$&");
}

export const automationSchema = z
  .object({
    mode: z.enum(["review", "draft", "publish"]),
    category: z.enum(["both", "thesis", "intel"]),
    copy: z.enum(["original", "summary"]),
    dailyLimit: z.int().min(1).max(10),
    maxAgeHours: z.int().min(1).max(72),
  })
  .strict();
type Rule = z.infer<typeof automationSchema>;
export async function configureAutomation(
  pool: Pool,
  actor: string,
  handle: string,
  rule: Rule,
  previous: string | null,
) {
  return tx(pool, async (db) => {
    const r = await db.query(
      `update fortuna_sources set automation=$2,configured_by=$3,configured_at=date_trunc('milliseconds',clock_timestamp())
 where handle=$1 and enabled and configured_at is not distinct from $4::timestamptz returning handle`,
      [handle, rule, actor, previous],
    );
    if (!r.rowCount) throw new SocialError("fortuna_changed", 409);
    await db.query(
      `insert into content_audit_events(action,actor_kind,actor_admin_id,actor_label,metadata)
 values('fortuna_automation','admin',$1,'admin:'||$1::uuid::text,$2)`,
      [actor, { handle, rule }],
    );
    return { ok: true };
  });
}

// Only fresh originals observed by a scheduled sweep, never a URL import,
// quote, reply, ambiguous event or an adjacent market. Only original text can carry a side.
const eligible = `select i.source_at,i.tweet_id,i.author_handle,i.content_hash,i.original_text,i.source_url,i.market_slugs,i.match_report,
 s.automation,s.configured_by,s.configured_at,(s.automation->>'dailyLimit')::int-(select count(*) from fortuna_inbox recent where recent.author_handle=s.handle and recent.automated_at>=date_trunc('day',now() at time zone 'UTC') at time zone 'UTC') as slots_left
 from fortuna_sources s join fortuna_inbox i on i.author_handle=s.handle
 join admin_accounts a on a.id=s.configured_by and a.status='active' and a."role" in ('admin','sadmin')
 where s.enabled and s.automation->>'mode' in ('draft','publish')
 and i.tweet_id=any($1::text[]) and i.source_at>s.configured_at and i.source_at<=now()
 and not i.dismissed and i.draft_id is null and not i.is_quote and ltrim(i.original_text) not like '@%'
 and i.decision in ('thesis','intel') and s.automation->>'category' in ('both',i.decision)
 and i.source_at>=now()-make_interval(hours=>(s.automation->>'maxAgeHours')::int)
 and jsonb_array_length(i.match_report->'picks')=1 and i.match_report#>>'{picks,0,strength}'='exact'
 and (select count(*) from fortuna_inbox recent where recent.author_handle=s.handle and recent.automated_at>=date_trunc('day',now() at time zone 'UTC') at time zone 'UTC') < (s.automation->>'dailyLimit')::int
 and not exists(select 1 from curated_feed_posts cp where substring(cp.source_url from '/status/([0-9]+)')=i.tweet_id)`;
export async function automate(
  pool: Pool,
  ids: string[],
  key: string,
  request = fetch,
) {
  let drafted = 0,
    published = 0,
    failed = 0;
  if (!ids.length) return { drafted, published, failed };
  const { rows } = await pool.query(
    "select * from (select eligible_lead.*,row_number() over(partition by author_handle order by source_at desc,tweet_id) as lead_rank from (" +
      eligible +
      ") eligible_lead) ranked where lead_rank<=slots_left order by lead_rank, source_at desc limit 30",
    [ids],
  );
  for (const lead of rows) {
    try {
      const rule = automationSchema.parse(lead.automation);
      const pick = lead.match_report.picks[0];
      if (lead.market_slugs.some((s: string) => s !== pick.slug)) continue;
      const matches = await pool.query(
        "select id from unified_markets where venue='polymarket' and slug=$1 limit 2",
        [pick.slug],
      );
      const marketId = matches.rows[0]?.id;
      if (matches.rows.length !== 1 || fingerprint(marketId) !== pick.signature)
        continue;
      const copy =
        rule.copy === "original"
          ? lead.original_text
          : (
              await suggestCopy(
                pool,
                key,
                lead.tweet_id,
                lead.content_hash,
                request,
              )
            ).text;
      if (!copy) continue;
      const body = literalBody(copy);
      if (body.length > 4000) continue;
      const outcome = await tx(pool, async (db) => {
        const current = (
          await db.query(eligible + " for update of s,i for share of a", [
            [lead.tweet_id],
          ])
        ).rows[0];
        if (
          !current ||
          current.content_hash !== lead.content_hash ||
          current.configured_by !== lead.configured_by ||
          +current.configured_at !== +lead.configured_at ||
          JSON.stringify(current.automation) !==
            JSON.stringify(lead.automation) ||
          JSON.stringify(current.match_report) !==
            JSON.stringify(lead.match_report) ||
          JSON.stringify(current.market_slugs) !==
            JSON.stringify(lead.market_slugs)
        )
          return;
        await activePolicy(db);
        const market = await readCuratedMarket(db, marketId);
        if (
          market.availability !== "open" ||
          market.slug !== pick.slug ||
          !market.deadline ||
          !(+new Date(market.deadline) > Date.now())
        )
          return;
        const handle = lead.author_handle;
        await db.query(
          "insert into curated_feed_profiles(id,display_name,x_handle) values($1,$2,$3) on conflict do nothing",
          [randomUUID(), "@" + handle, handle],
        );
        const profile = (
          await db.query(
            "select id,revision from curated_feed_profiles where lower(x_handle)=$1 for share",
            [handle],
          )
        ).rows[0];
        const id = randomUUID();
        const draft = await createCuratedInTransaction(
          db,
          lead.configured_by,
          id,
          {
            profileId: profile.id,
            expectedProfileRevision: profile.revision,
            body,
            sourceUrl: lead.source_url,
            marketId,
            side:
              rule.copy === "original" &&
              (pick.side === "YES" || pick.side === "NO") &&
              !lead.match_report.positions.some(
                (p: { slug: string; side: string }) =>
                  p.slug === pick.slug && p.side !== pick.side,
              )
                ? pick.side
                : null,
            lead: { id: lead.tweet_id, hash: lead.content_hash },
          },
          true,
        );
        if (!draft || draft.market.availability !== "open")
          throw new SocialError("fortuna_changed", 409);
        await db.query(
          "update fortuna_inbox set automated_at=clock_timestamp() where draft_id=$1",
          [id],
        );
        if (rule.mode === "publish") {
          const post = await changeCuratedInTransaction(
            db,
            lead.configured_by,
            id,
            1,
            { kind: "publish", expectedProfileRevision: profile.revision },
            true,
          );
          if (post?.market.availability !== "open")
            throw new SocialError("fortuna_changed", 409);
          return "publish";
        }
        return "draft";
      });
      if (outcome === "publish") published++;
      if (outcome === "draft") drafted++;
    } catch {
      failed++;
    }
  }
  return { drafted, published, failed };
}
