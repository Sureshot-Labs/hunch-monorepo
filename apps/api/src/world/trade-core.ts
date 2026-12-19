import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  address,
  ensure,
  signature,
  termsFor,
  tradeIntent,
  validateOrder,
  WorldError,
  type Terms,
  type Intent,
} from "./trade-contract.js";
import {
  activityRows,
  balance,
  portfolio,
  type Holding,
} from "./trade-portfolio.js";
import type { Provider } from "./trade-provider.js";
import { verifyBudget, type WalletBudget } from "./trade-policy.js";
import { outcome, redemptionCredit } from "./trade-receipt.js";
import {
  assemble,
  assertMarket,
  inspectOrder,
  type AccountReader,
  type SigningPolicy,
} from "./trade-signing.js";
import type { Attempt, Store, Scope } from "./trade-store.js";

export type Chain = {
  account: AccountReader;
  holdings: (wallet: string) => Promise<Holding[]>;
  height: () => Promise<number>;
  receipt: (signature: string) => Promise<unknown>;
  settlementReceipt?: (signature: string) => Promise<unknown>;
};
export type CoreOptions = {
  provider: Provider;
  conversion?: { quote: Provider["order"]; dispatch: Provider["land"] };
  store: Store;
  chain: Chain;
  policy: SigningPolicy;
  // Supplied by host: ownership, venue/region, spendable net of holds and SOL/rent.
  admit: (
    scope: Scope,
    action: "ACCOUNT" | "BUY" | "SELL" | "RECOVERY" | "SETTLE",
  ) => Promise<void>;
  budget: (
    scope: Scope,
    terms: Terms,
    transaction: string,
    minOut: string,
    minContextSlot?: number,
  ) => Promise<WalletBudget>;
  now?: () => number;
};

function result(a: Attempt) {
  const t = a.ticket;
  return {
    requestId: t.terms.requestId,
    state: a.state,
    signature: a.signature,
    actualOutput: a.actualOutput,
    terms: t.terms,
    minOutAmount: t.minOutAmount,
    outAmount: t.outAmount,
    requiredLamports: t.requiredLamports,
    ...(a.state === "prepared"
      ? {
          transaction: t.transaction,
          userIndex: t.userIndex,
          lastValidBlockHeight: t.lastValidBlockHeight,
        }
      : {}),
  };
}
// Bulk refresh is best effort. A targeted lookup must reach every matching
// receipt on the provider's 50-row page, without unbounded RPC fan-out.
export async function verifyRedemptions(
  items: Pick<
    ReturnType<typeof activityRows>["items"][number],
    "signature" | "receiver" | "tokenId" | "kind" | "creditedRaw" | "sharesRaw"
  >[],
  wallet: string,
  outcomeMint: string | undefined,
  receipt: Chain["settlementReceipt"],
) {
  const own = items.filter(
    (item) => item.kind === "redeem" && item.receiver === wallet,
  );
  const counts = new Map<string, number>();
  for (const row of own)
    counts.set(row.signature, (counts.get(row.signature) ?? 0) + 1);
  const payable = outcomeMint
    ? own.filter((item) => item.tokenId === "world:" + outcomeMint)
    : own;
  const deadline = Date.now() + 5000;
  const limit = Math.min(payable.length, outcomeMint ? 50 : 4);
  for (let offset = 0; offset < limit; offset += 4) {
    if (Date.now() >= deadline) break;
    await Promise.all(
      payable.slice(offset, Math.min(offset + 4, limit)).map(async (item) => {
        if (counts.get(item.signature) !== 1 || !receipt) return;
        const proof = await receipt(item.signature).catch(() => null);
        item.creditedRaw = redemptionCredit(wallet, item, proof);
      }),
    );
  }
  return (
    payable.some((item) => item.creditedRaw == null) ||
    items.some(
      (item) =>
        item.kind === "redeem" &&
        !item.receiver &&
        (!outcomeMint || item.tokenId === "world:" + outcomeMint),
    )
  );
}

