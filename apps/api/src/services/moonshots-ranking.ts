import { createHash } from "node:crypto";
import type { Base, Fact, Idea } from "./moonshots-domain.js";
import { DAY, identity } from "./moonshots-domain.js";
import {
  candidateSurname,
  diverseEditorialOrder,
  leadKeys,
  priority,
  sharedSurnames,
  storiesFor,
} from "./moonshots-catalyst.js";

type FactScope = Fact & {
  key: string;
  tier?: string;
  searchFocus?: { marketId: string; side: "YES" | "NO" };
  eventScope?: ReadonlySet<string>;
};
const grammar = new Set(
  "a an and are as at be before by can do does for from had has have in into is it no of on or that the their there they this to up was were what when where which who will with would yes".split(
    " ",
  ),
);

const rawTokens = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/(?<=\d),(?=\d{3}(?!\d))/g, "")
    .match(/\p{L}[\p{L}\p{N}]*|\d+(?:\.\d+)?(?:[bmk]|%)?/giu) ?? [];
const tokens = (s: string) =>
  rawTokens(s)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length > 1 && !grammar.has(w));
const quantity = (token: string) => /^\d/.test(token);
const quantityScaffolding = new Set(
  "above after average before below between cap close closing date day days exactly exceed exceeded exceeds fewer first greater highest index last launch least less lower lowest market median minimum more month months most next one only open over price ratio reach reached reaches second threshold under valuation value week weeks within year years january february march april may june july august september october november december".split(
    " ",
  ),
);
const identityWords = (s: string) =>
  rawTokens(s).flatMap((raw) => {
    const word = raw.toLowerCase();
    if (
      word.length <= 1 ||
      grammar.has(word) ||
      quantityScaffolding.has(word) ||
      quantity(word)
    )
      return [];
    // Mixed-case names and alphanumeric model IDs carry more scope than
    // capitalized measurement acronyms or formatting words such as Above.
    const strength = /\d/u.test(raw)
      ? 2
      : /\p{Lu}/u.test(raw) && /\p{Ll}/u.test(raw)
        ? 1
        : 0;
    return [{ word, strength }];
  });
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

const marketVerdict =
  "(?:this|the) (?:market|contract) (?:will )?resolves? (?:to |as )?";
const binaryVerdict = "[\"“‘']?(?:yes|no)[\"”’']?";
const afterVerdict = new RegExp(
  "^" + marketVerdict + binaryVerdict + " (?:if|when),? (.*)",
  "iu",
);
const beforeVerdict = new RegExp(
  "^(?:if|when) (.*?),? " + marketVerdict + binaryVerdict + "(?=[\\s.;,]|$)",
  "iu",
);
const namedVerdict = new RegExp("^" + marketVerdict + "(.+)", "iu");
const bareVerdict = new RegExp("^" + binaryVerdict + "(?=[\\s.;,]|$)", "iu");
const qualifier =
  /^(?:only\b|to qualify\b|for the purposes? of this (?:market|contract)\b)/iu;
