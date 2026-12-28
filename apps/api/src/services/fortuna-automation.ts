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

export type ObservedPosts = Map<
  string,
  { url: string; hash: string; at: number; fromFeed: boolean }
>;

// Compare only the same author's recent posts on the same contract. Character
// trigrams work for unsegmented languages and ignore changes to shortlinks.
export function sameFortunaStory(a: string, b: string) {
  const clean = (s: string) =>
    Array.from(
      s
        .normalize("NFKC")
        .toLowerCase()
        .replace(/https?:\/\/\S+/gu, "")
        .replace(/[^\p{L}\p{N}]/gu, ""),
    );
  const x = clean(a),
    y = clean(b);
  if (x.join("") === y.join("")) return true;
  if (Math.min(x.length, y.length) < 40) return false;
  const grams = (v: string[]) =>
    new Set(v.slice(2).map((c, i) => v[i] + v[i + 1] + c));
  const l = grams(x),
    r = grams(y);
  let overlap = 0;
  for (const g of l) if (r.has(g)) overlap++;
  return 2 * overlap >= 0.8 * (l.size + r.size);
}

// The scheduled collector authenticates each author's X URL, account and
// source text. Jev screens commentary independently of the quoted parent.
const eligible = `select i.source_at,i.tweet_id,i.author_handle,i.content_hash,i.original_text,i.source_url,i.market_slugs,i.match_report,
 s.automation,s.configured_by,s.configured_at,(s.automation->>'dailyLimit')::int-(select count(*) from fortuna_inbox recent where recent.author_handle=s.handle and recent.automated_at>=date_trunc('day',now() at time zone 'UTC') at time zone 'UTC') as slots_left
 from fortuna_sources s join fortuna_inbox i on i.author_handle=s.handle
 join admin_accounts a on a.id=s.configured_by and a.status='active' and a."role" in ('admin','sadmin')
 where s.enabled and s.automation->>'mode' in ('draft','publish')
 and i.tweet_id=any($1::text[]) and i.source_at>s.configured_at and i.source_at<=now()
 and not i.dismissed and i.draft_id is null
 and i.decision in ('thesis','intel') and s.automation->>'category' in ('both',i.decision)
 and i.source_at>=now()-make_interval(hours=>(s.automation->>'maxAgeHours')::int)
 and i.automated_at is null
 and not exists(select 1 from curated_feed_posts cp where substring(cp.source_url from '/status/([0-9]+)')=i.tweet_id)`;
function openMatch(
  market: Awaited<ReturnType<typeof readCuratedMarket>>,
  slug: string,
) {
  return (
    market.availability === "open" &&
    market.slug === slug &&
    !!market.deadline &&
    +new Date(market.deadline) > Date.now()
  );
}
export async function automate(
  pool: Pool,
  observed: ObservedPosts,
  key: string,
  request = fetch,
  issues: string[] = [],
) {
  let drafted = 0,
    published = 0,
    failed = 0;
  if (!observed.size) return { drafted, published, failed };
  const notes = new Map<string, number>();
  const hold = (handle: string, why: string) => {
    const note = "@" + handle + ": " + why;
    notes.set(note, 1 + (notes.get(note) ?? 0));
  };
  const { rows } = await pool.query(
    "select * from (select eligible_lead.*,row_number() over(partition by author_handle order by source_at desc,tweet_id) as lead_rank from (" +
      eligible +
      ") eligible_lead) ranked order by lead_rank,source_at desc,tweet_id limit 90",
    [[...observed.keys()]],
  );
  const used = new Map<string, number>();
  let attempts = 0;
  for (const lead of rows) {
    const handle: string = lead.author_handle;
    const skip = (why: string) => hold(handle, why);
    try {
      const rule = automationSchema.parse(lead.automation);
      const proof = observed.get(lead.tweet_id);
      if (
        !proof ||
        proof.hash !== lead.content_hash ||
        proof.url !== lead.source_url ||
        proof.at !== +lead.source_at
      ) {
        skip("source changed");
        continue;
      }
      if (
        /^\s*(?:@|RT\s+@)/iu.test(lead.original_text) ||
        (proof.fromFeed &&
          /(?:…|\.{3})(?:\s+https?:\/\/\S+)?\s*$/u.test(lead.original_text))
      ) {
        skip("reply or incomplete source");
        continue;
      }
      const picks = lead.match_report?.picks;
      if (picks?.length !== 1 || picks[0]?.strength !== "exact") {
        skip("needs one exact market");
        continue;
      }
      const pick = picks[0];
      if (lead.market_slugs.some((s: string) => s !== pick.slug)) {
        skip("conflicting markets");
        continue;
      }
      if ((used.get(handle) ?? 0) >= Number(lead.slots_left)) {
        skip("daily limit reached");
        continue;
      }
      if (attempts >= 30) {
        skip("run limit reached");
        continue;
      }
      const matches = await pool.query(
        "select id from unified_markets where venue='polymarket' and slug=$1 limit 2",
        [pick.slug],
      );
      const marketId = matches.rows[0]?.id;
      if (
        matches.rows.length !== 1 ||
        fingerprint(marketId) !== pick.signature
      ) {
        skip("market changed");
        continue;
      }
      // Only a successful post consumes a daily slot. A closed market or
      // duplicate must not block a different eligible post from this author.
      const recent = await pool.query<{ original_text: string }>(
        `select i.original_text
 from fortuna_inbox i join curated_feed_posts cp on cp.id=i.draft_id
 where i.author_handle=$1 and cp.market_id=$2 and
 greatest(i.automated_at,cp.published_at)>=least(now()-interval '24 hours',$3::timestamptz)
 order by i.source_at desc limit 30`,
        [handle, marketId, lead.source_at],
      );
      if (
        recent.rows.some((r) =>
          sameFortunaStory(r.original_text, lead.original_text),
        )
      ) {
        skip("similar story already handled");
        continue;
      }
      if (!openMatch(await readCuratedMarket(pool, marketId), pick.slug)) {
        skip("market not open");
        continue;
      }
      attempts++;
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
      if (!copy) {
        skip("summary unavailable");
        continue;
      }
      const body = literalBody(copy);
      if (body.length > 4000) {
        skip("text too long");
        continue;
      }
      const outcome = await tx(pool, async (db) => {
        const current = (
          await db.query(eligible + " for update of s,i for share of a", [
            [lead.tweet_id],
          ])
        ).rows[0];
        if (
          !current ||
          Number(current.slots_left) <= 0 ||
          current.source_url !== proof.url ||
          +current.source_at !== proof.at ||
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
          return "changed";
        await activePolicy(db);
        const market = await readCuratedMarket(db, marketId);
        if (!openMatch(market, pick.slug)) return "closed";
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
              // A YES vote on "A vs B" does not identify a named winner.
              market.outcomes.map((label) => label.toLowerCase()).join(",") ===
                "yes,no" &&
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
      if (outcome === "publish" || outcome === "draft") {
        used.set(handle, (used.get(handle) ?? 0) + 1);
        if (outcome === "publish") published++;
        else drafted++;
      } else
        skip(
          outcome === "closed" ? "market not open" : "source or policy changed",
        );
    } catch {
      failed++;
    }
  }
  for (const [note, count] of notes)
    issues.push("Auto · " + note + (count > 1 ? " (" + count + ")" : ""));
  return { drafted, published, failed };
}
