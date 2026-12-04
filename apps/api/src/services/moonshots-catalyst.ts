import { createHash } from "node:crypto";
import type { Base, Fact, Idea } from "./moonshots-domain.js";
import { DAY, moonFactContentKey } from "./moonshots-domain.js";

// Scheduling heuristics, not publication rules. The model still judges the
// direction, expiry and causal link against the full, unmodified evidence.
const words = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
const generic = new Set(
  "a an and as at be before between by closing end for from how in is it market markets next no of on or the this to will with where what who which take place winner win yes above below than more less over under january february march april may june july august september october november december".split(
    " ",
  ),
);
const anchors = (s: string) =>
  new Set(
    words(s).filter(
      (w) =>
        !generic.has(w) && /\p{L}/u.test(w) && w.length >= 2 && !/^\d/.test(w),
    ),
  );
const actions =
  /\b(?:schedul\w*|announc\w*|negotiat\w*|meet(?:s|ing)?|talks|invit\w*|summit|rehears\w*|confirm\w*|postpon\w*|cancel\w*|resign\w*|endors\w*|fil(?:e[ds]?|ing)|launch\w*|unveil\w*|releas\w*|publish\w*|plans?|agrees?|agreed|acquir\w*|merger|approv\w*|reject\w*|rul(?:es|ed|ing)|list(?:ing|ed)|testif\w*|debates?|leads?|gain(?:s|ed)?)\b/i;
const beats = [
  /\b(?:election|nomine[es]|nomination|presidential|candidacy|polls?|polling|primar(?:y|ies)|debate)\b/i,
  /\b(?:talks|summit|delegations?|negotiations?|diplomacy|meeting|meet|envoys?|ceasefire)\b/i,
  /\b(?:IPO|initial public offering|to list|stock market listing)\b/i,
  /\b(?:acqui(?:re[ds]?|sition)|takeover|merger|buyout)\b/i,
];
/** Only shorthand within election coverage. Never infer a junior/senior's
 * identity from the family name. Suppress ambiguous surnames among siblings. */