const exclusion = /\b(?:do|does|will|would|shall) not (?:qualify|count)\b/iu;
function moonOperativeRule(rules: string) {
  // Unknown wording retains its semantic rank; a news preface is not a rule.
  const parts = Array.from(
    sentences.segment(rules.slice(0, 2400).replace(/\s+/gu, " ")),
    ({ segment }) => segment.split(/;\s+/u).map((text) => text.trim()),
  ).flat();
  for (const [i, part] of parts.entries()) {
    const named = namedVerdict.exec(part)?.[1];
    const predicate =
      afterVerdict.exec(part)?.[1] ??
      beforeVerdict.exec(part)?.[1] ??
      (named && !bareVerdict.test(named) ? named : null);
    if (predicate) {
      const details = parts.slice(i + 1, i + 5);
      return {
        predicate: predicate.split(/\botherwise\b/i)[0],
        qualifications: details
          .filter((text) => qualifier.test(text) && !exclusion.test(text))
          .join(" "),
        exclusions: details.filter((text) => exclusion.test(text)).join(" "),
      };
    }
  }
  return null;
}
const dateMonths = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
function ruleDates(s: string) {
  const named = Array.from(
    s.matchAll(
      /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? (\d{1,2})(?:st|nd|rd|th)?\b(?:,? (20\d\d))?/giu,
    ),
    ([, month, day, year]) => ({
      month: dateMonths.indexOf(month.slice(0, 3).toLowerCase()) + 1,
      day: Number(day),
      year,
    }),
  );
  return named.concat(
    Array.from(
      s.matchAll(/\b(20\d\d)-(\d\d)-(\d\d)\b/gu),
      ([, year, month, day]) => ({
        month: Number(month),
        day: Number(day),
        year,
      }),
    ),
  );
}
const ruleScaffolding = new Set(
  "according condition contract covered criterion criteria listed otherwise primary qualify qualifies qualifying reporting resolution resolves source specified timeframe within".split(
    " ",
  ),
);
const ruleTerm = (s: string) =>
  s.length >= 6
    ? s.replace(/(?:tion(?:s)?|ment(?:s)?|ings?|ed|es|s)$/u, "")
    : s;
const ruleTerms = (s: string) =>
  new Set(
    tokens(s)
      .filter((w) => !ruleScaffolding.has(w) && !quantityScaffolding.has(w))
      .filter((w) => !/^20\d\d$/u.test(w))
      .map(ruleTerm),
  );
const ruleYears = (s: string) => new Set(s.match(/\b20\d\d\b/gu) ?? []);
const ruleFactPart = (s: string) => ({
  terms: ruleTerms(s),
  dates: ruleDates(s),
  years: ruleYears(s),
});

// Match the operative condition, not the boilerplate about settlement sources
// or the background paragraph before it. This is a soft retrieval signal, not
// an inference of YES/NO: Jev still applies the full rules to the exact side.
export function moonRerouteRuleRanker(fact: Fact) {
  const parts = [
    ruleFactPart(fact.headline),
    ...Array.from(sentences.segment(fact.summary), ({ segment }) =>
      ruleFactPart(segment),
    ),
  ];
  const scores = new Map<string, number>();
  return (rules: string) => {
    const saved = scores.get(rules);
    if (saved !== undefined) return saved;
    const rule = moonOperativeRule(rules);
    if (!rule) {
      scores.set(rules, 0);
      return 0;
    }
    const terms = ruleTerms(rule.predicate);
    const text = rule.predicate + " " + rule.qualifications;
    const dates = ruleDates(text);
    const years = ruleYears(text);
    // Take names from the contract as well as ordinary tokens from the news.
    // Title case, all caps and honorifics in an article must not let one
    // person masquerade as two independent matches for the same activity.
    const namesInRule = Array.from(
      rule.predicate.matchAll(
        /\b(?:\p{Lu}{2,} )?\p{Lu}[\p{Ll}\p{M}]+(?: \p{Lu}[\p{Ll}\p{M}]+)+\b|\b\p{Lu}{2,}(?: \p{Lu}{2,})+\b/gu,
      ),
      ([name]) => ruleTerms(name),
    );
    const extra = [...ruleTerms(rule.qualifications)].filter(
      (w) => !terms.has(w) && !quantity(w),
    );
    const exclusionTerms = [...ruleTerms(rule.exclusions)].filter(
      (w) => terms.has(w) && !quantity(w),
    );
    let best = 0;
    for (const { terms: part, dates: factDates, years: factYears } of parts) {
      if (!part.size || !terms.size) continue;
      let subjects = 0,
        numbers = 0;
      for (const term of part) {
        if (!terms.has(term)) continue;
        if (quantity(term)) numbers++;
        else subjects++;
      }
      const names = new Set<string>();
      for (const phrase of namesInRule) {
        const shared = [...phrase].filter((w) => part.has(w) && !names.has(w));
        if (shared.length < 2) continue;
        subjects -= shared.length - 1;
        for (const w of shared) names.add(w);
      }
      // A shared number or a single recurring name isn't a contract match.
      if (subjects < 2) continue;
      const dateMatch = factDates.some((a) =>
        dates.some(
          (b) =>
            a.month === b.month &&
            a.day === b.day &&
            (!a.year || !b.year || a.year === b.year),
        ),
      );
      const yearMatch =
        factDates.length === 0 &&
        factYears.size === 1 &&
        years.size === 1 &&
        years.has([...factYears][0]);
      const qualificationWeight = extra.length
        ? 0.75 + (0.25 * extra.filter((w) => part.has(w)).length) / extra.length
        : 1;
      const exclusionWeight = exclusionTerms.some((w) => part.has(w)) ? 0.7 : 1;
      best = Math.max(
        best,
        qualificationWeight *
          exclusionWeight *
          ((subjects + Math.min(numbers, 1) * 0.4) /
            Math.sqrt(part.size * terms.size) +
            (dateMatch ? 0.12 : yearMatch ? 0.06 : 0)),
      );
    }
    scores.set(rules, best);
    return best;
  };
}

