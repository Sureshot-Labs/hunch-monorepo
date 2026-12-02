import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "@hunch/infra";
import type { MoonEvidence } from "@hunch/shared";
import {
  BOOK_MS,
  DAY,
  IDEAS_MS,
  eligibleCard,
  ideaDigest,
  identity,
  type Idea,
} from "./moonshots-domain.js";
import { modelOrder, storiesFor } from "./moonshots-catalyst.js";
import { editorialBook, readDepth } from "./moonshots-screen.js";
import { moonBudget, type MoonshotsPolicy } from "./moonshots-policy.js";
import { durableAdmit, cancelUnsent } from "./moonshots-admission.js";
import { evaluateMoonshot, modelInput } from "./moonshots-model.js";
import {
  selectionKey,
  selectMoonshot,
  selectorInput,
} from "./moonshots-selector.js";
import { moonStore, PREFIX } from "./moonshots-store.js";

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
      ideaDigest(card, i.facts) !== i.digest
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
  poolId: string;
  pass: { started: number; owner: string };
  ideas: Idea[];
  ready: Idea[];
  pending?: Idea[];
  signal: AbortSignal;
  db: Pick<Pool, "query">;
  policy: () => Promise<{
    effective: MoonshotsPolicy;
    invalidOverride: unknown;
  }>;
  enabled: () => Promise<boolean>;
  key?: string | null;
};
const SELECTOR = "selector:v1";
const runtime = {
  store: moonStore,
  admit: durableAdmit,
  cancel: cancelUnsent,
  select: selectMoonshot,
  judge: evaluateMoonshot,
};
export async function dispatchMoonEditorial(ctx: Context, deps = runtime) {
  const { pass, signal, db, key } = ctx;
  if (!key || signal.aborted) return;
  const s = await deps.store("editorial"),
    owner = randomUUID();
  if (!(await s.claim(owner, 150000, 1))) return;
  try {
    const stories = storiesFor(ctx.ideas),
      now = Date.now();
    const storyOf = (i: Idea) => stories.get(i.digest) ?? i.digest;
    const row = (
      await db.query<{
        pass_ms: string;
        pass_calls: number;
        pass_stories: string[];
        day_calls: number;
      }>(`SELECT extract(epoch FROM pass_started_at)*1000 AS pass_ms, pass_calls, pass_stories,
 CASE WHEN budget_day=(statement_timestamp() AT TIME ZONE 'UTC')::date THEN cardinality(request_refs) ELSE 0 END AS day_calls
 FROM moonshots_model_admission WHERE lane_id=1`)
    ).rows[0];
    const same = Number(row?.pass_ms) === pass.started;
    const used = new Set(same ? row?.pass_stories : []);
    const pol = await ctx.policy();
    if (
      pol.invalidOverride ||
      (row?.day_calls ?? 0) >= moonBudget(pol.effective).maxReservations ||
      (same && row.pass_calls >= pol.effective.maxCallsPerPass)
    )
      return;
    const seen = await s.get(PREFIX + "deferred:" + ctx.poolId);
    const deferred = new Set<string>(seen ? JSON.parse(seen) : []);
    const selectable = (i: Idea) =>
      !used.has(storyOf(i)) && !deferred.has(i.digest);
    let executable = ctx.ready.filter(selectable);
    const waiting = (ctx.pending ?? []).filter(selectable);
    while (
      !executable.length &&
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
    const ordered = modelOrder(executable);
    const first = new Set<string>(),
      alternates: Idea[] = [];
    let ready = ordered
      .filter((i) => {
        const story = storyOf(i);
        if (first.has(story)) {
          alternates.push(i);
          return false;
        }
        first.add(story);
        return true;
      })
      .concat(alternates);
    if (
      !ready.length ||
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
      batch: Idea[],
      selector: boolean,
    ) {
      if (!(await active())) return "blocked" as const;
      const policy = await ctx.policy(),
        budget = moonBudget(policy.effective);
      if (policy.invalidOverride || !budget.maxReservations)
        return "blocked" as const;
      const date = Date.now(),
        day = new Date(date).toISOString().slice(0, 10),
        marker = JSON.stringify({ pending: randomUUID() });
      const fresh = async () => {
        const books = await readDepth(s, batch, Date.now());
        return batch.every(
          (i) => editorialBook(i, books, Date.now()) === "ready",
        );
      };
      if (
        !(await fresh()) ||
        !(await s.admit(
          owner,
          day,
          digest,
          marker,
          budget.micros,
          ctx.poolId,
          pass.owner,
        ))
      )
        return "duplicate" as const;
      const settle = (cost: number, v: unknown, ttl: number) =>
        s.settle(owner, day, digest, marker, cost, JSON.stringify(v), ttl);
      const admission = await deps.admit(
        db,
        date,
        digest,
        budget.maxReservations,
        pass.started,
        policy.effective.maxCallsPerPass,
        story,
        selector,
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
      return { settle, model: policy.effective.model };
    }
    // At most one selector charge per sweep. "none" defers only these exact
    // digests for this checkpoint. It is not a permanent skip or a publish vote.
    const opts = ready.slice(0, 3);
    if (selectorInput(opts, Date.now())) {
      const sk = selectionKey(opts, ctx.poolId),
        cached = await s.get(PREFIX + "d:" + sk);
      let choice: string | null = cached ? JSON.parse(cached)?.choice : null;
      if (!cached && !used.has(SELECTOR)) {
        const ticket = await reserve(sk, SELECTOR, opts, true);
        if (typeof ticket === "object") {
          const vote = await deps.select(opts, Date.now(), key, signal);
          choice = vote.choice;
          await ticket.settle(vote.costMicros, { choice }, choice ? 900 : 60);
          console.info("[moonshots] selector", {
            choices: opts.length,
            result: choice === "none" ? "none" : choice ? "ranked" : "fallback",
          });
        }
      }
      if (choice === "none") {
        for (const i of opts) deferred.add(i.digest);
        await s.put(
          owner,
          "deferred:" + ctx.poolId,
          JSON.stringify([...deferred]),
          IDEAS_MS,
        );
        ready = ready.filter((i) => !deferred.has(i.digest));
      } else if (choice && opts.some((i) => i.digest === choice))
        ready.sort(
          (a, b) => Number(b.digest === choice) - Number(a.digest === choice),
        );
    }
    for (const i of ready) {
      const story = storyOf(i);
      if (used.has(story)) continue;
      const ticket = await reserve(i.digest, story, [i], false);
      if (ticket === "blocked") break;
      if (ticket === "duplicate") continue;
      used.add(story);
      const result = await deps.judge(i, Date.now(), key, signal, ticket.model);
      await ticket.settle(
        result.costMicros,
        result.decision ?? { error: result.error },
        result.decision ? (14 * DAY) / 1000 : 900,
      );
      console.info("[moonshots] editorial", {
        result: result.decision?.action ?? result.error,
        windowAgeSec: Math.floor((Date.now() - pass.started) / 1000),
      });
      if (result.error) break;
    }
  } finally {
    await s.release(owner);
  }
}
