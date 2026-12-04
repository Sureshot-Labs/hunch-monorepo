import {
  moonDepthKey,
  moonTopRejection,
  MOON_MAX_ASK,
  MOON_MIN_ASK,
  parseMoonEvidence,
  type MoonEvidence,
} from "@hunch/shared";
import {
  IDEAS_MS,
  BOOK_MS,
  decisionSchema,
  type Idea,
} from "./moonshots-domain.js";
import { MOON_CATALYST_MIN_SCORE } from "./moonshots-catalyst.js";
export type Counts = Record<string, number>;
export type Repair = { price: string[]; depth: string[] };
export type Coverage = Repair & { counts: Counts };
export const sumCounts = (rows: Counts[]) => {
  const out: Counts = {};
  for (const row of rows)
    for (const [k, v] of Object.entries(row)) out[k] = (out[k] ?? 0) + v;
  return out;
};
type Reader = { mGet(keys: string[]): Promise<(string | null)[]> };
// Give editorial the first executable book immediately, independently of
// publication waiting for the refreshed books of OTHER, already-published cards.
export async function minuteEvidence<T>(
  read: () => Promise<T>,
  dispatch: (first: T) => void,
  publication: (first: T) => Promise<T>,
) {
  const first = await read();
  dispatch(first);
  return publication(first);
}
// Compare actual tops, not their displayed decimal formatting. A later one-sided
// observation also invalidates a positive proof. Batch lookup never calls the venue.
export function compatible(e: MoonEvidence, q: Idea["quote"]) {
  if (!q?.asOf || Date.parse(q.asOf) <= e.at) return true;
  const numeric = (p: string | null) => (p === null ? null : Number(p));
  return numeric(q.ask) === e.ask && numeric(q.bid) === e.bid;
}
export async function readDepth(
  reader: Reader,
  ideas: Idea[],
  now: number,
  age = BOOK_MS,
) {
  const out = new Map<string, MoonEvidence>(),
    ids = [
      ...new Set(
        ideas.flatMap((i) => i.card.selection.instrument?.tokenId ?? []),
      ),
    ];
  for (let n = 0; n < ids.length; n += 80) {
    const batch = ids.slice(n, n + 80),
      rows = await reader.mGet(batch.map(moonDepthKey));
    batch.forEach((id, j) => {
      const entry = parseMoonEvidence(rows[j], id, now, age);
      if (entry) out.set(id, entry);
    });
  }
  return out;
}
export function editorialBook(
  idea: Idea,
  books: Map<string, MoonEvidence>,
  now: number,
) {
  const e = books.get(idea.card.selection.instrument?.tokenId ?? "");
  if (!e || now - e.at >= BOOK_MS || !compatible(e, idea.quote))
    return "pending";
  return "liquidity" in e.result ? "ready" : "rejected";
}
export function urgentMoonTokens(
  ranked: Idea[],
  planned: Set<string>,
  books: Map<string, MoonEvidence>,
  now: number,
) {
  const urgent = new Set<string>();
  for (const idea of ranked) {
    const token = idea.card.selection.instrument?.tokenId;
    if (!token || !planned.has(token)) continue;
    const book = books.get(token);
    if (book && now - book.at < BOOK_MS / 2 && compatible(book, idea.quote))
      continue;
    urgent.add(token);
    if (urgent.size === 8) break;
  }
  return [...urgent];
}
export function classifyMoonSides(
  ideas: Idea[],
  proofs: Map<string, MoonEvidence>,
  now: number,
) {
  const qualified: Idea[] = [],
    byEvent: Record<string, Coverage> = {};
  for (const i of ideas) {
    const token = i.card.selection.instrument?.tokenId;
    if (!token) continue;
    const c = (byEvent[i.card.market.eventId] ??= {
        price: [],
        depth: [],
        counts: {},
      }),
      count = (k: string) => (c.counts[k] = (c.counts[k] ?? 0) + 1);
    count("screen_sides");
    const e = proofs.get(token),
      q = i.quote,
      ts = Date.parse(q?.asOf ?? "");
    const fresh = ts <= now && now - ts < BOOK_MS;
    const rejection = fresh ? moonTopRejection(q?.bid, q?.ask) : null;
    if (rejection && (!e || ts >= e.at)) {
      count("screen_" + rejection);
      continue;
    }
    if (
      e &&
      compatible(e, q) &&
      now - e.at < 2 * IDEAS_MS &&
      !("rejected" in e.result && e.result.rejected === "invalid_book")
    ) {
      count("screen_depth_checked");
      if ("liquidity" in e.result) {
        count("screen_qualified");
        qualified.push(i);
      } else count("screen_" + e.result.rejected);
      continue;
    }
    // Old prices affect only the order of repair, never eligibility.
    const cheap =
      Number(q?.ask) >= MOON_MIN_ASK && Number(q?.ask) <= MOON_MAX_ASK;
    if (fresh || cheap) {
      c.depth.push(token);
      count("screen_depth_pending");
    } else {
      c.price.push(token);
      count("screen_quote_pending");
    }
  }
  return { qualified, byEvent };
}
export type RepairCursor = {
  price?: string;
  depth?: string;
  live?: string;
  next?: "price" | "depth";
  liveTurn?: boolean;
};
function ring(list: string[], last = "") {
  const ids = [...new Set(list)].sort(),
    i = ids.findIndex((id) => id > last);
  return i < 1 ? ids : [...ids.slice(i), ...ids.slice(0, i)];
}
export function nextRepair(
  repair: Repair,
  last: RepairCursor,
  cap: number,
  shortlist: string[] = [],
) {
  const cursor = { ...last },
    seen = new Set<string>(),
    p = ring(repair.price, last.price),
    d = ring(repair.depth, last.depth),
    live = ring(shortlist, last.live);
  const reserved =
    p.length || d.length
      ? cap === 1
        ? last.liveTurn
          ? 1
          : 0
        : Math.ceil(cap / 2)
      : cap;
  for (const id of live.slice(0, reserved)) {
    seen.add(id);
    cursor.live = id;
  }
  let a = 0,
    b = 0;
  let kind = last.next ?? "depth";
  while (seen.size < cap && (a < p.length || b < d.length)) {
    if (a >= p.length) kind = "depth";
    else if (b >= d.length) kind = "price";
    const id = kind === "price" ? p[a++] : d[b++];
    seen.add(id);
    cursor[kind] = id;
    kind = kind === "price" ? "depth" : "price";
  }
  cursor.next = kind;
  cursor.liveTurn = !last.liveTurn;
  for (const id of live) {
    if (seen.size >= cap) break;
    seen.add(id);
    cursor.live = id;
  }
  return { tokens: [...seen], cursor };
}
/** A cached, exact-digest editorial skip is a completed decision, not a berth
 * in the 48-side shortlist. Missing/pending/error/expired keys never count. */