// Cosine proposes neighbours. The ranking prefers evidence about the exact
// contract over broad topic similarity without a domain/entity allowlist.
export function moonFactRanker(news: FactScope[]) {
  const frequency = new Map<string, number>();
  const documents = new Map(
    news.map((f) => {
      const headline = tokens(f.headline);
      const parts = [
        headline,
        ...Array.from(sentences.segment(f.summary), (s) => tokens(s.segment)),
      ].filter((part) => part.length);
      const all = new Set(parts.flat());
      for (const w of all) frequency.set(w, (frequency.get(w) ?? 0) + 1);
      return [
        f.key,
        {
          headline: new Set(headline),
          parts: parts.map((part) => ({
            terms: new Set(part),
            phrase: ` ${part.join(" ")} `,
          })),
        },
      ];
    }),
  );
  const weight = (w: string) =>
    1 + Math.log1p(news.length / (1 + (frequency.get(w) ?? 0)));
  const prepare = (market: Base["market"]) => {
    const family = new Set(tokens(market.eventTitle));
    const title = tokens(market.title);
    const discriminators = [...new Set(title.filter((w) => !family.has(w)))];
    const total = [...new Set([...family, ...title])];
    const weighted = (qs: Iterable<string>) => {
      const entries = Array.from(
        qs,
        (w) => [w, weight(w), quantity(w)] as const,
      );
      const maximum = entries.reduce((sum, [, w]) => sum + w, 0);
      return (terms: Set<string>, quantityStrength = 1) =>
        maximum
          ? entries.reduce(
              (sum, [w, n, numeric]) =>
                sum + (terms.has(w) ? n * (numeric ? quantityStrength : 1) : 0),
              0,
            ) / maximum
          : 0;
    };
    const wholeMatch = weighted(total),
      familyMatch = weighted(family),
      subjectMatch = weighted(discriminators);
    const titleScope = identityWords(market.title).filter(
      (term) => term.strength && !family.has(term.word),
    );
    const scope = titleScope.length
      ? titleScope
      : identityWords(market.eventTitle + " " + market.title);
    const strongest = scope.reduce(
      (best, term) => Math.max(best, term.strength),
      0,
    );
    const anchorMatch = weighted(
      new Set(
        scope
          .filter((term) => term.strength === strongest)
          .map((term) => term.word),
      ),
    );
    const namedPhrase =
      discriminators.length >= 2 && discriminators.length <= 6
        ? ` ${discriminators.join(" ")} `
        : null;
    return {
      wholeMatch,
      familyMatch,
      subjectMatch,
      anchorMatch,
      namedPhrase,
      phraseContainsQuantity: discriminators.some(quantity),
      family,
    };
  };
  const prepared = new WeakMap<Base["market"], ReturnType<typeof prepare>>();
  const sideTerms = new WeakMap<Base["selection"], string[]>();
  return (card: Base, fact: FactScope, cosine: number) => {
    const doc = documents.get(fact.key);
    if (!doc) return { score: cosine * 0.42, specificity: 0 };
    const market = card.market;
    let m = prepared.get(market);
    if (!m) {
      m = prepare(market);
      prepared.set(market, m);
    }
    const {
      wholeMatch,
      familyMatch,
      subjectMatch,
      anchorMatch,
      namedPhrase,
      phraseContainsQuantity,
      family,
    } = m;
    let side = sideTerms.get(card.selection);
    if (!side) {
      const shared = new Set([...family, ...tokens(market.title)]);
      side = [...new Set(tokens(card.selection.outcomeLabel))].filter(
        (w) => !shared.has(w),
      );
      sideTerms.set(card.selection, side);
    }
    // Don't assemble a supposed exact match out of separate sections of a
    // roundup. Real paraphrases can still enter on cosine and event scope.
    const specificity = doc.parts.reduce((best, part, index) => {
      // Matching only a dollar amount or a year is not evidence that this
      // sentence concerns the instrument. Keep the semantic lane unchanged.
      const quantityStrength = Math.min(1, anchorMatch(part.terms) * 2) ** 2;
      const namedSubject = subjectMatch(part.terms, 0);
      const matchedQuantity =
        subjectMatch(part.terms, quantityStrength) - namedSubject;
      const scope = family.size
        ? familyMatch(part.terms, quantityStrength)
        : wholeMatch(part.terms, quantityStrength);
      const contextWeight = 0.2 + 0.8 * Math.min(1, scope * 2);
      const exact = namedPhrase !== null && part.phrase.includes(namedPhrase);
      const label = side.length
        ? side.reduce(
            (sum, w) =>
              sum +
              (part.terms.has(w) ? (quantity(w) ? quantityStrength : 1) : 0),
            0,
          ) / side.length
        : 0;
      const match =
        wholeMatch(part.terms, quantityStrength) * 0.52 +
        (namedSubject * 0.34 + label * 0.24) * contextWeight +
        // An anchored number need not be accompanied by every generic phrase
        // from the contract ("one day after launch", "average rental price").
        matchedQuantity * 0.34 +
        Number(exact) *
          0.18 *
          (phraseContainsQuantity ? quantityStrength : contextWeight);
      return Math.max(best, match * (index ? 0.92 : 1));
    }, 0);
    const scope = Number(fact.eventScope?.has(market.eventId) ?? false);
    const source = Number(fact.tier === "official" || fact.tier === "wire");
    // A named subject in the headline is stronger than an incidental mention
    // in the body of a competitor's story. Do not require the name for the
    // semantic alternative, or boost generic all-caps words as named subjects.
    const headlineSubject = anchorMatch(doc.headline);
    return {
      score:
        cosine * 0.42 +
        specificity * 0.62 +
        headlineSubject * 0.14 +
        scope * 0.055 +
        source * 0.02,
      specificity,
    };
  };
}

