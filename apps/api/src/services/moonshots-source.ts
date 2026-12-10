import { evidenceDateIssue, pathDate } from "../lib/map-evidence-date.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import type { DiscoveryRepository } from "../repos/discovery.js";
import { iso, marketCard, type RawDiscoveryRow } from "./discovery-domain.js";
import { marketMapRunNodeEventsKey } from "./market-map.js";
import {
  extractEvidenceAnchors,
  extractTargetAnchors,
} from "./map-signal-market-match.js";
import {
  baseCard,
  cleanFacts,
  DAY,
  eligibleCard,
  factSchema,
  identity,
  ideaDigest,
  MOON_MIN_HORIZON_DAYS,
  type Fact,
  type Idea,
} from "./moonshots-domain.js";

import {
  modelOrder,
  MOON_BRIDGE_EVENTS,
  moonCatalystAnchor,
  priority,
  rankMoonFacts,
  sharedSurnames,
} from "./moonshots-catalyst.js";

// Notes bootstrap 14 days of event anchors. The raw map-search path below is not
// restricted to the single market picked by map-signals, or to published signals.
export const NOTES_SQL = `WITH recent_notes AS MATERIALIZED (
 SELECT n.id,n.model_meta->'evidence_refs' AS refs FROM ai_notes n
 WHERE n.note_type='signal' AND n.status='active' AND n.created_at >= $1::timestamptz
 AND n.producer_type='map_signals' ORDER BY n.created_at DESC LIMIT 2000)
 SELECT t.target_id AS event_id,n.refs FROM recent_notes n JOIN ai_note_targets t
 ON t.note_id=n.id AND t.target_kind='event' WHERE t.target_id LIKE 'polymarket:%'`;
// The same event end used by eligibleCard. Fence these few PK lookups before
// expanding active siblings; the nullable LEFT JOIN matches card hydration.
export const EVENT_MARKETS_SQL = `WITH eligible_events AS MATERIALIZED (
 SELECT wanted.event_id FROM unnest($1::text[]) wanted(event_id)
 LEFT JOIN unified_events e ON e.id=wanted.event_id
 WHERE e.end_date IS NULL OR e.end_date >= $2::timestamptz)
 SELECT m.id,m.event_id FROM eligible_events ev
 JOIN LATERAL (SELECT um.id,um.event_id FROM unified_markets um
 WHERE um.event_id=ev.event_id AND um.venue='polymarket' AND um.status='ACTIVE'
 AND um.resolved_outcome IS NULL AND um.expiration_time >= $2::timestamptz
 LIMIT 161) m ON true`;
export const LISTINGS_SQL = `WITH listing_page AS MATERIALIZED (
 SELECT m.id,m.event_id,m.venue,m.expiration_time,m.created_at_db FROM unified_markets m
 WHERE m.status='ACTIVE' AND (m.created_at_db,m.id)>($1::timestamptz,$2::text)
 ORDER BY m.created_at_db,m.id LIMIT 513)
 SELECT p.id,p.event_id,p.venue,p.expiration_time,p.created_at_db::text AS created_cursor,e.title
 FROM listing_page p LEFT JOIN unified_events e ON e.id=p.event_id ORDER BY p.created_at_db,p.id`;
