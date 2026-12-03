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
import { diverseEditorialOrder, storiesFor } from "./moonshots-catalyst.js";
import { editorialBook, readDepth } from "./moonshots-screen.js";
import {
  moonBudget,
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
const runtime = {
  store: moonStore,
  admit: durableAdmit,
  cancel: cancelUnsent,
  settleCost,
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
    const ready = diverseEditorialOrder(executable, storyOf);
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
    async function reserve(i: Idea, story: string) {
      const { digest } = i;
      if (!(await active())) return "blocked" as const;
      const policy = await ctx.policy(),
        budget = moonBudget(policy.effective);
      if (policy.invalidOverride || budget.micros < RESERVE_MICROS)
        return "blocked" as const;
      const date = Date.now(),
        day = new Date(date).toISOString().slice(0, 10),
        marker = JSON.stringify({ pending: randomUUID() });
      const fresh = async () => {
        const books = await readDepth(s, [i], Date.now());
        return editorialBook(i, books, Date.now()) === "ready";
      };
      if (
        !(await fresh()) ||
        !(await s.admit(owner, day, digest, marker, ctx.poolId, pass.owner))
      )
        return "duplicate" as const;
      const settle = (cost: number, v: unknown, ttl: number) =>
        s.settle(owner, day, digest, marker, cost, JSON.stringify(v), ttl);
      const admission = await deps.admit(
        db,
        date,
        digest,
        budget.micros,
        pass.started,
        policy.effective.maxCallsPerPass,
        story,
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
    // The production sample found no useful Jev shortlist choice. Let the
    // deterministic evidence gate choose which stories reach the final editor.
    for (const i of ready) {
      const story = storyOf(i);
      if (used.has(story)) continue;
      const ticket = await reserve(i, story);
      if (ticket === "blocked") break;
      if (ticket === "duplicate") continue;
      // The final fresh-book and fencing reads can cross UTC midnight.
      // Nothing is sent under yesterday's reservation on the new day.
      const dispatchAt = Date.now();
      if (new Date(dispatchAt).toISOString().slice(0, 10) !== ticket.day) {
        await ticket.cancel();
        break;
      }
      used.add(story);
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
      if (result.error) break;
    }
  } finally {
    await s.release(owner);
  }
}