// A reprint must not occupy another slot for the same instrument. Different
// facts about that instrument, or the same fact for other sides, can survive.
export function moonNewsStories(news: FactScope[]) {
  return storiesFor(news.map((f) => ({ digest: f.key, facts: [f] })));
}

// Two distinct stories on the same subject are a reason to investigate,
// never a second citation, a prediction or a reason to skip Jev. Only
// compare the few shortlisted articles per exact instrument.
export function moonResearchPriority(
  ideas: Idea[],
  flow: ReadonlySet<string>,
  now: number,
  corroborated: ReadonlySet<string>,
  sides: readonly { card: Base }[] = ideas,
) {
  const grouped = new Map<string, Idea[]>();
  const activity = new Set<string>();
  const trends = new Set<string>();
  const trendPairs = new Set<string>();
  const titles = new Map<string, Set<string>>();
  for (const { card } of sides) {
    if (flow.has(card.market.marketId + "/" + card.selection.side)) {
      activity.add(identity(card));
      if (!titles.has(card.market.eventId))
        titles.set(card.market.eventId, new Set());
    }
  }
  for (const { card } of sides) {
    const siblings = titles.get(card.market.eventId);
    if (!siblings) continue;
    siblings.add(card.market.title);
    siblings.add(card.selection.outcomeLabel);
  }
  for (const i of ideas) {
    const side = identity(i.card);
    const f = i.facts[0];
    if (i.facts.length !== 1 || !f?.summary.trim()) continue;
    const at = Date.parse(f.publishedAt);
    if (!(at <= now && at >= now - 3 * DAY)) continue;
    const group = grouped.get(side) ?? [];
    group.push(i);
    grouped.set(side, group);
  }
  for (const [side, group] of grouped) {
    if (group.length < 2) continue;
    const market = group[0].card.market;
    const anchors = new Set(
      identityWords(market.eventTitle + " " + market.title).map((x) => x.word),
    );
    const family = new Set(tokens(market.eventTitle));
    const names = identityWords(market.title).filter(
      (x) => x.strength && !family.has(x.word),
    );
    const stories = storiesFor(group, true);
    const reports = group.flatMap((i) => {
      const f = i.facts[0];
      const url = URL.parse(f.url);
      if (!url?.hostname || !/^https?:$/.test(url.protocol)) return [];
      return [
        {
          digest: i.digest,
          story: stories.get(i.digest),
          publisher: url.hostname.replace(/^www\./, ""),
          words: new Set(
            tokens(f.headline + " " + f.summary).filter((w) => anchors.has(w)),
          ),
          keys: leadKeys(i),
        },
      ];
    });
    for (const [pos, a] of reports.entries())
      for (const b of reports.slice(pos + 1)) {
        if (
          (!corroborated.has(a.digest) && !corroborated.has(b.digest)) ||
          a.story === b.story ||
          a.publisher === b.publisher ||
          a.keys.some((k) => b.keys.includes(k))
        )
          continue;
        const shared = [...a.words].filter((w) => b.words.has(w));
        if (shared.length < 2 || !names.every((n) => shared.includes(n.word)))
          continue;
        trends.add(side);
        trendPairs.add(a.digest);
        trendPairs.add(b.digest);
      }
  }
  const ambiguous = new Map(
    [...titles].map(([event, labels]) => [event, sharedSurnames([...labels])]),
  );
  return { activity, trends, trendPairs, ambiguous };
}

