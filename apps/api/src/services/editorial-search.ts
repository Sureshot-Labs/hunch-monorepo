import type { DbQuery } from "../db.js";
import { listedVenueSql } from "../lib/market-availability.js";

export type Contract = {
  id: string;
  slug: string;
  event_title: string;
  title: string;
  deadline: string | null;
  rules: string | null;
  venue: string;
  size_hint: number;
};
const stop = new Set(
  "the and his its her our you has how why new one who still honestly obviously results today yesterday tomorrow currently meanwhile during friends because these just after with what only will when what jan feb mar apr may jun jul aug sep oct nov dec january february march april june july august september october november december that these this about where which could would should after before because have more with from than only current today trader betting bet buys market position time price into based next year week they over under another them now polymarket yes for just still money much biggest right down prediction shares wallet latest first made holding stake since never whale bought sold like again going every your there last currently some news active here other back think around higher chance took been trading worth people their million after probability already each even open win make then average final also above below also against winnings".split(
    " ",
  ),
);
const alias: Record<string, string> = {
  btc: "bitcoin",
  eth: "ethereum",
  sol: "solana",
  xbt: "bitcoin",
};
function tokens(input: string) {
  return (
    input
      .replace(/https?:\/\/\S+/gi, " ")
      .replace(/(\d),(?=\d\d\d\b)/g, "$1")
      .replace(/\b(\d+(?:\.\d+)?)k\b/gi, (_, n) => String(Number(n) * 1000))
      .match(/[\p{L}\d]+/gu) ?? []
  );
}
function norm(raw: string) {
  const s = raw.toLowerCase();
  return Object.hasOwn(alias, s) ? alias[s] : s;
}
function keywords(input: string, automatic: boolean) {
  const words = tokens(input)
    .map((w, i) => ({
      word: norm(w),
      rank:
        (/^\p{Lu}/u.test(w) ? 4 : 0) +
        (/^\d{4,}$/.test(w) ? 2 : 0) +
        Math.min(w.length, 9) * 0.3 -
        i * 0.02,
    }))
    .filter(
      ({ word }) =>
        word.length <= 42 &&
        (!automatic || (!stop.has(word) && word.length >= 3)),
    );
  if (automatic) words.sort((a, b) => b.rank - a.rank);
  return [...new Set(words.map((w) => w.word))].slice(0, automatic ? 16 : 12);
}
const vector = (alias: "e" | "m") =>
  `(setweight(to_tsvector('english', coalesce(${alias}.title,'')),'A')||setweight(to_tsvector('english',coalesce(${alias}.category,'')),'B'))`;
// Use the existing active GIN indexes. Never ILIKE the entire historical catalog.
export const lookupSql = `with active_hits as materialized (
 (select m.id from unified_markets m where m.status='ACTIVE' and ${listedVenueSql("m")} and ${vector("m")} @@ websearch_to_tsquery('english',$1) order by m.volume_total desc nulls last limit 350)
 union all
 (select m.id from (select e.id from unified_events e where e.status='ACTIVE' and ${listedVenueSql("e")} and ${vector("e")} @@ websearch_to_tsquery('english',$1) order by e.volume_total desc nulls last limit 70) ev
 cross join lateral (select child.id from unified_markets child where child.event_id=ev.id and child.status='ACTIVE' limit 100) m limit 650)
 ),recent_events as materialized (
 select e.id,e.title from unified_events e where e.end_date between $2::timestamptz-interval '2 days' and $2::timestamptz+interval '1 day'
 and e.status<>'ACTIVE' and ${listedVenueSql("e")} order by e.end_date desc limit 2500
 ),hits as (
 select id from active_hits
 union select m.id from unified_markets m where m.venue='polymarket' and m.slug=any($3::text[])
 union select m.id from unified_markets m where m.id=$4 and ${listedVenueSql("m")}
 union select m.id from recent_events rec cross join lateral (select child.id from unified_markets child where child.event_id=rec.id limit 60) m
 where lower(rec.title) like any($6::text[]) and to_tsvector('english',rec.title) @@ websearch_to_tsquery('english',$1)
 )
 select m.id,m.title,m.slug,m.venue,e.title as event_title,coalesce(m.close_time,m.expiration_time)::text as deadline,
 greatest(m.volume_total,0)::float8 as size_hint
 from hits h join unified_markets m on m.id=h.id join unified_events e on e.id=m.event_id
 where (not $5::boolean or (m.venue='polymarket' and m.slug is not null))`;