export function worldCore({
  provider,
  conversion,
  store,
  chain,
  policy,
  admit,
  budget,
  now = Date.now,
}: CoreOptions) {
  async function scope(
    s: Scope,
    action: "ACCOUNT" | "BUY" | "SELL" | "RECOVERY" | "SETTLE",
  ) {
    address.parse(s.wallet);
    await admit(s, action);
  }
  function order(terms: Terms, build: boolean) {
    if (!terms.cashConversion) return provider.order(terms, build);
    ensure(conversion, "not_allowed");
    return conversion.quote(terms, build);
  }
  async function resolve(i: Intent) {
    const market = await provider.market(i.marketId);
    const t = termsFor(i, market, Math.floor(now() / 1000));
    await assertMarket(market, chain.account);
    return t;
  }
  async function get(s: Scope, id: string) {
    const row = await store.find(s, z.uuid().parse(id));
    ensure(row, "unknown_attempt");
    return row;
  }
  async function funds(
    s: Scope,
    t: Terms,
    transaction: string,
    minOut: string,
    minContextSlot?: number,
  ) {
    const [assets, limits] = await Promise.all([
      chain.holdings(s.wallet),
      budget(s, t, transaction, minOut, minContextSlot),
    ]);
    const raw = balance(assets, t.inputMint);
    verifyBudget(t, limits);
    ensure(raw >= BigInt(t.amountRaw), "insufficient_balance");
    return {
      ...limits,
      spendableRaw: raw < limits.spendableRaw ? raw : limits.spendableRaw,
    };
  }
  async function prepare(s: Scope, input: Intent) {
    const intent = tradeIntent.parse(input);
    ensure(intent.wallet === s.wallet, "wallet_mismatch");
    await scope(s, intent.side);
    async function same(a: Attempt) {
      ensure(
        isDeepStrictEqual(tradeIntent.strip().parse(a.ticket.terms), intent),
        "request_conflict",
      );
      return a.state === "prepared"
        ? reconcile(s, intent.requestId)
        : result(a);
    }
    const existing = await store.find(s, intent.requestId);
    if (existing) return same(existing);
    const terms = await resolve(intent);
    const quote = await order(terms, true);
    validateOrder(terms, quote);
    const checked = await inspectOrder(terms, quote, chain.account, policy);
    const estimated = await funds(
      s,
      terms,
      checked.transaction,
      quote.minOutAmount,
      quote.contextSlot,
    );
    ensure(
      (await chain.height()) <= checked.lastValidBlockHeight,
      "quote_expired",
    );
    return same(
      await store.save(s, {
        terms,
        ...checked,
        contextSlot: quote.contextSlot,
        requiredLamports: estimated.requiredLamports.toString(),
        minOutAmount: quote.minOutAmount,
        outAmount: quote.outAmount,
      }),
    );
  }
  async function reconcile(s: Scope, id: string) {
    const a = await get(s, id);
    if (
      a.state === "prepared" &&
      (await chain.height()) > a.ticket.lastValidBlockHeight
    ) {
      await store.expire(s, id);
      return result(await get(s, id));
    }
    if (!["submitted", "review", "reviewed"].includes(a.state) || !a.signature)
      return result(a);
    let observation = null;
    try {
      const receipt = await chain.receipt(a.signature);
      observation = outcome(a, receipt);
      // Expiry after dispatch prevents future execution; it does NOT prove non-fill.
    } catch {
      // Indeterminate RPC or incomplete evidence: never resubmit or mark as failed.
    }
    if (
      !observation &&
      (await chain.height().catch(() => 0)) > a.ticket.lastValidBlockHeight
    )
      observation = { state: "review" } as const;
    let snapshot;
    if (observation?.state === "filled") {
      const version = await store.revision(s);
      snapshot = {
        version,
        holding: balance(
          await chain.holdings(s.wallet),
          a.ticket.terms.tokenId.slice(6),
        ).toString(),
      };
    }
    const saved = await store.observe(
      s,
      id,
      a.signature,
      observation,
      snapshot,
    );
    ensure(saved, "unknown_attempt");
    return result(saved);
  }
  async function submit(s: Scope, id: string, detached: string) {
    await scope(s, "RECOVERY");
    const a = await get(s, id);
    if (a.state !== "prepared") return reconcile(s, id);
    const { terms, transaction, messageHash, lastValidBlockHeight } = a.ticket;
    await scope(s, terms.side);
    if ((await chain.height()) > lastValidBlockHeight) return reconcile(s, id);
    const freshMarket = await provider.market(terms.marketId);
    const freshMarketClose =
      Date.now() +
      Math.max(
        0,
        Math.min(
          freshMarket.closeTime,
          freshMarket.expirationTime ?? Infinity,
        ) *
          1000 -
          now(),
      );
    const fresh = termsFor(
      tradeIntent.strip().parse(terms),
      freshMarket,
      Math.floor(now() / 1000),
    );
    await assertMarket(freshMarket, chain.account);
    ensure(isDeepStrictEqual(terms, fresh), "market_changed");
    const checked = await inspectOrder(terms, a.ticket, chain.account, policy);
    ensure(checked.messageHash === messageHash, "message_changed");
    const payload = await assemble(
      transaction,
      s.wallet,
      messageHash,
      signature.parse(detached),
      policy,
      terms.cashConversion ? { terms, out: a.ticket.outAmount } : undefined,
    );
    if (terms.cashConversion) ensure(conversion, "not_allowed");
    // At most one refresh of the unsigned budget. No repeat signing or Lander call.
    async function claim() {
      const revision = await store.revision(s);
      const available = await funds(
        s,
        terms,
        transaction,
        a.ticket.minOutAmount,
        a.ticket.contextSlot,
      );
      if (a.ticket.requiredLamports)
        ensure(
          available.requiredLamports <= BigInt(a.ticket.requiredLamports),
          "fee_changed",
        );
      await scope(s, terms.side);
      if ((await chain.height()) > lastValidBlockHeight) {
        await store.expire(s, id);
        return false;
      }
      return store.claim(s, id, payload.signature, messageHash, terms, {
        ...available,
        revision,
        approvedUntil: freshMarketClose,
      });
    }
    const claimed = await claim()
      .catch(async (e) => {
        if (!(e instanceof WorldError) || e.code !== "world_budget_changed")
          throw e;
        return claim();
      })
      .catch(async (e) => {
        // A stale local budget is not a lost Lander acknowledgement. Retire only
        // a still-unsigned-on-server ticket. A concurrent submit wins the DB guard.
        if (
          e instanceof WorldError &&
          [
            "fee_changed",
            "insufficient_gas",
            "simulation_amount_mismatch",
          ].includes(e.code)
        ) {
          await store.expire(s, id);
        }
        throw e;
      });
    if (claimed) {
      try {
        if (terms.cashConversion && conversion)
          await conversion.dispatch(payload.encoded, payload.signature);
        else await provider.land(payload.encoded, payload.signature);
      } catch {
        /* Even a lost response must be reconciled by the original signature. */
      }
    } else {
      ensure((await get(s, id)).state !== "prepared", "new_review_required");
    }
    return reconcile(s, id);
  }
  return {
    prepare,
    submit,
    async pending(s: Scope, mint: string) {
      await scope(s, "RECOVERY");
      const id = await store.pending(s, address.parse(mint));
      return { attempt: id ? await reconcile(s, id) : null };
    },
    async acknowledge(s: Scope, id: string) {
      await scope(s, "RECOVERY");
      const current = await reconcile(s, id);
      if (current.state !== "review") return current;
      const a = await get(s, id);
      ensure(
        (await chain.height()) > a.ticket.lastValidBlockHeight,
        "attempt_in_progress",
      );
      const fundsRaw = balance(
        await chain.holdings(s.wallet),
        a.ticket.terms.inputMint,
      ).toString();
      await store.acknowledge(s, id);
      return { ...result(await get(s, id)), fundsRaw };
    },
    async quote(s: Scope, input: Intent) {
      const intent = tradeIntent.parse(input);
      ensure(intent.wallet === s.wallet, "wallet_mismatch");
      await scope(s, intent.side);
      const t = await resolve(intent);
      const { outAmount, minOutAmount, priceImpactPct } = await order(t, false);
      return { terms: t, outAmount, minOutAmount, priceImpactPct };
    },
    async status(s: Scope, id: string) {
      await scope(s, "RECOVERY");
      return reconcile(s, id);
    },
    async account(s: Scope) {
      await scope(s, "ACCOUNT");
      const recent = await store.recent(s);
      const balances = await portfolio(
        provider,
        s.wallet,
        () => chain.holdings(s.wallet),
        recent.map((r) => r.ticket.terms),
        store.markets,
      );
      return {
        ...balances,
        attempts: recent.slice(0, 100).map(result),
        moreAttempts: recent.length > 100,
      };
    },
    // Auto-redemption is performed by World. A refresh never signs, redeems
    // twice or treats a winning result as proof of a CASH transfer.
    async settle(s: Scope, cursor?: string, outcomeMint?: string) {
      await scope(s, "SETTLE");
      const version = await store.revision(s);
      const [recent, activity, assets] = await Promise.all([
        store.recent(s),
        provider.activity(s.wallet, cursor),
        chain.holdings(s.wallet),
      ]);
      const page = activityRows(activity);
      const payoutIncomplete = await verifyRedemptions(
        page.items,
        s.wallet,
        outcomeMint,
        chain.settlementReceipt,
      );
      const candidates = [
        ...recent.map((r) => r.ticket.terms),
        ...page.items.filter((item) => item.kind !== "swap"),
      ];
      const snapshot = await portfolio(
        provider,
        s.wallet,
        async () => assets,
        candidates,
        store.markets,
        true,
      );
      await store.sync(s, version, snapshot.positions, page.items);
      return {
        ...page,
        cashRaw: snapshot.cashRaw,
        partial: snapshot.partial || payoutIncomplete,
        payoutIncomplete,
        positions: snapshot.positions.filter((p) => p.sizeRaw !== "0"),
      };
    },
    async history(s: Scope, cursor?: string) {
      await scope(s, "ACCOUNT");
      return activityRows(await provider.activity(s.wallet, cursor));
    },
    // Bounded background read repair. There is deliberately no route back to submit.
    async recover() {
      const due = await store.due();
      let errors = 0;
      for (const { userId, wallet, id } of due) {
        try {
          await reconcile({ userId, wallet }, id);
        } catch {
          errors++;
        }
      }
      return { checked: due.length, errors };
    },
  };
}
export type WorldCore = ReturnType<typeof worldCore>;