/** A wallet move identifies a side, not which news item explains it. This
 * only schedules a fresh proposal; Jev still decides relevance and direction. */
export function moonFlowFactAnchor(
  i: Pick<Idea, "card" | "facts">,
  ambiguous?: ReadonlySet<string>,
) {
  const { eventTitle, title, resolutionCondition } = i.card.market;
  const fact = i.facts[0];
  if (!fact || i.facts.length !== 1) return false;
  const passages = [fact.headline, fact.summary].flatMap((text) =>
    Array.from(sentences.segment(text), (p) => p.segment),
  );
  const parts = passages.map(tokens);
  const family = new Set(tokens(eventTitle));
  const label = i.card.selection.outcomeLabel;
  const selected = identityWords(label).length ? label : title;
  const specific = identityWords(selected).filter(
    (t) => selected === label || !family.has(t.word),
  );
  // A number, month or unit isn't a named alternative. When the label really
  // names one, keep the full identity (including suffixes and all-caps names).
  if (
    specific.length &&
    !/^\s*[↑↓$€£\d]/u.test(selected) &&
    !rawTokens(selected).some(quantity)
  ) {
    const name = specific.map((t) => t.word);
    const person = /\b(?:person|individual|who)\b/i.test(
      resolutionCondition.slice(0, 1000),
    );
    const surname = person ? candidateSurname(selected) : undefined;
    const acronyms = new Set(
      rawTokens(eventTitle).filter((w) => /^\p{Lu}{2,}$/u.test(w)),
    );
    return parts.some((part, pos) => {
      if (
        part.some(
          (w, j) =>
            w === name[0] &&
            name.every((n, k) => part[j + k] === n) &&
            !(
              surname && /^(?:jr|sr|ii|iii)$/.test(part[j + name.length] ?? "")
            ),
        )
      )
        return true;
      if (
        !surname ||
        ambiguous?.has(surname) ||
        !part.includes(surname) ||
        !part.some((term) => family.has(term) && !quantity(term))
      )
        return false;
      const raw = rawTokens(passages[pos]);
      return raw.some(
        (w, j) =>
          w.toLowerCase() === surname &&
          !/^(?:jr|sr|ii|iii)$/i.test(raw[j + 1] ?? "") &&
          // Don't read JANE KRESS as shorthand for Colette Kress. An
          // acronym from the question itself (e.g. CEO Kress) is context.
          (!/^\p{Lu}/u.test(raw[j - 1] ?? "") || acronyms.has(raw[j - 1])),
      );
    });
  }
  // Require both named counterparts, not just Russia in an article about
  // Ukraine. Keep unrelated items in roundups from supplying the two parties.
  const pair =
    /(\p{Lu}[\p{L}\p{N}]+(?: +\p{Lu}[\p{L}\p{N}]+)*)(?:\s+(?:x|vs\.?|versus)\s+|[-–])(\p{Lu}[\p{L}\p{N}]+(?: +\p{Lu}[\p{L}\p{N}]+)*)/u.exec(
      eventTitle,
    );
  if (pair)
    return parts.some((part) =>
      [pair[1], pair[2]].every((p) => tokens(p).every((w) => part.includes(w))),
    );

  const subject = identityWords(eventTitle).filter(
    (t) => !/^(?:hit|rise|fall|out|win)$/.test(t.word),
  );
  // For dates / binary claims require topical overlap. Handle the ordinary
  // noun/adjective spelling change (Israel/Israeli, Iran/Iranian).
  const has = (terms: ReadonlySet<string>, word: string) =>
    terms.has(word) ||
    ["ian", "i", "n"].some(
      (suffix) =>
        word.length >= 4 + suffix.length &&
        word.endsWith(suffix) &&
        terms.has(word.slice(0, -suffix.length)),
    );
  const names = subject.filter((t) => t.strength > 0);
  if (
    ruleDates(selected).length ||
    !rawTokens(selected).some((w) => quantity(w) && !/^20\d\d$/.test(w))
  )
    return parts.some((part) => {
      const terms = new Set(part);
      const matched = new Set(
        subject.filter((t) => has(terms, t.word)).map((t) => t.word),
      );
      return (
        (matched.size >= 2 || (subject.length === 1 && matched.size === 1)) &&
        (!names.length || names.some((t) => has(terms, t.word)))
      );
    });
  // A price band needs the instrument, not the exact target price. Accept
  // ticker aliases only when the rule explicitly binds them to the subject.
  const terms = new Set(parts.flat());
  for (const [, asset, ticker] of resolutionCondition
    .slice(0, 1600)
    .matchAll(/(\p{L}+)\s+\(([A-Z][A-Z0-9]{1,9})(?:\/[A-Z0-9]+)?\)/gu))
    if (family.has(asset.toLowerCase()) && terms.has(ticker.toLowerCase()))
      return true;
  const strongest = Math.max(0, ...names.map((t) => t.strength));
  if (strongest)
    return names.some((t) => t.strength === strongest && has(terms, t.word));
  return rawTokens(eventTitle).some(
    (raw) =>
      /^\p{Lu}{2,}$/u.test(raw) &&
      subject.some((t) => t.word === raw.toLowerCase() && has(terms, t.word)),
  );
}

