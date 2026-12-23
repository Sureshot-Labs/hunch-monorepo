import { PublicKey } from "@solana/web3.js";
import { tradeAccounts } from "./trade-simulation.js";
import {
  combineWorldFunds,
  planWorldBuy,
  type WorldTopUp,
  type SwapInput,
} from "../funding/planner/world-capacity.js";
import { CASH } from "./catalog.js";
import { USDC } from "./trade-contract.js";
import { SOLANA_NATIVE } from "../funding-providers/relay/rehearsal.js";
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
  sizeWorldCashBuy,
  type AccountReader,
  type SigningPolicy,
} from "./trade-signing.js";
import type { Attempt, Store, Scope } from "./trade-store.js";

export type Chain = {
  existingAccountCost?: (transaction: string) => Promise<bigint | null>;
  account: AccountReader;
  holdings: (wallet: string) => Promise<Holding[]>;
  height: () => Promise<number>;
  receipt: (signature: string) => Promise<unknown>;
  settlementReceipt?: (signature: string) => Promise<unknown>;
};
export type CoreOptions = {
  provider: Provider;
  sources?: (
    s: Scope,
    connected: string[],
    missing?: bigint,
    maximum?: bigint,
  ) => Promise<WorldTopUp[]>;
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
    walletAtaCreations?: readonly (string | undefined)[],
  ) => Promise<WalletBudget>;
  now?: () => number;
};