export async function screenLocal(
  reader: Reader,
  ideas: Idea[],
  now: number,
  prefix: string,
) {
  const todo: Idea[] = [],
    grounded: Idea[] = [],
    weak: Record<string, number> = {},
    skips: Record<string, number> = {};
  for (const idea of ideas) {
    const event = idea.card.market.eventId;
    if (idea.score < MOON_CATALYST_MIN_SCORE)
      weak[event] = (weak[event] ?? 0) + 1;
    else grounded.push(idea);
  }
  for (let n = 0; n < grounded.length; n += 80) {
    const batch = grounded.slice(n, n + 80),
      decisions = await reader.mGet(batch.map((i) => prefix + i.digest));
    batch.forEach((i, j) => {
      const raw = decisions[j];
      let skip = false;
      if (raw) {
        try {
          const d = decisionSchema.safeParse(JSON.parse(raw));
          skip = d.success && d.data.action === "skip";
        } catch {
          /* unresolved */
        }
      }
      if (!skip) {
        todo.push(i);
        return;
      }
      const id = i.card.market.eventId;
      skips[id] = (skips[id] ?? 0) + 1;
    });
  }
  const proofs = await readDepth(reader, todo, now, 2 * IDEAS_MS),
    x = classifyMoonSides(todo, proofs, now);
  for (const [id, n] of Object.entries(skips)) {
    const c = (x.byEvent[id] ??= { price: [], depth: [], counts: {} }).counts;
    c.screen_editorial_skip = n;
    c.screen_sides = (c.screen_sides ?? 0) + n;
  }
  for (const [id, n] of Object.entries(weak)) {
    const c = (x.byEvent[id] ??= { price: [], depth: [], counts: {} }).counts;
    c.screen_catalyst_weak = n;
    c.screen_sides = (c.screen_sides ?? 0) + n;
  }
  return x;
}