// Apply only while ordering fresh proposals. Never persist a score bump
// into a later pass or override the priority of corrections / active cards.
export function moonResearchBonus(
  i: Idea,
  signals: ReturnType<typeof moonResearchPriority>,
) {
  return (
    Number(
      signals.activity.has(identity(i.card)) &&
        moonFlowFactAnchor(i, signals.ambiguous.get(i.card.market.eventId)),
    ) *
      0.03 +
    Number(signals.trendPairs.has(i.digest)) * 0.04
  );
}
export function rankMoonResearch(
  ideas: Idea[],
  bonuses: Readonly<Record<string, number>> = {},
  storyOf: (i: Idea) => string = (i) => leadKeys(i)[0] ?? i.digest,
) {
  const originals = new Map<Idea, Idea>();
  const ranked = ideas.map((i) => {
    const bonus = bonuses[i.digest];
    if (!bonus) return i;
    const boosted = { ...i, score: i.score + bonus };
    originals.set(boosted, i);
    return boosted;
  });
  return diverseEditorialOrder(ranked, storyOf).map(
    (i) => originals.get(i) ?? i,
  );
}
export function dedupeMoonPairs(
  ideas: Idea[],
  preferred = new Set<string>(),
  pinned = new Set<string>(),
) {
  const seen = new Set<string>();
  const ranked = [...ideas].sort(
    (a, b) =>
      Number(pinned.has(b.digest)) - Number(pinned.has(a.digest)) ||
      Number(preferred.has(b.digest)) - Number(preferred.has(a.digest)) ||
      priority(a, b),
  );
  return ranked.filter((idea) => {
    // The usual alias/reprint filter must not replace a confirmed correction
    // with an old assertion from a syndicated alternate on the same side.
    // Exact digests are already merged; revision intake is bounded upstream.
    if (idea.sourceRevised) return true;
    const side = identity(idea.card);
    const keys = leadKeys(idea).map((key) => JSON.stringify([side, key]));
    if (keys.some((key) => seen.has(key))) return false;
    for (const key of keys) seen.add(key);
    return true;
  });
}

