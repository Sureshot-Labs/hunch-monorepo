import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "@hunch/infra";
import type { MoonEvidence } from "@hunch/shared";
import {
  BOOK_MS,
  DAY,
  IDEAS_MS,
  eligibleCard,
  moonIdeaMatches,
  identity,
  type Idea,
} from "./moonshots-domain.js";
import {
  diverseEditorialOrder,
  leadKeys,
  storiesFor,
} from "./moonshots-catalyst.js";
import { editorialBook, readDepth } from "./moonshots-screen.js";
import {
  moonBudget,
  editorialReserve,
  RESERVE_MICROS,
  type MoonshotsPolicy,
} from "./moonshots-policy.js";
import {
  ADMISSION_STATUS_SQL,
  durableAdmit,
  cancelUnsent,
  settleCost,
} from "./moonshots-admission.js";
import { evaluateMoonshot, modelInput } from "./moonshots-model.js";
import { moonStore, PREFIX } from "./moonshots-store.js";
import { linkMoonshots, packMoonLinks } from "./moonshots-link.js";
import { moonLinkKey, moonTopEligible } from "./moonshots-retrieval.js";
import { rankMoonResearch } from "./moonshots-ranking.js";
import { createHash } from "node:crypto";

export function scoreReadyBooks(
  ideas: Idea[],
  decisions: (string | null)[],
  cards: Map<string, Idea["card"]>,
  unknown: ReadonlySet<string>,
  quotes: Map<string, Idea["quote"]>,
  books: Map<string, MoonEvidence>,
  now: number,
  state: "ready" | "pending" = "ready",
) {
  return ideas.flatMap((i, n) => {
    const id = identity(i.card),
      card = cards.get(id);
    if (
      decisions[n] ||
      !card ||
      unknown.has(id) ||
      !eligibleCard(card, now) ||
      !moonIdeaMatches(card, i)
    )
      return [];
    const live = {
      ...i,
      card,
      acceptanceUnknown: false,
      quote: quotes.get(id),
    };
    return editorialBook(live, books, now) === state && modelInput(live, now)
      ? [live]
      : [];
  });
}
type Context = {
  researchBonuses?: Record<string, number>;
  poolId: string;
  pass: { started: number; owner: string };
  ideas: Idea[];
  ready: Idea[];
  pending?: Idea[];
  intake?: Idea[];
  refreshIntake?: () => Promise<Idea[]>;
  confirm?: (ideas: Idea[], mustBeLinked: boolean) => Promise<boolean>;
  signal: AbortSignal;
  db: Pick<Pool, "query">;
  policy: () => Promise<{
    effective: MoonshotsPolicy;
    invalidOverride: unknown;
  }>;
  enabled: () => Promise<boolean>;
  key?: string | null;
};
const runtime = {
  store: moonStore,
  admit: durableAdmit,
  cancel: cancelUnsent,
  settleCost,
  judge: evaluateMoonshot,
  link: linkMoonshots,
};
const LINK_STORY = "moon-link-v1";
const LATE_LINK_STORY = "moon-link-v1-late";
export function moonLinkRound(used: ReadonlySet<string>) {
  return !used.has(LINK_STORY)
    ? LINK_STORY
    : !used.has(LATE_LINK_STORY)
      ? LATE_LINK_STORY
      : null;
}
function linkCheckpoint(raw: string | null) {
  const keys = (value: unknown) =>
    new Set(
      Array.isArray(value)
        ? value.filter((v): v is string => typeof v === "string")
        : [],
    );
  const value = JSON.parse(raw ?? "null") as
    | { eligible?: unknown; sent?: unknown; stories?: unknown }
    | unknown[]
    | null;
  // An old checkpoint recorded only the full eligible set. Do not retry its
  // possibly sent pairs; overflow is safe only with the new exact sent set.
  return Array.isArray(value)
    ? { eligible: keys(value), sent: keys(value), stories: keys(null) }
    : {
        eligible: keys(value?.eligible),
        sent: keys(value?.sent),
        stories: keys(value?.stories),
      };
}
const linkStoryKeys = (i: Idea, storyOf: (i: Idea) => string) => [
  "group:" + storyOf(i),
  ...leadKeys(i),
];

