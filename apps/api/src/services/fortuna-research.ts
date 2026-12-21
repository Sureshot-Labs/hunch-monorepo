import type { DbQuery } from "../db.js";
import { activePolicy, askJev } from "./fortuna-ai.js";
import { candidates } from "./editorial-search.js";
import { matchBody, choose } from "./editorial-match.js";
import { SocialError } from "./social-primitives.js";

export function mentions(text: string) {
  const names = new Set<string>();
  const clean = text.replace(/https?:\/\/\S+/gi, " ");
  for (const m of clean.matchAll(
    /(?:^|[\s(>:])(?:0x[\da-f]{40})(?![\p{L}\d_])/giu,
  ))
    names.add(m[0].slice(-42).toLowerCase());
  // An X @handle is not a Polymarket identity. Require explicit PM wallet attribution.
  for (const m of clean.matchAll(
    /(?:\b(?:wallet|polymarket trader|trader name)\s*:\s*|(?:^|\n)\s*>\s*(?=[a-z\d_.-]{3,32}:\s*[$€£]))([a-z\d_][a-z\d_.-]{2,31})(?![\p{L}\d_.-])/giu,
  )) {
    const token = m[1].toLowerCase().replace(/\.$/, "");
    if (
      !token.startsWith("0x") &&
      ![
        "yes",
        "no",
        "btc",
        "bitcoin",
        "unknown",
        "anonymous",
        "trader",
        "ethereum",
        "solana",
        "polymarket",
        "anon",
      ].includes(token)
    )
      names.add(token);
  }
  return [...names].slice(0, 120);
}
type Trader = { id: string; address: string; username: string | null };
export const traderSql = `select w.id,w.address,case when w.metadata#>>'{identityNames,polymarket,status}'='ok' then w.metadata#>>'{identityNames,polymarket,username}' end as username
 from wallets w where w.chain='polygon' and not w.is_system_flagged and (lower(w.address)=any($1::text[]) or lower(w.metadata#>>'{identityNames,polymarket,username}')=any($1::text[]))`;
export const evidenceSql = `select probe.pm_slug,probe.trader_id,probe.pick_side,snap.shares::float8 as quantity,snap.snapshot_at
 from jsonb_to_recordset($1::jsonb) as probe(trader_id uuid,pm_slug text,contract_id text,pick_side text)
 cross join lateral (
 select s.shares,s.snapshot_at from wallet_position_snapshots s where s.wallet_id=probe.trader_id and s.venue='polymarket' and s.market_id=probe.contract_id and s.outcome_side=probe.pick_side and s.snapshot_at<=$2 and s.snapshot_at>=$2::timestamptz-interval '7 days'
 order by s.snapshot_at desc limit 1
 ) snap where snap.shares>0`;

type Pick = { slug: string; strength: string };
type Evidence = {
  trader_id: string;
  pm_slug: string;
  pick_side: string;
  quantity: number;
  snapshot_at: Date;
};
export async function inspectTraders(
  db: DbQuery,
  people: Trader[],
  terms: string[],
  at: string,
  markets: { slug: string; id: string }[],
) {
  // A username alone is not evidence that the author owns a wallet. Only surface
  // exact, unambiguous addresses/names with a dated pre-post position on this contract.
  const ids = people
    .filter(
      (t) =>
        terms.includes(t.address.toLowerCase()) ||
        (t.username &&
          !/^0x/i.test(t.username) &&
          terms.includes(t.username.toLowerCase()) &&
          people.filter(
            (other) =>
              other.username?.toLowerCase() === t.username?.toLowerCase(),
          ).length === 1),
    )
    .slice(0, 24);
  if (!ids.length || !markets.length) return [];
  const probes = ids.flatMap((t) =>
    markets.flatMap((m) =>
      ["YES", "NO"].map((side) => ({
        trader_id: t.id,
        contract_id: m.id,
        pm_slug: m.slug,
        pick_side: side,
      })),
    ),
  );
  const { rows } = await db.query<Evidence>(evidenceSql, [
    JSON.stringify(probes),
    at,
  ]);
  return rows.flatMap((r) => {
    const trader = ids.find((t) => t.id === r.trader_id);
    if (!trader || !/^0x[0-9a-f]{40}$/i.test(trader.address)) return [];
    return [
      {
        address: trader.address,
        username: trader.username,
        slug: r.pm_slug,
        side: r.pick_side,
        shares: r.quantity,
        asOf: r.snapshot_at,
      },
    ];
  });
}

// Refresh legacy exact matches once, behind new posts. Never replace a
// concurrent report or revisit an attached/dismissed post.
const needsMatch = `(decision in ('intel','thesis','review') or (decision='skip' and from_feed and original_text not like '@%')) and (match_report is null or
 (match_report#>>'{picks,0,strength}'='exact'
 and not (match_report->'picks'->0 ? 'side')))`;

export async function linkApproved(
  db: DbQuery,
  key: string,
  request: typeof fetch = fetch,
  scope: { id?: string; handle?: string; legacy?: boolean } = {},
) {
  const batch = await db.query<{
    tweet_id: string;
    content_hash: string;
    source_at: Date;
    original_text: string;
    market_slugs: string[];
    decision: string;
  }>(
    `select tweet_id,content_hash,source_at,original_text,market_slugs,decision
 from fortuna_inbox where draft_id is null and not dismissed and ${needsMatch}
 and ($1::text is null or tweet_id=$1) and ($2::text is null or author_handle=$2)
 and (match_report is not null)=$3::boolean
 order by created_at,tweet_id limit case when $3 then 3 else 30 end`,
    [scope.id ?? null, scope.handle ?? null, !!scope.legacy],
  );
  if (!batch.rows.length) return;
  const handles = Array.from(
    new Set(
      batch.rows.flatMap((r) =>
        r.decision === "intel" ? mentions(r.original_text) : [],
      ),
    ),
  );
  const people = handles.length
    ? (await db.query<Trader>(traderSql, [handles])).rows
    : [];
  let badAnswer = false;
  for (const row of batch.rows) {
    const text = row.original_text,
      at = row.source_at.toISOString();
    const policy = await activePolicy(db);
    if (!policy.dayBudgetUsd) throw new SocialError("fortuna_budget", 409);
    const options = await candidates(db, text, at, row.market_slugs, true);
    const pool = options.filter(
      (c) => options.filter((x) => x.slug === c.slug).length === 1,
    );
    const input = { text, at, candidates: pool };
    let picks: Pick[] = [];
    if (pool.length) {
      const body = matchBody(input, policy.model);
      const count = Object.keys(body.questions).length;
      if (count) {
        const answers = await askJev(db, key, request, policy, body);
        const result = choose(input, count, answers);
        if (!result) {
          badAnswer = true;
          continue;
        }
        picks = result;
      }
    }
    const positions =
      row.decision === "intel"
        ? await inspectTraders(
            db,
            people,
            mentions(text),
            at,
            pool.filter((c) => picks.some((p) => c.slug === p.slug)),
          )
        : [];
    await db.query(
      `update fortuna_inbox set match_report=$3 where tweet_id=$1 and content_hash=$2 and not dismissed and draft_id is null and ${needsMatch}`,
      [
        row.tweet_id,
        row.content_hash,
        {
          picks: picks.map((p) => ({
            ...p,
            signature: fingerprint(
              pool.find((c) => c.slug === p.slug)?.id ?? "",
            ),
          })),
          positions,
          model: policy.model,
        },
      ],
    );
  }
  if (badAnswer) throw new SocialError("fortuna_ai_response", 502);
}
import { createHash } from "node:crypto";
export function fingerprint(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