export type MoonNewsCursor = {
  generation: string;
  visited: string[];
  routeVersion?: number;
  archiveAfter?: string;
  preferArchive?: boolean;
  retry?: { key: string; revision: string }[];
};

export function planMoonTopRefresh(
  stale: Idea[],
  depth: ReadonlySet<string>,
  cap: number,
  previous: { top?: string; urgentTop?: string },
) {
  const stories = storiesFor(stale);
  const unique = [
    ...new Set(
      diverseEditorialOrder(
        stale,
        (idea) => stories.get(idea.digest) ?? idea.digest,
      ).flatMap((i) => i.card.selection.instrument?.tokenId ?? []),
    ),
  ].filter((token) => !depth.has(token));
  const resume = (xs: string[], at?: string) => {
    const n = at ? xs.indexOf(at) + 1 : 0;
    return [...xs.slice(n), ...xs.slice(0, n)];
  };
  const urgent = resume(unique, previous.urgentTop).slice(0, Math.min(4, cap));
  const urgentSet = new Set(urgent);
  const normal = resume(
    unique.filter((token) => !urgentSet.has(token)),
    previous.top,
  ).slice(0, cap - urgent.length);
  return {
    urgent,
    normal,
    urgentTop: urgent.at(-1) ?? previous.urgentTop,
    top: normal.at(-1) ?? previous.top,
  };
}