export function packLateMoonLinks(
  late: Idea[],
  overflow: Idea[],
  now: number,
  storyOf: (i: Idea) => string,
  seenStories: ReadonlySet<string>,
) {
  const novel = (i: Idea) =>
    !linkStoryKeys(i, storyOf).some((k) => seenStories.has(k));
  // Prefer unseen stories within each tier, without letting optional early
  // overflow consume the only batch available for newly executable pairs.
  return packMoonLinks(late, now, storyOf, overflow, novel);
}
export async function dispatchMoonEditorial(ctx: Context, deps = runtime) {
  const { pass, signal, db, key } = ctx;
  if (!key || signal.aborted) return;
  const s = await deps.store("editorial"),
    owner = randomUUID();
  if (!(await s.claim(owner, 150000, 1))) return;
  try {
    // Group strong cross-midnight syndication only for spend, not for deleting
    // either source from retrieval. An added detail is still available later.
    const stories = storiesFor(ctx.ideas, true),
      now = Date.now();
    const storyOf = (i: Idea) => stories.get(i.digest) ?? i.digest;
    const row = (
      await db.query<{
        pass_ms: string;
        pass_calls: number;
        pass_stories: string[];
        charged_micros: string;
      }>(ADMISSION_STATUS_SQL)
    ).rows[0];
    const same = Number(row?.pass_ms) === pass.started;
    const used = new Set(same ? row?.pass_stories : []);
    const pol = await ctx.policy();
    if (
      pol.invalidOverride ||
      Number(row?.charged_micros ?? 0) + RESERVE_MICROS >
        moonBudget(pol.effective).micros ||
      (same && row.pass_calls >= pol.effective.maxCallsPerPass)
    )
      return;
    const selectable = (i: Idea) => !used.has(storyOf(i));
    // Fit complete rules without letting an oversized pair displace a later
    // sendable one. Input is bounded by the current shortlist.
    const round = moonLinkRound(used);
    const sentKey = "link-sent:" + pass.started;
    const sentRaw =
      round === LATE_LINK_STORY ? await s.get(PREFIX + sentKey) : null;
    const first = linkCheckpoint(sentRaw);
    for (const i of ctx.ideas)
      if (first.sent.has(moonLinkKey(i)))
        for (const k of linkStoryKeys(i, storyOf)) first.stories.add(k);
    const pool = new Map((ctx.intake ?? []).map((i) => [i.digest, i]));
    const allEligible = () =>
      [...pool.values()].filter((i) => moonTopEligible(i, Date.now()));
    const earlyEligible = new Set(allEligible().map(moonLinkKey));
    const canLink =
      !!round && (round !== LATE_LINK_STORY || first.eligible.size > 0);
    const isLate = (i: Idea) => !first.eligible.has(moonLinkKey(i));
    const pack = () => {
      if (!canLink) return [];
      const eligible = allEligible();
      const rank = (ideas: Idea[]) => {
        const ordered = rankMoonResearch(ideas, ctx.researchBonuses, storyOf);
        const alternate =
          ordered.find((i) => i.sourceRevised) ??
          ordered.find((i) => i.rerouted);
        // Give a ready reroute one place ahead of ordinary candidates, not a
        // separate model call or a budget outside the existing sweep.
        return alternate
          ? [alternate, ...ordered.filter((i) => i !== alternate)]
          : ordered;
      };
      if (round !== LATE_LINK_STORY)
        return packMoonLinks(rank(eligible), Date.now(), storyOf);
      const late = eligible.filter(isLate);
      if (!late.length) return [];
      // Prioritize newly executable pairs. Pairs that were ready but did not
      // fit the first request can use any remaining space, without a new call.
      const overflow = eligible.filter((i) => {
        const key = moonLinkKey(i);
        return first.eligible.has(key) && !first.sent.has(key);
      });
      const batch = packLateMoonLinks(
        rank(late),
        rank(overflow),
        Date.now(),
        storyOf,
        first.stories,
      );
      return batch.some(isLate) ? batch : [];
    };
    let intake = pack(),
      reloadedTop = false;
    const refresh = async () => {
      if (!canLink || reloadedTop || !ctx.refreshIntake) return;
      reloadedTop = true;
      for (const i of await ctx.refreshIntake())
        if (pool.has(i.digest)) pool.set(i.digest, i);
      intake = pack();
    };
    let executable = ctx.ready.filter(selectable);
    const waiting = (ctx.pending ?? []).filter(selectable);
    if (!executable.length) await refresh();
    while (
      !executable.length &&
      (!intake.length || round === LATE_LINK_STORY) &&
      waiting.length &&
      !signal.aborted &&
      Date.now() - now < 12000 &&
      Date.now() - pass.started < IDEAS_MS
    ) {
      await delay(1000, undefined, { signal });
      const proof = await readDepth(s, waiting, Date.now());
      executable = waiting.filter(
        (i) => editorialBook(i, proof, Date.now()) === "ready",
      );
      if (
        !waiting.some((i) => editorialBook(i, proof, Date.now()) === "pending")
      )
        break;
    }
    const ready = diverseEditorialOrder(executable, storyOf);
    if (
      (!ready.length && !intake.length && (!canLink || !ctx.refreshIntake)) ||
      now - pass.started >= IDEAS_MS ||
      !(await ctx.enabled())
    )
      return;
    const active = async () => {
      if (
        signal.aborted ||
        Date.now() - pass.started >= IDEAS_MS ||
        Date.now() - now >= BOOK_MS
      )
        return false;
      const vals = await s.mGet([
        PREFIX + "pool-id",
        PREFIX + "ideas:tick",
        PREFIX + "editorial:lock",
      ]);
      return (
        vals[0] === ctx.poolId && vals[1] === pass.owner && vals[2] === owner
      );
    };
    // Split paid work from the minute snapshot lease. Re-read depth after each
    // provider round trip; a changed/expired book never authorizes a new call.
    async function reserve(
      digest: string,
      story: string,
      fresh: () => Promise<boolean>,
      editor = false,
    ) {
      if (!(await active())) return "blocked" as const;
      const policy = await ctx.policy(),
        budget = moonBudget(policy.effective);
      const amount = editor
        ? editorialReserve(policy.effective.model)
        : RESERVE_MICROS;
      if (policy.invalidOverride || budget.micros < amount)
        return "blocked" as const;
      const date = Date.now(),
        day = new Date(date).toISOString().slice(0, 10),
        marker = JSON.stringify({ pending: randomUUID() });
      if (
        !(await fresh()) ||
        !(await s.admit(
          owner,
          day,
          digest,
          marker,
          ctx.poolId,
          pass.owner,
          amount,
        ))
      )
        return "duplicate" as const;
      const settle = (cost: number, v: unknown, ttl: number) =>
        s.settle(
          owner,
          day,
          digest,
          marker,
          cost,
          JSON.stringify(v),
          ttl,
          amount,
        );
      const admission = await deps.admit(
        db,
        date,
        digest,
        budget.micros,
        pass.started,
        policy.effective.maxCallsPerPass,
        story,
        amount,
      );
      if (admission !== "admitted") {
        await settle(0, null, 0);
        return admission;
      }
      let dispatchable = false;
      try {
        dispatchable = (await fresh()) && (await active());
      } finally {
        if (!dispatchable) {
          await deps.cancel(db, day, pass.started, digest, story);
          await settle(0, null, 0);
        }
      }
      if (!dispatchable) return "duplicate" as const;
      return {
        day,
        cancel: async () => {
          await deps.cancel(db, day, pass.started, digest, story);
          await settle(0, null, 0);
        },
        model: policy.effective.model,
        settle: async (cost: number, decision: unknown, ttl: number) => {
          try {
            await deps.settleCost(db, day, pass.started, digest, cost);
          } finally {
            await settle(cost, decision, ttl);
          }
        },
      };
    }
    // Finish viable linked candidates first. With one slot left, a new link
    // batch can't delay a ready editor. No lane gets a separate budget.
    let judged = 0;
    const judgeOne = async (i: Idea) => {
      const story = storyOf(i);
      if (used.has(story)) return true;
      const ticket = await reserve(
        i.digest,
        story,
        async () => {
          if (ctx.confirm && !(await ctx.confirm([i], true))) return false;
          const books = await readDepth(s, [i], Date.now());
          return editorialBook(i, books, Date.now()) === "ready";
        },
        true,
      );
      if (ticket === "blocked") return false;
      if (ticket === "duplicate") return true;
      // The final reads can cross midnight or the outcome eligibility edge.
      const dispatchAt = Date.now();
      if (
        new Date(dispatchAt).toISOString().slice(0, 10) !== ticket.day ||
        !eligibleCard(i.card, dispatchAt)
      ) {
        await ticket.cancel();
        return false;
      }
      used.add(story);
      judged++;
      const result = await deps.judge(i, dispatchAt, key, signal, ticket.model);
      await ticket.settle(
        result.costMicros,
        result.decision ?? { error: result.error },
        result.decision ? (14 * DAY) / 1000 : 900,
      );
      console.info("[moonshots] editorial", {
        result: result.decision?.action ?? result.error,
        windowAgeSec: Math.floor((Date.now() - pass.started) / 1000),
      });
      return !result.error;
    };
    for (const i of ready) {
      if (
        intake.length &&
        round === LINK_STORY &&
        judged >= Math.max(0, pol.effective.maxCallsPerPass - 1) &&
        pol.effective.maxCallsPerPass > 1
      )
        break;
      if (!(await judgeOne(i))) {
        if (round === LATE_LINK_STORY) return;
        break;
      }
    }
    await refresh();
    if (
      intake.length &&
      round === LATE_LINK_STORY &&
      waiting.some(selectable)
    ) {
      const recent = waiting.filter(selectable);
      const books = await readDepth(s, recent, Date.now());
      for (const i of diverseEditorialOrder(
        recent.filter((i) => editorialBook(i, books, Date.now()) === "ready"),
        storyOf,
      )) {
        if (!(await judgeOne(i))) return;
      }
    }
    if (intake.length && round) {
      const lateOnly = round === LATE_LINK_STORY ? intake.filter(isLate) : [];
      // Optional overflow must not block a viable late batch. The second
      // attempt below is only reachable on a known no-send; every attempted
      // request still reserves the same round in the durable ledger.
      const batches =
        lateOnly.length && lateOnly.length < intake.length
          ? [intake, lateOnly]
          : [intake];
      for (const batch of batches) {
        const current = batch.filter((i) => moonTopEligible(i, Date.now()));
        if (
          !current.length ||
          (round === LATE_LINK_STORY && !current.some(isLate))
        )
          return;
        const digest = createHash("sha256")
          .update(JSON.stringify([round, ...current.map(moonLinkKey)]))
          .digest("hex");
        const ticket = await reserve(
          digest,
          round,
          async () =>
            (!ctx.confirm || (await ctx.confirm(current, false))) &&
            current.every((i) => moonTopEligible(i, Date.now())),
        );
        if (ticket === "duplicate") continue;
        if (ticket === "blocked") return;
        let dispatchAt: number | null = null;
        try {
          if (
            round === LINK_STORY &&
            !(await s.put(
              owner,
              sentKey,
              JSON.stringify({
                eligible: [
                  ...new Set([
                    ...earlyEligible,
                    ...allEligible().map(moonLinkKey),
                    ...current.map(moonLinkKey),
                  ]),
                ],
                sent: current.map(moonLinkKey),
                stories: [
                  ...new Set(current.flatMap((i) => linkStoryKeys(i, storyOf))),
                ],
              }),
              2 * IDEAS_MS,
            ))
          )
            return;
          if (!(await active())) return;
          const at = Date.now();
          if (
            new Date(at).toISOString().slice(0, 10) === ticket.day &&
            current.every(
              (i) => moonTopEligible(i, at) && eligibleCard(i.card, at),
            )
          )
            dispatchAt = at;
        } finally {
          if (dispatchAt === null) await ticket.cancel();
        }
        if (dispatchAt === null) continue;
        const result = await deps.link(current, dispatchAt, key, signal);
        await ticket.settle(
          result.costMicros,
          { linked: result.links.filter(Boolean).length, error: result.error },
          900,
        );
        // Pair results are content-addressed, never tied to a changing pool id.
        // A stale lease may not write either old votes or editorial decisions.
        for (const [j, link] of result.links.entries()) {
          if (!link || signal.aborted) continue;
          const idea = current[j];
          const key = "j:" + moonLinkKey(idea);
          const value = JSON.stringify({ link });
          if (link === "context_only_fact" && !idea.rerouted)
            await s.factualLink(
              owner,
              key,
              value,
              14 * DAY,
              JSON.stringify(idea),
            );
          else await s.put(owner, key, value, 14 * DAY);
        }
        console.info("[moonshots] linking", {
          round: round === LINK_STORY ? 1 : 2,
          pairs: current.length,
          stories: new Set(current.map(storyOf)).size,
          events: new Set(current.map((i) => i.card.market.eventId)).size,
          direct: result.links.filter((x) => x === "direct").length,
          attention: result.links.filter((x) => x === "attention").length,
          factualContext: result.links.filter((x) => x === "context_only_fact")
            .length,
          result: result.error ?? "ok",
          costMicros: result.costMicros,
        });
        return;
      }
    }
  } finally {
    await s.release(owner);
  }
}