export function queryArgs(
  input: string,
  at: string,
  hints: string[],
  automatic: boolean,
) {
  const words = keywords(input, automatic);
  const terms = automatic
    ? words.filter((w) => !/^\d+$/.test(w)).slice(0, 6)
    : words;
  return [
    terms.join(" OR ") || "zzznomatch",
    at,
    hints.slice(0, 12),
    /^(?:polymarket|kalshi|limitless):[a-z0-9._:-]+$/i.test(input.trim())
      ? input.trim()
      : "",
    automatic,
    terms.map((w) => "%" + w + "%"),
  ] as const;
}

export function rankCandidates(
  input: string,
  hints: string[],
  matches: Contract[],
  automatic: boolean,
) {
  const words = new Set(
    tokens(
      input.replace(
        /\b(Dec|Nov|Oct|Sep|Aug|Jul|Jun|Apr|Mar|Feb|Jan)\b/gi,
        (m) =>
          [
            "january",
            "february",
            "march",
            "april",
            "may",
            "june",
            "july",
            "august",
            "september",
            "october",
            "november",
            "december",
          ].find((month) => month.startsWith(m.toLowerCase())) ?? m,
      ),
    )
      .map(norm)
      .filter((w) => !stop.has(w) && (w.length > 2 || /^\d+$/.test(w))),
  );
  const ranked = matches.map((row) => {
    const slug = row.slug ?? "";
    const all = new Set(
      tokens(row.title + " " + row.event_title + " " + slug).map(norm),
    );
    const overlap = [...words].filter((w) => all.has(w));
    const anchors = overlap.filter((x) => !/^\d+$/.test(x));
    let score = overlap.reduce(
      (acc, w) =>
        acc +
        (/^(19|20)\d\d$/.test(w)
          ? 0.25
          : /^\d{4,}$/.test(w)
            ? 6
            : /^\d+$/.test(w)
              ? 1.5
              : w.length > 5
                ? 3
                : 2),
      0,
    );
    const level = row.title.match(/^[↓↑]\s*([\d,]+)/)?.[1]?.replaceAll(",", "");
    if (
      automatic &&
      level &&
      /\b\d{1,3}(?:[,.]\d+)?[kK]\b|\d,\d{3}\b/.test(input) &&
      !words.has(level)
    )
      score -= 10;
    const days = Array.from(
      input.matchAll(/\b(?:by|before|until|on)\s+([a-z]{3,9})\s+(\d{1,2})\b/gi),
      (m) => Date.parse(m[1] + " " + m[2] + ", 2000 UTC"),
    ).filter(Number.isFinite);
    if (automatic && row.deadline && days.length) {
      const close = new Date(row.deadline);
      close.setUTCFullYear(2000);
      if (
        !days.some(
          (d) =>
            Math.min(
              Math.abs(+close - d),
              Math.abs(+close + 366 * 86400000 - d),
            ) <
            2 * 86400000,
        )
      )
        score -= 7;
    }
    if (hints.includes(slug) && row.venue === "polymarket") score += 12;
    if (input === row.id || input === slug) score += 100;
    if (automatic && anchors.length > 0)
      score += Math.log10(1 + row.size_hint) * 0.45;
    if (!anchors.length && !hints.includes(slug) && automatic) score = 0;
    return { row, score };
  });
  return ranked
    .filter((x) => x.score > 0 || !automatic)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.row.size_hint - a.row.size_hint ||
        a.row.id.localeCompare(b.row.id),
    )
    .slice(0, automatic ? 10 : 12)
    .map((x) => x.row);
}

export const rulesSql =
  "select id,left(description,440) as rules from unified_markets where id=any($1::text[])";
export async function candidates(
  db: DbQuery,
  input: string,
  at: string,
  hints: string[],
  automatic: boolean,
) {
  const { rows } = await db.query<Contract>(lookupSql, [
    ...queryArgs(input, at, hints, automatic),
  ]);
  const best = rankCandidates(input, hints, rows, automatic);
  if (automatic && best.length) {
    const rules = await db.query<{ id: string; rules: string | null }>(
      rulesSql,
      [best.map((x) => x.id)],
    );
    for (const item of best)
      item.rules = rules.rows.find((r) => r.id === item.id)?.rules ?? null;
  }
  return best;
}