export function selectMoonReverseNews<T extends FactScope>(
  news: T[],
  generation: string,
  previous: MoonNewsCursor | null,
  stories?: ReadonlyMap<string, string>,
  newlyCaptured: ReadonlySet<string> = new Set(),
  archiveKeys: ReadonlySet<string> = new Set(),
) {
  // Source IDs alone do not identify a revision: ingestion can correct the
  // summary under the same ID. Keep compact revision keys across archive pages.
  const prior = previous?.generation === generation ? previous : null;
  const revisions = new Map(
    news.map((f) => [
      f.key,
      createHash("sha256")
        .update(
          JSON.stringify([f.key, f.url, f.headline, f.summary, f.publishedAt]),
        )
        .digest("hex")
        .slice(0, 24),
    ]),
  );
  // The old checkpoints certify only a market-vector lookup, not the new
  // event-family route. Replay through the same bounded consumer; keep the
  // archive position and queued retry identities from the previous route.
  const routeVersion = 2;
  const visited = new Set(
    prior?.routeVersion === routeVersion ? prior.visited.slice(-4096) : [],
  );
  const done = (f: T) => visited.has(revisions.get(f.key) ?? "");
  const storyOf = (f: T) => stories?.get(f.key) ?? f.key;
  const seenStories = new Set(news.filter(done).map(storyOf));
  const replay = prior?.retry?.[0];
  const savedRetry =
    replay &&
    news.find(
      (f) => f.key === replay.key && revisions.get(f.key) === replay.revision,
    );
  const unseen = news.filter((f) => !done(f) && f.key !== savedRetry?.key);
  const picked = new Set<string>();
  const take = (rows: T[], count: number, distinctOnly = false) => {
    const batch: T[] = [];
    const add = (f: T) => {
      batch.push(f);
      picked.add(f.key);
      seenStories.add(storyOf(f));
    };
    for (const f of rows) {
      if (batch.length >= count) break;
      if (!picked.has(f.key) && !seenStories.has(storyOf(f))) add(f);
    }
    for (const f of distinctOnly ? [] : rows) {
      if (batch.length >= count) break;
      if (!picked.has(f.key)) add(f);
    }
    return batch;
  };
  const incoming = unseen.filter((f) => newlyCaptured.has(f.key));
  const freshOrder = [...incoming].sort(
    (a, b) => Number(!!b.searchFocus) - Number(!!a.searchFocus),
  );
  const freshBatch =
    new Set(incoming.map(storyOf).filter((key) => !seenStories.has(key)))
      .size >= 3;
  const archive = unseen.filter((f) => archiveKeys.has(f.key));
  const competing = freshBatch && !!savedRetry && archive.length > 0;
  const serveArchive = competing && !!prior?.preferArchive;
  const retry = serveArchive ? undefined : savedRetry;
  const recent = take(
    freshBatch
      ? freshOrder
      : [...freshOrder, ...unseen.filter((f) => !newlyCaptured.has(f.key))],
    freshBatch ? 3 : 2,
    freshBatch,
  );
  // Keep the fourth slot for old work (retry or archive), even at a burst.
  const remaining = take(
    [...archive].reverse().concat([...unseen].reverse()),
    4 - recent.length - Number(!!retry),
  );
  return {
    selected: [...recent, ...remaining, ...(retry ? [retry] : [])],
    freshBatch,
    archiveOpportunity: !competing || serveArchive,
    advance: (
      completed: string[],
      recover: ReadonlySet<string> = new Set(),
      watch: ReadonlySet<string> = new Set(),
    ): MoonNewsCursor => {
      const current = completed.filter((id) => revisions.has(id));
      const queue =
        (serveArchive ? prior?.retry : prior?.retry?.slice(1)) ?? [];
      const pending = new Map(queue.map((entry) => [entry.key, entry]));
      for (const key of current) {
        const revision = revisions.get(key);
        if (
          key !== retry?.key &&
          (recover.has(key) || watch.has(key)) &&
          revision
        )
          pending.set(key, { key, revision });
      }
      // Put a persistent replay after new discoveries so a saturated retry
      // ring cannot discard every new fact while retaining the same entries.
      if (
        retry &&
        replay &&
        (!current.includes(retry.key) || watch.has(retry.key))
      )
        pending.set(replay.key, replay);
      const retries = [...pending.values()],
        kept = retries.slice(0, 24);
      const deferred = new Set(
        retries.slice(kept.length).map((entry) => entry.revision),
      );
      return {
        generation,
        routeVersion,
        preferArchive: competing ? !serveArchive : prior?.preferArchive,
        visited: [
          ...new Set([
            ...visited,
            ...current.flatMap((id) => revisions.get(id) ?? []),
          ]),
        ]
          .filter((revision) => !deferred.has(revision))
          .slice(-4096),
        retry: kept,
      };
    },
  };
}