export interface Sources {
  run: string;
  at: number;
  events: Map<string, Fact[]>;
  rawFacts: Fact[];
  missingNodes: number;
  searchGaps: number;
}
// Preserve unknown on otherwise eligible instruments for diagnostics/recovery; never a publish permit.
export function moonQuote(row: RawDiscoveryRow, asOf: string | null) {
  const price = (v: unknown) =>
    typeof v === "string" || typeof v === "number" ? String(v) : null;
  return { bid: price(row.best_bid), ask: price(row.best_ask), asOf };
}
export function moonCandidate(row: RawDiscoveryRow, now: number) {
  const card = marketCard(row, now, "");
  return card
    ? { card, acceptanceUnknown: row.pm_accepting_orders !== true }
    : null;
}
const searchCall = z.object({
  nodeId: z.string().optional(),
  statusCode: z.number(),
  parseStatus: z.string(),
  agentStatus: z.string().nullable().optional(),
});
type SearchCall = z.infer<typeof searchCall>;
export function mapSearchGaps(dryRun: boolean, calls: SearchCall[]) {
  if (dryRun || !calls.length) return 1;
  const complete = (c: SearchCall) =>
    c.statusCode >= 200 &&
    c.statusCode < 300 &&
    c.parseStatus === "valid" &&
    (c.agentStatus === "OK" || c.agentStatus === "NO_EVIDENCE");
  const successful = new Set(
    calls
      .filter(complete)
      .map((c) => c.nodeId)
      .filter(Boolean),
  );
  const failed = calls.filter(
    (c) => !complete(c) && (!c.nodeId || !successful.has(c.nodeId)),
  );
  return new Set(failed.map((c, i) => c.nodeId ?? String(i))).size;
}
/** Changed/news-added events cannot be certified by the previous pass. Keep the existing queue ahead of new work. */
export function resumeEvents(
  events: Map<string, Fact[]>,
  previous: { remaining: string[]; covered: Record<string, string> } | null,
  now: number,
) {
  const stamps: Record<string, string> = {};
  for (const [id, facts] of events)
    stamps[id] = createHash("sha256")
      .update(JSON.stringify(cleanFacts(facts, now)))
      .digest("hex");
  const covered: Record<string, string> = {};
  if (previous)
    for (const [id, stamp] of Object.entries(previous.covered))
      if (stamps[id] === stamp) covered[id] = stamp;
  const pending = new Set(
    (previous?.remaining ?? []).filter((id) => stamps[id] && !covered[id]),
  );
  for (const id of Object.keys(stamps).sort())
    if (!covered[id]) pending.add(id);
  return { remaining: [...pending], covered, stamps };
}
export type ListingState = {
  ts: string;
  id: string;
  matches: Record<string, Fact[]>;
};
export function carryMoonIdeas(
  prior: Idea[],
  previousStamps: Record<string, string>,
  stamps: Record<string, string>,
  resuming: boolean,
  pinned: Set<string>,
) {
  return prior.filter((i) => {
    const id = i.card.market.eventId;
    return (
      Boolean(stamps[id]) &&
      stamps[id] === previousStamps[id] &&
      (resuming || pinned.has(identity(i.card)))
    );
  });
}
interface MapReader {
  get(key: string): Promise<string | null>;
  mGet(keys: string[]): Promise<(string | null)[]>;
}
function asFact(x: Record<string, unknown> | null, now: number): Fact[] {
  if (!x || typeof x !== "object") return [];
  if (x.confirmation !== "confirmed") return [];
  const p = x.publishedAt ?? x.published_at,
    ms = typeof p === "string" ? Date.parse(p) : NaN;
  if (!Number.isFinite(ms) || ms > now || ms <= now - 14 * DAY) return [];
  const f = factSchema.safeParse({
    url: x.sourceUrl ?? x.source_url,
    headline: x.headline,
    summary: typeof x.summary === "string" ? x.summary.slice(0, 750) : "",
    publishedAt: new Date(ms).toISOString(),
  });
  return f.success &&
    !evidenceDateIssue(
      {
        ...f.data,
        sourceUrl: f.data.url,
        providerPublishedAt:
          typeof x.providerPublishedAt === "string"
            ? x.providerPublishedAt
            : null,
      },
      now,
    )
    ? cleanFacts([f.data], now)
    : [];
}
const evidence = z.record(z.string(), z.unknown());
function add(map: Map<string, Fact[]>, id: unknown, fs: Fact[]) {
  if (typeof id === "string" && /^polymarket:\d+$/.test(id) && fs.length)
    map.set(id, [...(map.get(id) ?? []), ...fs]);
}
export async function trendSources(
  redis: MapReader,
  repo: Pick<DiscoveryRepository, "query">,
  now: number,
): Promise<Sources> {
  const run = await redis.get("ai:map_search:v1:latest");
  if (!run) throw Error("map_unavailable");
  const raw = await redis.get("ai:map_search:v1:run:" + run + ":artifact");
  if (!raw) throw Error("map_unavailable");
  const a = z
    .object({
      run: z.object({ runId: z.string() }),
      generatedAt: z.string(),
      evidence: z.array(evidence),
      config: z.object({ dryRun: z.boolean() }),
      calls: z.array(searchCall).optional(),
    })
    .parse(JSON.parse(raw));
  const at = Date.parse(a.generatedAt);
  if (
    a.run.runId !== run ||
    !Number.isFinite(at) ||
    at > now + 5000 ||
    at < now - DAY
  )
    throw Error("map_outdated");
  const events = new Map<string, Fact[]>(),
    nodes = new Map<string, Fact[]>(),
    all: Fact[] = [];
  const searchGaps = mapSearchGaps(a.config.dryRun, a.calls ?? []);
  // A note is a secondary reference. Never let it resurrect a rejected
  // source or override a correction in the live article.
  const current = new Map<string, Fact[]>();
  for (const x of a.config.dryRun ? [] : a.evidence) {
    const fs = asFact(x, now);
    if (typeof x.sourceUrl === "string")
      current.set(x.sourceUrl.split("#")[0], fs);
    if (!fs.length) continue;
    const n = x.assignedNodeId ?? x.nodeId;
    if (typeof n !== "string") continue;
    nodes.set(n, [...(nodes.get(n) ?? []), ...fs]);
    all.push(...fs);
  }
  const ids = [...nodes.keys()];
  let missingNodes = 0;
  for (let pos = 0; pos < ids.length; pos += 16) {
    const chunk = ids.slice(pos, pos + 16),
      values = await redis.mGet(
        chunk.map((n) => marketMapRunNodeEventsKey(run, n)),
      );
    values.forEach((v, i) => {
      if (!v) {
        missingNodes++;
        return;
      }
      for (const e of z
        .array(z.object({ eventId: z.string() }))
        .parse(JSON.parse(v)))
        add(events, e.eventId, nodes.get(chunk[i]) ?? []);
    });
  }
  for (const n of await repo.query(
    NOTES_SQL,
    [new Date(now - 14 * DAY).toISOString()],
    2500,
  )) {
    if (!Array.isArray(n.refs)) continue;
    const facts = n.refs.flatMap((x) => {
      if (x?.confirmation !== "confirmed" || typeof x.source_url !== "string")
        return [];
      const live = current.get(x.source_url.split("#")[0]);
      if (live) return live;
      // Legacy notes had no summary or provider timestamp. An undated
      // URL alone cannot establish that the model got the edition right.
      if (
        !(typeof x.summary === "string" && x.summary.trim()) &&
        pathDate(x.source_url) === null
      )
        return [];
      return asFact(x, now);
    });
    all.push(...facts);
    add(events, n.event_id, facts);
  }
  // Existing listings must see new linked facts even if the listing cursor
  // has already moved past them. Limit to confirmed evidence and exact IDs.
  const rawFacts = cleanFacts(all, now);
  for (const fact of rawFacts)
    for (const anchor of moonCatalystAnchor(
      fact.headline + " " + fact.summary,
      false,
    ))
      add(events, MOON_BRIDGE_EVENTS[anchor], [fact]);
  for (const [id, fs] of events) events.set(id, cleanFacts(fs, now));
  return {
    run,
    at,
    events,
    rawFacts,
    missingNodes,
    searchGaps,
  };
}
export async function listingEdges(
  repo: Pick<DiscoveryRepository, "query">,
  src: Sources,
  prior: ListingState | null,
  now: number,
) {
  const byAnchor = new Map<string, Fact[]>();
  for (const f of src.rawFacts)
    for (const a of [
      ...extractEvidenceAnchors(f.headline),
      ...moonCatalystAnchor(f.headline + " " + f.summary, false),
    ]) {
      const list = byAnchor.get(a);
      if (list) list.push(f);
      else byAnchor.set(a, [f]);
    }
  const matches: Record<string, Fact[]> = {};
  const factKey = (f: Fact) =>
    JSON.stringify([f.url, f.headline, f.summary, f.publishedAt]);
  const confirmed = new Set(src.rawFacts.map(factKey));
  for (const [id, fs] of Object.entries(prior?.matches ?? {})) {
    // The cursor may outlive a retraction or a correction in the live sources.
    const active = cleanFacts(
      fs.filter((f) => confirmed.has(factKey(f))),
      now,
    );
    if (active.length) matches[id] = active;
  }
  let ts = prior?.ts ?? new Date(now - 6 * 3600000).toISOString(),
    id = prior?.id ?? "";
  // Persist the precise DB timestamp, not a millisecond-rounded JS Date.
  let hasMore = false;
  for (let page = 0; page < 4; page++) {
    const result = await repo.query(LISTINGS_SQL, [ts, id], 1500);
    hasMore = result.length > 512;
    const rows = result.slice(0, 512);
    const titles = new Map<string, string>();
    for (const m of rows)
      if (
        m.venue === "polymarket" &&
        m.title &&
        Date.parse(iso(m.expiration_time) ?? "") >=
          now + MOON_MIN_HORIZON_DAYS * DAY
      )
        titles.set(String(m.event_id), String(m.title));
    for (const [eid, title] of titles) {
      const fs = [
        ...extractTargetAnchors(title),
        ...moonCatalystAnchor(title, true),
      ].flatMap((a) => byAnchor.get(a) ?? []);
      if (fs.length)
        matches[eid] = cleanFacts([...(matches[eid] ?? []), ...fs], now).slice(
          0,
          5,
        );
    }
    const last = rows.at(-1);
    if (last) {
      ts = String(last.created_cursor);
      id = String(last.id);
    }
    if (!hasMore) break;
  }
  for (const [eid, fs] of Object.entries(matches)) add(src.events, eid, fs);
  return { ts, id, matches, hasMore };
}
export async function ideasForEvents(
  repo: Pick<DiscoveryRepository, "query" | "marketCards">,
  src: Sources,
  ids: string[],
  now: number,
  signal?: AbortSignal,
) {
  const drafts: Pick<Idea, "card" | "acceptanceUnknown" | "quote">[] = [];
  const cardsByEvent = new Map<string, Set<string>>();
  for (let i = 0; i < ids.length; i += 32) {
    signal?.throwIfAborted();
    const page = await repo.query(
      EVENT_MARKETS_SQL,
      [
        ids.slice(i, i + 32),
        new Date(now + MOON_MIN_HORIZON_DAYS * DAY).toISOString(),
      ],
      2000,
    );
    const size = new Map<unknown, number>();
    for (const m of page) size.set(m.event_id, (size.get(m.event_id) ?? 0) + 1);
    const markets = page.filter((m) => (size.get(m.event_id) ?? 0) <= 160);
    for (let j = 0; j < markets.length; j += 100) {
      signal?.throwIfAborted();
      const rows = await repo.marketCards(
        markets.slice(j, j + 100).map((m) => String(m.id)),
      );
      for (const row of rows) {
        const candidate = moonCandidate(row, now),
          c = candidate?.card;
        if (!c || !eligibleCard(c, now)) continue;
        const names = cardsByEvent.get(c.market.eventId) ?? new Set<string>();
        names.add(c.market.title);
        cardsByEvent.set(c.market.eventId, names);
        const card = baseCard.parse(c);
        drafts.push({
          card,
          acceptanceUnknown: candidate?.acceptanceUnknown,
          quote: moonQuote(row, c.quote.asOf),
        });
      }
    }
  }
  const contexts = new Map(
    [...cardsByEvent].map(([id, titles]) => [
      id,
      {
        ambiguous: sharedSurnames([...titles]),
        facts: cleanFacts(src.events.get(id) ?? [], now),
      },
    ]),
  );
  return drafts.flatMap((i) => {
    const context = contexts.get(i.card.market.eventId);
    if (!context) throw Error("missing_event_news_context"); // retry the batch, never drop its progress
    const ranked = rankMoonFacts(i.card, context.facts, context.ambiguous);
    return ranked.facts.length
      ? [{ ...i, ...ranked, digest: ideaDigest(i.card, ranked.facts) }]
      : [];
  });
}
export function selectIdeas(
  ideas: Idea[],
  rotation: number,
  pinned: Set<string>,
) {
  const seen = new Set<string>();
  const unique = [...ideas].sort(priority).filter((i) => {
    const id = identity(i.card);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const head = [
    ...new Set([
      ...unique.filter((i) => pinned.has(identity(i.card))).slice(0, 12),
      ...modelOrder(unique.filter((i) => !i.acceptanceUnknown)).slice(0, 24),
    ]),
  ];
  const ticket = (i: Idea) =>
    createHash("sha256")
      .update(rotation + ":" + i.digest)
      .digest("hex");
  const tail = unique
    .filter((i) => !head.includes(i))
    .map((i) => ({ i, t: ticket(i) }))
    .sort(
      (a, b) =>
        Number(!!a.i.acceptanceUnknown) - Number(!!b.i.acceptanceUnknown) ||
        a.t.localeCompare(b.t),
    );
  return [...head, ...tail.map((x) => x.i)].slice(0, 48);
}