function result(a: Attempt) {
  const t = a.ticket;
  return {
    requestId: t.terms.requestId,
    state: a.state,
    ...(a.state === "expired" && t.stopReason
      ? { stopReason: t.stopReason }
      : {}),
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
const RECEIPT_PARALLELISM = 4;
const ACTIVITY_PAGE_SIZE = 50;
const RECEIPT_REFRESH_BUDGET_MS = 5000;

// Bulk refresh is best effort. A targeted lookup must reach every matching
// receipt on the provider's 50-row page, without unbounded RPC fan-out.
function redemptionCounts(
  items: readonly { signature: string; kind: string }[],
) {
  const counts = new Map<string, number>();
  for (const row of items)
    if (row.kind === "redeem")
      counts.set(row.signature, (counts.get(row.signature) ?? 0) + 1);
  return counts;
}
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
  const counts = redemptionCounts(items);
  const payable = outcomeMint
    ? own.filter((item) => item.tokenId === "world:" + outcomeMint)
    : own;
  const missing = payable.filter((item) => item.creditedRaw == null);
  const deadline = Date.now() + RECEIPT_REFRESH_BUDGET_MS;
  const limit = Math.min(
    missing.length,
    outcomeMint ? ACTIVITY_PAGE_SIZE : RECEIPT_PARALLELISM,
  );
  for (let offset = 0; offset < limit; offset += RECEIPT_PARALLELISM) {
    if (Date.now() >= deadline) break;
    await Promise.all(
      missing
        .slice(offset, Math.min(offset + RECEIPT_PARALLELISM, limit))
        .map(async (item) => {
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
  sources,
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
    walletAtaCreations?: readonly (string | undefined)[],
  ) {
    const [assets, limits] = await Promise.all([
      chain.holdings(s.wallet),
      budget(s, t, transaction, minOut, minContextSlot, walletAtaCreations),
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
    // A provider quote can contain inconsistent intermediate CASH amounts.
    // Discard it and revalidate one fresh unsigned quote against the same
    // intent. Never retry a save, signature, submission or balance movement.
    async function inspectFreshQuote() {
      const quote = sizeWorldCashBuy(terms, await order(terms, true));
      validateOrder(terms, quote);
      const inspected = await inspectOrder(terms, quote, chain.account, policy);
      return { quote, inspected };
    }
    const { quote, inspected } = await inspectFreshQuote().catch((error) => {
      if (
        terms.cashConversion ||
        !(error instanceof WorldError) ||
        error.code !== "quote_mismatch"
      )
        throw error;
      return inspectFreshQuote();
    });
    const { walletAtaCreations, ...checked } = inspected;
    const [estimated, reserved] = await Promise.all([
      funds(
        s,
        terms,
        checked.transaction,
        quote.minOutAmount,
        quote.contextSlot,
        walletAtaCreations,
      ),
      store.held(s, [terms.inputMint, SOLANA_NATIVE], undefined, terms),
    ]);
    verifyBudget(terms, {
      ...estimated,
      spendableRaw: estimated.spendableRaw - reserved(terms.inputMint),
      availableLamports: estimated.availableLamports - reserved(SOLANA_NATIVE),
    });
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
      await store.expire(s, id, "quote_expired");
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
    const ticket = a.ticket;
    async function prepareDispatch() {
      const { terms, transaction, messageHash, lastValidBlockHeight } = ticket;
      await scope(s, terms.side);
      if ((await chain.height()) > lastValidBlockHeight) {
        await store.expire(s, id, "quote_expired");
        return null;
      }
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
      const checked = await inspectOrder(terms, ticket, chain.account, policy);
      ensure(checked.messageHash === messageHash, "message_changed");
      const payload = await assemble(
        transaction,
        s.wallet,
        messageHash,
        signature.parse(detached),
        policy,
        terms.cashConversion ? { terms, out: ticket.outAmount } : undefined,
      );
      if (terms.cashConversion) ensure(conversion, "not_allowed");
      // At most one refresh of the unsigned budget. No repeat signing or Lander call.
      async function claim() {
        const revision = await store.revision(s);
        const available = await funds(
          s,
          terms,
          transaction,
          ticket.minOutAmount,
          ticket.contextSlot,
          checked.walletAtaCreations,
        );
        if (ticket.requiredLamports)
          ensure(
            available.requiredLamports <= BigInt(ticket.requiredLamports),
            "fee_changed",
          );
        await scope(s, terms.side);
        if ((await chain.height()) > lastValidBlockHeight) {
          return "quote_expired" as const;
        }
        return store.claim(s, id, payload.signature, messageHash, terms, {
          ...available,
          revision,
          approvedUntil: freshMarketClose,
        });
      }
      const claimed = await claim().catch(async (e) => {
        if (!(e instanceof WorldError) || e.code !== "world_budget_changed")
          throw e;
        return claim();
      });
      if (claimed === true) return payload;
      await store.expire(
        s,
        id,
        claimed === "quote_expired" ? claimed : "preflight_failed",
      );
      return null;
    }
    const payload = await prepareDispatch().catch(async (error) => {
      // Before dispatch only: the guarded UPDATE never retires a concurrent
      // claimant's signature, including an uncertain database commit.
      await store.expire(
        s,
        id,
        error instanceof WorldError && error.code === "simulation_not_ready"
          ? "simulation_not_ready"
          : "preflight_failed",
      );
      if ((await get(s, id)).state !== "expired") return null;
      throw error;
    });
    const terms = ticket.terms;
    if (payload) {
      try {
        if (terms.cashConversion && conversion)
          await conversion.dispatch(payload.encoded, payload.signature);
        else await provider.land(payload.encoded, payload.signature);
      } catch {
        /* Even a lost response must be reconciled by the original signature. */
      }
    }
    return reconcile(s, id);
  }
  async function activityWithCredits(
    s: Scope,
    activity: Parameters<typeof activityRows>[0],
  ) {
    const page = activityRows(activity);
    const recorded = await store.priorCredits(
      s,
      page.items
        .filter((item) => item.kind === "redeem" && item.receiver === s.wallet)
        .map((item) => item.id),
    );
    const counts = redemptionCounts(page.items);
    for (const row of page.items) {
      if (counts.get(row.signature) !== 1) continue;
      const match = recorded.find(
        (item) =>
          item.id === row.id &&
          item.tokenId === row.tokenId &&
          item.sharesRaw === row.sharesRaw,
      );
      if (match && row.kind === "redeem" && row.receiver === s.wallet)
        row.creditedRaw = match.creditedRaw;
    }
    return page;
  }
  return {
    prepare,
    submit,
    authorizeNetworkPayment: (s: Scope, side: "BUY" | "SELL") => scope(s, side),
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
    async quote(s: Scope, input: Intent, estimateNetwork = false) {
      const intent = tradeIntent.parse(input);
      ensure(intent.wallet === s.wallet, "wallet_mismatch");
      await scope(s, intent.side);
      const t = await resolve(intent);
      const quote = await order(t, estimateNetwork);
      const { outAmount, minOutAmount, priceImpactPct } = quote;
      const preview = { terms: t, outAmount, minOutAmount, priceImpactPct };
      if (!estimateNetwork) return preview;
      ensure(
        t.side === "BUY" && !t.cashConversion && chain.existingAccountCost,
        "bad_request",
      );
      validateOrder(t, quote);
      const checked = await inspectOrder(t, quote, chain.account, policy);
      // A bridge preview is underfunded by definition. Only use the message
      // fee if every token account is already initialized. Actual execution
      // still requires full simulation after credit, including rent and holds.
      const owner = tradeAccounts(t);
      const existing = await Promise.all(
        owner.accounts.map(async ({ ata, mint, program }) => {
          const info = await chain.account(ata);
          return (
            info?.owner === program &&
            info.data.length >= 165 &&
            info.data[108] === 1 &&
            info.data.subarray(0, 32).equals(mint.toBuffer()) &&
            info.data
              .subarray(32, 64)
              .equals(new PublicKey(t.wallet).toBuffer())
          );
        }),
      );
      if (!existing.every(Boolean)) return preview;
      const cost = await chain.existingAccountCost(checked.transaction);
      return { ...preview, minimumWalletLamports: cost?.toString() };
    },
    async capacity(
      s: Scope,
      input: Intent,
      mode: "max" | "half" | "amount",
      connected: string[],
    ) {
      const intent = tradeIntent.parse(input);
      ensure(
        intent.side === "BUY" &&
          intent.wallet === s.wallet &&
          !intent.fundingOperationId &&
          !intent.cashConversion &&
          intent.slippageBps === 100,
        "bad_request",
      );
      await scope(s, "BUY");
      const [market, account] = await Promise.all([
        provider.market(intent.marketId),
        this.account(s),
      ]);
      await assertMarket(market, chain.account);
      const terms = (i: Intent) =>
        termsFor(i, market, Math.floor(now() / 1000));
      terms(intent);
      ensure(
        account.availableCashRaw !== null && account.availableUsdcRaw !== null,
        "portfolio_unavailable",
      );
      const cash = BigInt(account.availableCashRaw),
        usdc = BigInt(account.availableUsdcRaw);
      const convert = async (amount: bigint, currency: SwapInput) => {
        const conversion = terms({
          ...intent,
          sourceRef: undefined,
          cashConversion: true,
          currency,
          amountRaw: amount.toString(),
        });
        return BigInt((await order(conversion, false)).minOutAmount);
      };
      const topUp = async (missing?: bigint, maximum?: bigint) =>
        sources ? sources(s, connected, missing, maximum) : [];
      // A provider outage must not remove local buying power. Re-plan the
      // rounded target: quoting Max itself for Half can fail on thin books.
      const preset = mode !== "amount";
      let sourcesUnavailable = false;
      const cap = preset
        ? await combineWorldFunds(
            cash,
            usdc,
            await topUp().catch(() => {
              sourcesUnavailable = true;
              return [];
            }),
            convert,
            true,
          )
        : null;
      const cents = 10_000n;
      const amount = cap
        ? (cap.total / (mode === "half" ? 2n : 1n) / cents) * cents
        : BigInt(intent.amountRaw);
      if (amount <= 0n) {
        // A failed remote lookup with no usable local fallback is unknown,
        // not proof the account needs another deposit.
        ensure(!sourcesUnavailable, "portfolio_unavailable");
        return { plan: null };
      }
      const direct = amount <= cash || amount <= usdc;
      const plan = direct
        ? {
            initialUsdc: usdc,
            total: amount,
            routes: [],
            swapRaw: 0n,
            swapInput: undefined,
          }
        : mode === "max"
          ? cap
          : await planWorldBuy(amount, cash, usdc, convert, topUp);
      // A USDC-only shortfall is quoted by the normal trade_shortfall path.
      const checked =
        plan ??
        (mode === "half" &&
        cap &&
        cap.routes.reduce((sum, row) => sum + row.minimum, usdc) >= amount
          ? {
              initialUsdc: usdc,
              total: amount,
              routes: [],
              swapRaw: 0n,
              swapInput: undefined,
            }
          : null);
      if (!checked) return { plan: null };
      const currency =
        checked.swapRaw > 0n
          ? checked.swapInput === "CASH"
            ? "USDC"
            : "CASH"
          : amount <= cash
            ? "CASH"
            : "USDC";
      const buy = terms({ ...intent, amountRaw: amount.toString(), currency });
      validateOrder(buy, await order(buy, false));
      return {
        plan: {
          ...checked,
          total: amount.toString(),
          initialUsdc: checked.initialUsdc.toString(),
          swapRaw: checked.swapRaw.toString(),
          routes: checked.routes.map((route) => ({
            ...route,
            minimum: route.minimum.toString(),
          })),
        },
      };
    },
    async status(s: Scope, id: string) {
      await scope(s, "RECOVERY");
      return reconcile(s, id);
    },
    async account(s: Scope) {
      await scope(s, "ACCOUNT");
      const recent = await store.recent(s);
      const assets = chain.holdings(s.wallet);
      const [balances, reserved] = await Promise.all([
        portfolio(
          provider,
          s.wallet,
          () => assets,
          recent.map((r) => r.ticket.terms),
          store.markets,
        ),
        store.held(s, [CASH, USDC, SOLANA_NATIVE]),
      ]);
      const associated = new Map(
        (await assets.catch(() => [])).map((asset) => [
          asset.mint,
          asset.associatedRaw,
        ]),
      );
      const net = (raw: string | null, mint: string) => {
        if (raw === null || balances.usdcRaw === null) return null;
        const remaining = BigInt(associated.get(mint) ?? raw) - reserved(mint);
        return (remaining > 0n ? remaining : 0n).toString();
      };
      return {
        ...balances,
        availableCashRaw: net(balances.cashRaw, CASH),
        availableUsdcRaw: net(balances.usdcRaw, USDC),
        positions: balances.positions.map((p) => ({
          ...p,
          availableRaw: net(p.sizeRaw, p.tokenId.slice(6)),
        })),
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
      const page = await activityWithCredits(s, activity);
      const missingReceipt = await verifyRedemptions(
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
      // A stale event or a sibling can invalidate a proposed credit. Reflect
      // the committed ledger, never the transient observation.
      const persisted = await activityWithCredits(s, activity);
      for (const row of page.items)
        if (row.kind === "redeem")
          row.creditedRaw =
            persisted.items.find((saved) => saved.id === row.id)?.creditedRaw ??
            null;
      const payoutIncomplete =
        missingReceipt ||
        page.items.some(
          (item) =>
            item.kind === "redeem" &&
            item.receiver === s.wallet &&
            item.creditedRaw == null &&
            (!outcomeMint || item.tokenId === "world:" + outcomeMint),
        );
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
      return activityWithCredits(s, await provider.activity(s.wallet, cursor));
    },
    async expireUnsigned() {
      if (!(await store.hasUnsignedPreparations())) return 0;
      return store.expireUnsignedBefore(await chain.height());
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
      for (const row of await store.dueFillTimes()) {
        try {
          const owner = { userId: row.userId, wallet: row.wallet };
          const attempt = await get(owner, row.id);
          if (attempt.signature !== row.signature || attempt.state !== "filled")
            continue;
          const proof = outcome(attempt, await chain.receipt(row.signature));
          if (proof?.state === "filled" && proof.blockTime != null)
            await store.saveFillTime(owner, row.signature, proof.blockTime);
        } catch {
          errors++;
        }
      }
      for (const row of await store.dueCopies()) {
        try {
          const owner = { userId: row.userId, wallet: row.wallet };
          const attempt = await get(owner, row.id);
          if (attempt.signature !== row.signature) continue;
          if (attempt.state === "reviewed" && row.expired) {
            await store.repairCopy(owner, row.signature, null);
          } else if (attempt.state === "filled") {
            const evidence = outcome(
              attempt,
              await chain.receipt(row.signature),
            );
            if (evidence?.state === "filled" && evidence.blockTime != null)
              await store.repairCopy(owner, row.signature, evidence);
          }
        } catch {
          errors++;
        }
      }
      const receipt = chain.settlementReceipt;
      if (receipt) {
        const batch = await store.duePayouts();
        await Promise.all(
          batch.map(async (item) => {
            try {
              const owner = { userId: item.userId, wallet: item.wallet };
              await scope(owner, "SETTLE");
              const credit = redemptionCredit(
                owner.wallet,
                item,
                await receipt(signature.parse(item.signature)),
              );
              if (credit !== null)
                await store.saveCredit(owner, { ...item, creditedRaw: credit });
            } catch {
              errors++;
            }
          }),
        );
      }
      return { checked: due.length, errors };
    },
  };
}
export type WorldCore = ReturnType<typeof worldCore>;