export function candidateSurname(title: string) {
  const name = title.trim();
  return /^(?:\p{Lu}[\p{L}.'’-]*\s+){1,2}\p{Lu}[\p{L}'’-]{2,}$/u.test(name) &&
    !/\b(?:Jr|Sr|II|III)\.?$/i.test(name)
    ? words(name).at(-1)
    : undefined;
}
export function sharedSurnames(titles: string[]) {
  const seen = new Set<string>(),
    ambiguous = new Set<string>();
  for (const name of new Set(titles)) {
    const last = words(name.replace(/\s+(?:Jr|Sr|II|III)\.?$/i, "")).at(-1);
    if (last && seen.has(last)) ambiguous.add(last);
    if (last) seen.add(last);
  }
  return ambiguous;
}
const thematic = (s: string) =>
  s.replace(
    /\b(?:initial public offering|to list|stock market listing)\b/gi,
    " IPO ",
  );
// A migration announcement is a potential attention catalyst for factoring,
// not evidence of a factorization or of an attack on a Bitcoin address.
const QUANTUM_TRANSITION = "pqc-rsa-transition";
// Curated, exact venue event anchor for a known indirect relationship. A new
// article must still qualify on its own merits, and every sibling is screened.
export const MOON_BRIDGE_EVENTS: Readonly<Record<string, string>> = {
  [QUANTUM_TRANSITION]: "polymarket:1482030",
};
const rsaChallenge = /\brsa[-\s]?2048\b/i;
export function moonCatalystAnchor(text: string, isMarket: boolean) {
  if (isMarket)
    return rsaChallenge.test(text) &&
      /\b(?:factor\w*|challenge number)\b/i.test(text)
      ? [QUANTUM_TRANSITION]
      : [];
  return /\bpost[-\s]quantum cryptograph\w*\b/i.test(text) &&
    /\b(?:urge[sd]?|urging|accelerat\w*|advisory|mandat\w*|announc\w*)\b/i.test(
      text,
    ) &&
    /\b(?:migrat\w*|transition\w*|upgrad\w*|standards)\b/i.test(text)
    ? [QUANTUM_TRANSITION]
    : [];
}
export const MOON_CATALYST_MIN_SCORE = 60;
const namedCampaignAction =
  /\b(?:endorse\w*|launch\w*|enter\w*|drop(?:s|ped)? out|withdraw\w*|announc\w*|declar\w*|file[ds]?|lead(?:s|ing)?|gain(?:s|ed)?|surge\w*|polls? at|trails?)\b/i;
const broadPollRoundup =
  /\b(?:poll(?:ing)? averages?|poll(?:ing)? aggregates?|primary polls and candidates|poll(?:ing)? trackers?|(?:full|complete) list|list of (?:\w+ )?(?:candidates|contenders))\b/i;
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
export function rankMoonFacts(
  card: Pick<Base, "market" | "selection">,
  facts: Fact[],
  ambiguous: ReadonlySet<string> = new Set(),
) {
  const topic = anchors(thematic(card.market.eventTitle));
  const topics = beats.filter((b) => b.test(card.market.eventTitle));
  const nomination = /\b(?:nominee|nomination|primary)\b/i.test(
    card.market.eventTitle,
  );
  const surname = topics.includes(beats[0])
    ? candidateSurname(card.market.title)
    : undefined;
  const employer = anchors(
    /\b(?:join|return to)\s+(.+?)(?:\s+by\b|\?|$)/i.exec(
      card.market.eventTitle,
    )?.[1] ?? "",
  );
  const subject = [
    ...anchors(card.market.title + " " + card.selection.outcomeLabel),
  ].filter((w) => !topic.has(w));
  const canBridge = moonCatalystAnchor(card.market.eventTitle, true).length > 0;
  const ranked = facts
    .map((f) => {
      const parts = Array.from(sentences.segment(f.summary), (s) => s.segment);
      const bridge =
        canBridge &&
        moonCatalystAnchor(f.headline + " " + f.summary, false).length > 0;
      if (
        !canBridge &&
        /\bquantum\b.*\b(?:break\w*|crack\w*)\b.*\bbitcoin\b/i.test(
          card.market.eventTitle,
        ) &&
        moonCatalystAnchor(f.headline + " " + f.summary, false).length > 0 &&
        ![f.headline, ...parts].some(
          (part) =>
            /\b(?:bitcoin|BIP[-\s]?\d+)\b/i.test(part) &&
            /\b(?:demonstrat\w*|test(?:ed|ing)|implement\w*|deploy\w*|propos(?:e|ed|es|al))\b/i.test(
              part,
            ) &&
            /\b(?:private keys?|protocol|upgrade|benchmarks?|BIP[-\s]?\d+)\b/i.test(
              part,
            ),
        )
      )
        return { f, score: 0 };
      let score = bridge ? MOON_CATALYST_MIN_SCORE : 0;
      for (const [part, headline] of [
        [f.headline, true],
        ...parts.map((s) => [s, false] as const),
      ] as const) {
        const terms = new Set(words(thematic(part)));
        const n = [...topic].filter((w) => terms.has(w)).length;
        const m = subject.filter((w) => terms.has(w)).length;
        const exact = subject.length > 0 && m === subject.length;
        const beat = topics.some((b) => b.test(part));
        const short =
          surname &&
          !ambiguous.has(surname) &&
          terms.has(surname) &&
          beats[0].test(f.headline + " " + part);
        const context = beat || n > 0 || short;
        const linked = subject.length
          ? (exact || short) && context
          : n >= Math.min(2, Math.max(1, topic.size)) || (n > 0 && beat);
        const campaignGrounded =
          !nomination ||
          !subject.length ||
          !(broadPollRoundup.test(f.headline) || broadPollRoundup.test(part)) ||
          (namedCampaignAction.test(part) &&
            !/\b(?:among|list(?:ed|s)?|roundup|included|features?)\b/i.test(
              part,
            ));
        const calendarOnly =
          /\b(?:fed|fomc)\b/i.test(card.market.eventTitle) &&
          /\b(?:calendar|meeting schedule|decision dates)\b/i.test(
            f.headline,
          ) &&
          !/\b(?:expect\w*|signal\w*|weigh\w*|guidance|forecasts?|project\w*|lean\w*)\b/i.test(
            part,
          );
        const tier =
          linked &&
          (actions.test(part) ||
            (nomination && namedCampaignAction.test(part))) &&
          campaignGrounded &&
          !calendarOnly &&
          [...employer].every((w) => terms.has(w))
            ? 3
            : linked
              ? 2
              : m || n
                ? 1
                : 0;
        score = Math.max(
          score,
          tier * 20 +
            Math.min(m + n, 6) +
            (tier && headline ? 1 : 0) +
            (linked &&
            nomination &&
            /\b(?:nominee|nomination|primary|primaries)\b/i.test(
              f.headline + " " + part,
            )
              ? 3
              : 0),
        );
      }
      return { f, score };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.f.publishedAt.localeCompare(a.f.publishedAt) ||
        a.f.url.localeCompare(b.f.url),
    );
  // Keep the strongest lead first and retain fresh counterevidence for the model.
  const newest = [...ranked].sort((a, b) =>
    b.f.publishedAt.localeCompare(a.f.publishedAt),
  );
  return {
    score: ranked[0]?.score ?? 0,
    facts: [
      ...new Set(
        [...ranked.slice(0, 3), ...newest.slice(0, 2), ...ranked].map(
          (x) => x.f,
        ),
      ),
    ].slice(0, 5),
  };
}

// URL aliases must not spend twice; keep query parameters that identify a
// different article. Identical normalized copy also catches wire reprints on
// another domain, without merging different dispatches with the same headline.
export function leadKeys(idea: Pick<Idea, "facts">) {
  const f = idea.facts[0];
  if (!f) return [];
  const url = new URL(f.url);
  url.hash = "";
  url.hostname = url.hostname.replace(/^www\./, "");
  for (const key of [...url.searchParams.keys()])
    if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  return [
    "url:" + url.host + url.pathname.replace(/\/$/, "") + url.search,
    "content:" + moonFactContentKey(f),
  ];
}

const storyHash = (s: string) => createHash("sha256").update(s).digest("hex");
function storyQuantities(text: string) {
  const quantities = new Map<string, Set<string>>();
  const matches = text.matchAll(
    /([\p{Sc}])\s*(\d[\d,.]*(?:\s*(?:[kmbt]|million|billion|trillion)\b)?)|\b(\d(?:[\d,.]*\d)?)\s*(%|bps\b|basis points?\b)/giu,
  );
  for (const [, currency, amount, magnitude, unit] of matches) {
    const key = currency ?? (unit === "%" ? "%" : "bp");
    const value = (amount ?? magnitude)
      .replace(/[,\s]/g, "")
      .replace(/\.$/, "")
      .toLowerCase();
    const seen = quantities.get(key) ?? new Set<string>();
    seen.add(value);
    quantities.set(key, seen);
  }
  return quantities;
}
// Public news carries no universal story ID. Only merge reports of the same
// development; a shared politician, map node or market is not a story.
function storyFeatures(i: Pick<Idea, "facts">) {
  const f = i.facts[0],
    text = f.headline + " " + f.summary;
  const terms = new Set(
    words(text).filter((w) => !generic.has(w) && w.length > 2),
  );
  const numbers = new Set(text.match(/\b\d+(?:\.\d+)?%/g) ?? []);
  const quantities = storyQuantities(text);
  const headlineQuantities = storyQuantities(f.headline);
  const day = f.publishedAt.slice(0, 10);
  const raceYear = text
    .match(/\b20[2-9][0-9]\b/g)
    ?.find((y) => f.headline.includes(y));
  const roundup =
    !!raceYear &&
    /\b(primary|presidential|candidates)\b/i.test(text) &&
    /\b(averages?|aggregates?|updated? .*poll)\b/i.test(text) &&
    /\b(GOP|Dems|Democrat(?:ic|s)?|Republicans?)\b/i.test(text) &&
    !/\b(endorse\w*|declar(?:es|ed)|launch(?:es|ed)|debate|Emerson|Quinnipiac|YouGov)\b/i.test(
      f.headline,
    );
  const pollster =
    /\b(?:Emerson|Quinnipiac|YouGov|Ipsos|Gallup|Marist|Siena)\b/i
      .exec(text)?.[0]
      .toLowerCase();
  return {
    keys: leadKeys(i),
    day,
    at: Date.parse(f.publishedAt),
    headline: words(f.headline).join(" "),
    terms,
    numbers,
    quantities,
    headlineQuantities,
    roundup,
    raceYear,
    pollster,
  };
}
export function storiesFor(
  input: Pick<Idea, "digest" | "facts">[],
  groupSyndicationAcrossMidnight = false,
) {
  const ideas = [...input].sort((a, b) => a.digest.localeCompare(b.digest));
  const features = ideas.map(storyFeatures),
    parents = ideas.map((_, n) => n);
  const root = (n: number): number => {
    while (parents[n] !== n) {
      parents[n] = parents[parents[n]];
      n = parents[n];
    }
    return n;
  };
  const match = (
    f: ReturnType<typeof storyFeatures>,
    p: ReturnType<typeof storyFeatures>,
  ) => {
    const sameDay = f.day === p.day;
    if (
      !sameDay &&
      (!groupSyndicationAcrossMidnight ||
        f.headline !== p.headline ||
        Math.abs(f.at - p.at) > DAY)
    )
      return false;
    if (f.pollster !== p.pollster) return false;
    const overlap = [...f.terms].filter((w) => p.terms.has(w)).length;
    if (
      sameDay &&
      f.roundup &&
      p.roundup &&
      f.raceYear === p.raceYear &&
      overlap >= 6
    )
      return true;
    for (const [unit, amounts] of f.headlineQuantities) {
      const peer = p.headlineQuantities.get(unit);
      if (peer && amounts.values().next().value !== peer.values().next().value)
        return false;
    }
    for (const [unit, amounts] of f.quantities) {
      const peer = p.quantities.get(unit);
      if (peer && ![...amounts].some((value) => peer.has(value))) return false;
    }
    if (!sameDay)
      return (
        overlap >= 8 &&
        overlap / (p.terms.size + f.terms.size - overlap) >= 0.72
      );
    return (
      overlap >= 6 &&
      (overlap / (p.terms.size + f.terms.size - overlap) >= 0.55 ||
        (overlap >= 8 &&
          [...f.numbers].some((n) => p.numbers.has(n)) &&
          overlap / Math.max(f.terms.size, p.terms.size) >= 0.57))
    );
  };
  // Union all shared aliases in linear time before comparing distinct stories.
  const firstByKey = new Map<string, number>();
  for (let a = 0; a < ideas.length; a++)
    for (const key of features[a].keys) {
      const b = firstByKey.get(key);
      if (b === undefined) firstByKey.set(key, a);
      else parents[root(a)] = root(b);
    }
  const exact = new Map<number, number[]>();
  features.forEach((_, n) => {
    const k = root(n);
    const arr = exact.get(k) ?? [];
    arr.push(n);
    exact.set(k, arr);
  });
  const grouped: number[][] = [];
  for (const aliasSet of exact.values()) {
    // Prevent a vague third headline from bridging two different surveys.
    const peers = grouped.find((g) =>
      aliasSet.every((n) => g.every((m) => match(features[n], features[m]))),
    );
    if (peers) {
      parents[root(aliasSet[0])] = root(peers[0]);
      peers.push(...aliasSet);
    } else grouped.push([...aliasSet]);
  }
  const keys = new Map<number, string>();
  features.forEach((f, n) => {
    const group = root(n),
      key = storyHash(f.keys.join("|")),
      old = keys.get(group);
    if (!old || key < old) keys.set(group, key);
  });
  return new Map(
    ideas.map((i, n) => [i.digest, keys.get(root(n)) ?? i.digest]),
  );
}

export function priority(a: Idea, b: Idea) {
  return (
    Number(!!a.acceptanceUnknown) - Number(!!b.acceptanceUnknown) ||
    b.score - a.score ||
    b.facts[0].publishedAt.localeCompare(a.facts[0].publishedAt) ||
    a.digest.localeCompare(b.digest)
  );
}
// Representatives first, alternates kept: a missing book/reservation for the
// first side must not suppress a live sibling. Only an admitted call uses a lead.
export function modelOrder(ideas: Idea[]) {
  const seen = new Set<string>(),
    first: Idea[] = [],
    rest: Idea[] = [];
  for (const idea of [...ideas].sort(priority)) {
    const keys = leadKeys(idea);
    if (keys.some((k) => seen.has(k))) rest.push(idea);
    else {
      first.push(idea);
      for (const k of keys) seen.add(k);
    }
  }
  return [...first, ...rest];
}
export function diverseEditorialOrder(
  ideas: Idea[],
  storyOf: (idea: Idea) => string,
) {
  const stories = new Set<string>(),
    events = new Set<string>();
  const first: Idea[] = [],
    sameEvent: Idea[] = [],
    sameStory: Idea[] = [];
  for (const idea of modelOrder(ideas)) {
    const story = storyOf(idea),
      event = idea.card.market.eventId;
    if (stories.has(story)) sameStory.push(idea);
    else if (events.has(event)) sameEvent.push(idea);
    else {
      first.push(idea);
      events.add(event);
      stories.add(story);
    }
  }
  return [...first, ...sameEvent, ...sameStory];
}

export function editorialPass(ideas: Idea[]) {
  const sorted = [...ideas].sort(priority),
    used = new Set<string>();
  return {
    *candidates() {
      for (const i of sorted)
        if (!leadKeys(i).some((k) => used.has(k))) yield i;
    },
    admitted(i: Idea) {
      for (const key of leadKeys(i)) used.add(key);
    },
  };
}
