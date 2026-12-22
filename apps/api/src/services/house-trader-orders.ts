import { randomBytes } from "node:crypto";
import type { Pool } from "@hunch/infra";
import { ethers } from "ethers";
import {
  adverseEntry,
  houseExitEconomics,
  houseBuySlippage,
  costBasisForShares,
  priceExit,
  usdRaw,
  type HouseTraderPolicy,
} from "./house-trader-policy.js";
import {
  boundary,
  finish,
  finishHouseZeroFill,
  houseBuyEligibility,
  houseBuyCapacity,
  houseBuyCapReason,
  houseSellPosition,
  reserveBuy,
  type Account,
  type Action,
} from "./house-trader-store.js";
import { houseModel } from "./house-trader-ai.js";
import {
  houseTrail,
  readHouseTrail,
  advanceHouseTrailSql,
} from "./house-trader-trailing.js";
import {
  houseExecutableBuyMenu,
  houseSizeFailure,
  profitableHouseEntry,
} from "./house-trader-buy-menu.js";
import { houseSourceMovements } from "./house-trader-source.js";
import { houseExitBasis } from "./house-trader-exit-retry.js";
import {
  exactNews,
  originalHouseSignal,
  recentHouseEvidenceSql,
} from "./house-trader-facts.js";
import type { HouseWallet } from "./house-trader-wallet.js";
import { signHouseOrder } from "./polymarket-order-signature.js";
import {
  assertPolymarketFokDepth,
  exactPolymarketBook,
  signedFokFeeStillCovered,
  calculatePolymarketQuote,
  loadPolymarketQuoteContext,
  PolymarketQuoteError,
  quotePolymarketMarketBuyWithinBudget,
} from "./polymarket-quote.js";
import {
  reconcilePolymarketTerminalOrder,
  invalidatePolymarketCredentialsForInvalidApiKey,
  submitPolymarketClientSignedOrder,
  syncPolymarketBalanceAllowanceRoute,
} from "./polymarket-trading-execution-service.js";
import { syncPolymarketTradesForSigner } from "./positions-sync.js";
import { venueLifecycleAllowsTradingAction } from "./venue-lifecycle.js";
import { AuthService } from "../auth.js";
import { env } from "../env.js";
import {
  fetchPolymarketOrderByHash,
  fetchPolymarketTrades,
} from "./polymarket-clob-l2.js";
import { readPolymarketFillCandidates } from "./verified-buy-polymarket-provider.js";
import { EvidenceBudgetExhausted } from "./verified-buy.js";
import { fetchEmbeddedEthereumTransactionReceipt } from "./embedded-ethereum.js";
import {
  parsePolymarketAssetContext,
  type PolymarketAssetContext,
} from "@hunch/shared";
import { houseTradeReceipt } from "./house-trader-receipts.js";
import {
  HOUSE_MAX_FILL_EVIDENCE,
  houseAcknowledgedTransactionHashes,
  houseTradeHistoryQuery,
  locateHouseExecution,
  readHouseStoredOrder,
  readHouseTransactionHashes,
  resolveHouseFillLocators,
  verifyHouseFokReceipts,
} from "./house-trader-fill-evidence.js";
import { storeOrder } from "../repos/orders-repo.js";

export async function trackedShares(
  pool: Pool,
  accountId: string,
  positionId: string,
  token: string,
) {
  const {
    rows: [row],
  } = await pool.query<{ entryShares: string | null; exited: string }>(
    `select entry.result->>'fillSharesRaw' as "entryShares",
      coalesce((select sum((exit_row.result->>'fillSharesRaw')::numeric) from house_trader_actions exit_row
        where exit_row.account_user_id=$1 and exit_row.request->>'positionId'=$2
          and exit_row.state='done' and exit_row.kind in ('sell','redeem')),0)::text as exited
       from house_trader_actions entry where entry.id=$2::uuid and entry.account_user_id=$1
         and entry.token_id=$3 and entry.kind='buy' and entry.state='filled'`,
    [accountId, positionId, token],
  );
  return row?.entryShares ? BigInt(row.entryShares) - BigInt(row.exited) : 0n;
}

export async function contextFor(
  pool: Pool,
  job: Action,
  held?: PolymarketAssetContext,
) {
  if (!job.token_id || !job.market_id || !job.outcome)
    throw new Error("instrument_missing");
  const context = await loadPolymarketQuoteContext(pool, {
    tokenId: job.token_id,
    freshBook: true,
  });
  const instrument = context.assetContext;
  if (
    instrument &&
    !exactPolymarketBook(context.bookSnapshot?.payload, instrument)
  )
    throw new PolymarketQuoteError(
      502,
      "Book does not identify this asset",
      "invalid_orderbook",
    );
  if (
    !instrument ||
    instrument.marketId !== job.market_id ||
    instrument.assetId !== job.token_id ||
    instrument.outcomeIndex !== (job.outcome === "YES" ? 0 : 1)
  )
    throw new Error("instrument_changed");
  if (
    held &&
    JSON.stringify(parsePolymarketAssetContext(instrument)) !==
      JSON.stringify(parsePolymarketAssetContext(held))
  )
    throw new Error("position_binding_changed");
  const priorContract = job.result.positionContract;
  if (priorContract && priorContract !== instrument.positionContract)
    throw new Error("instrument_generation_changed");
  if (
    job.kind === "buy" &&
    typeof job.request.generation === "string" &&
    job.request.generation !==
      `${instrument.chainId}:${instrument.positionContract.toLowerCase()}:${instrument.protocolVersion}`
  )
    throw new Error("instrument_generation_changed");
  return { context, instrument };
}

export async function evidenceFor(
  pool: Pool,
  market: string,
  event: string | null,
) {
  const { rows } = await pool.query<{
    id: string;
    text: string;
    at: Date;
    created_at: Date;
    urls: unknown;
    fact: unknown;
    fact_sources: unknown;
    market: string | null;
    direction: string | null;
  }>(recentHouseEvidenceSql, [market, event]);
  return rows.map(
    ({
      id,
      at,
      created_at,
      text,
      urls,
      fact,
      fact_sources,
      market,
      direction,
    }) => ({
      id,
      at: at.toISOString(),
      createdAt: created_at.toISOString(),
      text,
      market,
      sourceDirection: direction,
      savedNews: exactNews(
        fact,
        fact_sources,
        Math.min(at.getTime(), Date.now()),
      ),
      citations: Array.isArray(urls)
        ? urls
            .filter(
              (e) =>
                e &&
                typeof e === "object" &&
                (e.publishedAt == null ||
                  Date.parse(e.publishedAt) <=
                    Math.min(at.getTime(), Date.now())),
            )
            .slice(0, 2)
            .map((entry) => ({
              publishedAt:
                typeof entry.publishedAt === "string"
                  ? entry.publishedAt.slice(0, 40)
                  : null,
              url:
                typeof entry?.url === "string" ? entry.url.slice(0, 200) : null,
              title:
                typeof entry?.title === "string"
                  ? entry.title.slice(0, 100)
                  : null,
            }))
        : [],
    }),
  );
}

export function indicativeSellQuote(
  context: Awaited<ReturnType<typeof loadPolymarketQuoteContext>>,
  token: string,
  amount: bigint,
  policy: HouseTraderPolicy,
) {
  if (
    !context.orderbook.bids.some(
      (b) =>
        Number.isFinite(b.price) &&
        b.price > 0 &&
        b.price < 1 &&
        Number.isFinite(b.size) &&
        b.size > 0,
    )
  )
    throw new PolymarketQuoteError(
      502,
      "No observed executable bid",
      "missing_top_of_book",
    );
  const q = calculatePolymarketQuote({
    context,
    tokenId: token,
    side: "SELL",
    orderType: "FOK",
    amountType: "shares",
    amountSharesRawInput: amount,
    slippageBps: policy.slippageBps,
    strictSlippage: true,
  });
  if (
    q.bestBid === null ||
    q.bestBid <= 0 ||
    q.bestBid >= 1 ||
    sellNet(q) <= 0n ||
    BigInt(q.makerAmount) <= 0n
  )
    throw new PolymarketQuoteError(
      502,
      "No positive liquidation quote",
      "missing_top_of_book",
    );
  return q;
}

export function sellQuote(
  context: Awaited<ReturnType<typeof loadPolymarketQuoteContext>>,
  token: string,
  amount: bigint,
  policy: HouseTraderPolicy,
) {
  const quote = indicativeSellQuote(context, token, amount, policy);
  assertPolymarketFokDepth(context.orderbook, quote);
  return quote;
}

export function sellNet(
  quote: Pick<
    ReturnType<typeof sellQuote>,
    "takerAmount" | "totalFeeEstimateRaw"
  >,
) {
  return BigInt(quote.takerAmount) - BigInt(quote.totalFeeEstimateRaw);
}

export function houseSellTermsPreserved(
  before: Pick<
    ReturnType<typeof sellQuote>,
    "makerAmount" | "takerAmount" | "totalFeeEstimateRaw"
  >,
  after: typeof before,
) {
  const previousShares = BigInt(before.makerAmount),
    newShares = BigInt(after.makerAmount);
  return (
    previousShares > 0n &&
    newShares > 0n &&
    sellNet(after) * previousShares >= sellNet(before) * newShares
  );
}

export function houseBuyTermsPreserved(
  before: Pick<
    ReturnType<typeof sellQuote>,
    "totalRequiredUsdcRaw" | "takerAmount"
  >,
  after: typeof before,
) {
  if (!before.totalRequiredUsdcRaw || !after.totalRequiredUsdcRaw) return false;
  const prev = BigInt(before.takerAmount),
    qty = BigInt(after.takerAmount);
  return (
    prev > 0n &&
    qty > 0n &&
    BigInt(after.totalRequiredUsdcRaw) * prev <=
      BigInt(before.totalRequiredUsdcRaw) * qty
  );
}

// Old levels are only used to compare unit economics after a model round trip.
// Return comparison fields, never an executable quote, order, or signing context.
export function decisionSellTerms(
  book: Parameters<typeof sellQuote>[0],
  token: string,
  amount: bigint,
  policy: HouseTraderPolicy,
) {
  const { makerAmount, takerAmount, totalFeeEstimateRaw } = sellQuote(
    { ...book, bookSnapshot: undefined },
    token,
    amount,
    policy,
  );
  return { makerAmount, takerAmount, totalFeeEstimateRaw };
}
function decisionBuyTerms(
  book: Parameters<typeof sellQuote>[0],
  token: string,
  amount: bigint,
  policy: HouseTraderPolicy,
) {
  const { totalRequiredUsdcRaw, takerAmount } =
    quotePolymarketMarketBuyWithinBudget({
      context: { ...book, bookSnapshot: undefined },
      tokenId: token,
      budgetRaw: amount,
      executableFundsRaw: amount,
      minimumNominalRaw: 1_000_000n,
      slippageBps: policy.slippageBps,
    });
  return { totalRequiredUsdcRaw, takerAmount };
}
export { thinHouseBuyBudget } from "./house-trader-buy-menu.js";
export function houseSellExamples(
  book: Parameters<typeof sellQuote>[0],
  token: string,
  available: bigint,
  policy: HouseTraderPolicy,
) {
  const sample = (sellBps: number) => {
    try {
      const q = sellQuote(
        book,
        token,
        (available * BigInt(sellBps)) / 10000n,
        policy,
      );
      return {
        sellBps,
        depthVerified: true,
        sharesRaw: q.makerAmount,
        signedFloor: q.price,
        estimatedNetRaw: sellNet(q).toString(),
      };
    } catch (e) {
      if (
        !(e instanceof PolymarketQuoteError) ||
        (e.reason !== "amount_too_small" && e.reason !== "no_liquidity")
      )
        throw e;
      return { sellBps, depthVerified: false, reason: e.reason };
    }
  };
  const rows = [
    ...new Set([policy.aiMaxSellBps, Math.floor(policy.aiMaxSellBps / 2)]),
  ]
    .filter((n) => n > 0)
    .map(sample);
  if (
    rows.length &&
    !rows.some((r) => r.depthVerified) &&
    rows.some((r) => r.reason === "no_liquidity")
  ) {
    let lo = 1,
      hi = policy.aiMaxSellBps - 1,
      found: ReturnType<typeof sample> | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1,
        trial = sample(mid);
      if (trial.depthVerified) {
        found = trial;
        lo = mid + 1;
      } else if (trial.reason === "amount_too_small") lo = mid + 1;
      else if (trial.reason === "no_liquidity") hi = mid - 1;
      else break;
    }
    if (found) rows.push(found);
  }
  return rows;
}

export function assertHouseExitAuthority(
  expected: string | null,
  actual: string | null,
) {
  if (actual !== expected) throw new Error("exit_trigger_changed");
}
export async function assertHouseFokBeforeSubmit(
  context: Awaited<ReturnType<typeof loadPolymarketQuoteContext>>,
  quote: ReturnType<typeof sellQuote>,
  refresh: () => Promise<
    Awaited<ReturnType<typeof loadPolymarketQuoteContext>>
  >,
  authorize?: (book: typeof context) => Promise<void>,
) {
  const isFresh = (book: typeof context) => {
    const expires = Date.parse(book.bookSnapshot?.expiresAt ?? "");
    return Number.isFinite(expires) && expires > Date.now();
  };
  const current = isFresh(context) ? context : await refresh();
  if (!current.bookSnapshot || !isFresh(current))
    throw new PolymarketQuoteError(
      502,
      "Orderbook expired before submission",
      "stale_orderbook",
    );
  // Keep the already signed amounts and limit. A refreshed book may prove
  // they cannot be filled; it must never reprice or replace the order.
  if (
    current !== context &&
    (current.feePolicySnapshot.builderCode !==
      context.feePolicySnapshot.builderCode ||
      !signedFokFeeStillCovered(current, quote))
  )
    throw new PolymarketQuoteError(
      409,
      "Signed fee allowance no longer applies",
      "fee_unavailable",
    );
  assertPolymarketFokDepth(current.orderbook, quote);
  if (authorize) await authorize(current);
  return current.bookSnapshot.expiresAt;
}

export async function doTrade(
  pool: Pool,
  wallet: HouseWallet,
  a: Account,
  job: Action,
) {
  const auto = job.request.automatic === true;
  if (
    !a.deposit_wallet ||
    !a.settings ||
    !job.token_id ||
    !job.market_id ||
    (auto && (!a.active || a.revision !== job.revision))
  )
    return finish(pool, job, "skipped", "strategy_changed_or_paused");
  const side = job.kind === "buy" ? "BUY" : "SELL";
  if (side === "BUY") {
    const diagnostics: Record<string, unknown> = {};
    const reason = await houseBuyEligibility(pool, a, job, (details) => {
      diagnostics.closeWindow = details;
    });
    if (reason) return finish(pool, job, "skipped", reason, diagnostics);
  }
  if (
    !(await venueLifecycleAllowsTradingAction(pool, "polymarket", side, {
      automation: auto,
    }))
  )
    return finish(pool, job, "skipped", "venue_disabled");
  const uncertain = await pool.query(
    `select 1 from house_trader_actions where account_user_id=$1 and id<>$2
       and state in ('submitting','submitted') and
         ((kind='withdraw' and coalesce(result->>'phase','')<>'sweep') or token_id=$4 or ($3='BUY' and kind='setup')) limit 1`,
    [a.user_id, job.id, side, job.token_id],
  );
  if (uncertain.rows.length)
    return finish(pool, job, "skipped", "outstanding_submission");
  const policy = a.settings;
  const position = side === "SELL" ? await houseSellPosition(pool, job) : null;
  const held =
    position && parsePolymarketAssetContext(position.result.assetContext);
  if (side === "SELL" && !held)
    return finish(pool, job, "skipped", "position_binding_unavailable");
  const trackedSource =
    side === "BUY"
      ? policy.aiEntry
        ? job
        : null
      : auto && job.request.trigger === "ai" && policy.aiExit
        ? position
        : null;
  const sourceMovement = trackedSource
    ? ((
        await houseSourceMovements(pool, [trackedSource], {
          rpcUrl: env.polygonRpcUrl,
          timeoutMs: env.polygonRpcTimeoutMs,
        }).catch(() => null)
      )?.get(trackedSource.id) ?? null)
    : null;
  if (
    side === "BUY" &&
    policy.aiEntry &&
    sourceMovement?.state !== "retained"
  ) {
    return finish(
      pool,
      job,
      "skipped",
      sourceMovement ? "signal_source_reduced" : "signal_source_unverified",
    );
  }
  let { context, instrument } = await contextFor(pool, job, held ?? undefined);
  const token = job.token_id;
  let quote: ReturnType<typeof sellQuote>;
  let manualLotBefore: bigint | null = null;
  let recheckExit: ((book: typeof context) => Promise<void>) | undefined;
  let decisionReason = auto
    ? String(job.request.trigger ?? "signal")
    : "manual_sell";
  if (side === "BUY") {
    const balance = await wallet.balance(a.deposit_wallet);
    const policyForBook = (book: typeof context) => ({
      ...policy,
      slippageBps: houseBuySlippage(
        book.orderbook.asks,
        Number(job.request.entry),
        policy,
      ),
    });
    let size = usdRaw(policy.fixedBuyUsd);
    let buyAtDecision: ReturnType<typeof decisionBuyTerms> | null = null;
    if (policy.aiEntry) {
      const oldBook = context;
      const decisionPolicy = policyForBook(oldBook);
      const min = usdRaw(policy.minAiBuyUsd);
      const usage = await houseBuyCapacity(pool, job, policy, balance);
      const blocked = houseBuyCapReason(usage, min);
      if (blocked) return finish(pool, job, "skipped", blocked);
      const ceiling = Object.values(usage.capacity).reduce((a, b) =>
        a < b ? a : b,
      );
      const { buyExamples, samples } = houseExecutableBuyMenu(
        oldBook,
        token,
        Number(job.request.entry),
        min,
        size,
        ceiling,
        decisionPolicy,
      );
      const tentative = samples.get(size) ?? samples.values().next().value;
      if (!tentative) {
        const failure = houseSizeFailure(
          buyExamples.at(-1)?.reason,
          oldBook.orderbook.asks,
          Number(job.request.entry),
          ceiling,
          decisionPolicy,
          !auto ||
            job.result.sizeRecheck === true ||
            job.reference != null ||
            job.result.aiChoice != null,
        );
        return finish(
          pool,
          job,
          failure.retry ? "queued" : "skipped",
          failure.reason,
          {
            ...(failure.retry ? { sizeRecheck: true } : {}),
            sizeDiagnostic: { ...failure, ceilingRaw: String(ceiling) },
          },
        );
      }
      const { decision: model, reason: unavailable } = await houseModel(
        pool,
        job,
        policy,
        "entry",
        {
          side: job.outcome,
          signalId: job.request.noteId,
          signalPublishedAt: job.request.publishedAt,
          sourceMovement,
          entryAsk: job.request.entry,
          quote: tentative.price,
          bestAsk: tentative.bestAsk,
          bestBid: tentative.bestBid,
          bookObservedAt: context.bookSnapshot?.observedAt ?? null,
          ...((await originalHouseSignal(pool, job)) ?? {
            originalSignal: null,
            currentContractRules: null,
          }),
          buyExamples,
          balanceRaw: balance.toString(),
          remainingBudgetRaw: Object.fromEntries(
            Object.entries(usage.capacity).map(([k, v]) => [k, String(v)]),
          ),
          category: job.request.category,
          closesAt: job.request.closesAt,
          evidence: await evidenceFor(pool, job.market_id, job.event_id),
        },
        undefined,
        context.bookSnapshot?.expiresAt,
      );
      if (!model || model.action !== "buy")
        return finish(pool, job, "skipped", model?.reason ?? unavailable);
      size = usdRaw(model.buyUsd);
      if (
        size < usdRaw(policy.minAiBuyUsd) ||
        size > usdRaw(policy.maxOrderUsd)
      )
        return finish(pool, job, "skipped", "ai_size_outside_limits");
      const capacityReason = houseBuyCapReason(usage, size);
      if (capacityReason) return finish(pool, job, "skipped", capacityReason);
      buyAtDecision =
        samples.get(size) ??
        decisionBuyTerms(oldBook, token, size, decisionPolicy);
      if (
        model.reason !== "supports_signal" ||
        !profitableHouseEntry(model.probabilityFloorBps, buyAtDecision)
      )
        return finish(pool, job, "skipped", "ai_entry_edge_unconfirmed");
      decisionReason = model.reason;
      ({ context, instrument } = await contextFor(pool, job));
    }
    quote = quotePolymarketMarketBuyWithinBudget({
      context,
      tokenId: token,
      budgetRaw: size,
      executableFundsRaw: size < balance ? size : balance,
      slippageBps: policyForBook(context).slippageBps,
      minimumNominalRaw: 1_000_000n,
    });
    const signedPrice = Number(quote.makerAmount) / Number(quote.takerAmount);
    if (buyAtDecision && !houseBuyTermsPreserved(buyAtDecision, quote))
      return finish(pool, job, "skipped", "ai_entry_quote_changed");
    if (
      adverseEntry(signedPrice, Number(job.request.entry), policy.maxAdverseBps)
    )
      return finish(pool, job, "skipped", "price_moved");
    const spend = BigInt(quote.totalRequiredUsdcRaw ?? "0");
    if (spend <= 0n || spend > size)
      return finish(pool, job, "skipped", "invalid_or_expired_quote");
    const why = await reserveBuy(pool, job, spend, balance);
    if (why) return finish(pool, job, "skipped", why);
  } else {
    const observed = await wallet.position(
      a.deposit_wallet,
      instrument.positionContract,
      token,
    );
    if (typeof job.request.positionId !== "string")
      return finish(pool, job, "skipped", "position_not_found");
    const tracked = await trackedShares(
      pool,
      a.user_id,
      job.request.positionId,
      token,
    );
    const available = observed < tracked ? observed : tracked;
    if (!auto) manualLotBefore = tracked;
    if (available <= 0n)
      return finish(pool, job, "skipped", "no_sellable_position");
    let amount = auto ? available : usdRaw(String(job.request.shares));
    let decisionQuote: ReturnType<typeof decisionSellTerms> | null = null;
    const basis =
      auto && position
        ? {
            raw: String(position.result.cashDeltaRaw),
            units: String(position.result.fillSharesRaw),
          }
        : null;
    const remainingCost = basis
      ? costBasisForShares(-BigInt(basis.raw), BigInt(basis.units), available)
      : null;
    if (auto && remainingCost === null)
      return finish(pool, job, "skipped", "position_cost_unavailable");
    const hardConfigured =
      policy.takeProfitBps !== null ||
      policy.stopLossBps !== null ||
      policy.trailArmBps != null;
    let peakValue = position?.result.trailingPeak ?? null;
    const exitCause = (full: ReturnType<typeof sellQuote>) => {
      const currentCost =
        basis &&
        costBasisForShares(
          -BigInt(basis.raw),
          BigInt(basis.units),
          BigInt(full.makerAmount),
        );
      return currentCost === null
        ? null
        : (priceExit(sellNet(full), currentCost, policy) ??
            (houseTrail(
              sellNet(full),
              currentCost,
              readHouseTrail(peakValue, job.revision),
              policy,
            ).triggered
              ? "trailing_stop"
              : null));
    };
    const hardOnBook = async (book: typeof context) => {
      if (!hardConfigured || !basis || !position) return null;
      const full = indicativeSellQuote(book, token, available, policy);
      try {
        assertPolymarketFokDepth(book.orderbook, full);
      } catch (e) {
        if (e instanceof PolymarketQuoteError && e.reason === "no_liquidity")
          return null;
        throw e;
      }
      const cost = costBasisForShares(
        -BigInt(basis.raw),
        BigInt(basis.units),
        BigInt(full.makerAmount),
      );
      const high = houseTrail(
        sellNet(full),
        cost ?? 0n,
        readHouseTrail(peakValue, job.revision),
        policy,
      ).newPeak;
      if (high !== null) {
        if (!(Date.parse(book.bookSnapshot?.expiresAt ?? "") > Date.now()))
          throw new Error("stale_orderbook");
        const next = { revision: job.revision, multipleBps: high };
        const updated = await pool.query(advanceHouseTrailSql, [
          position.id,
          a.user_id,
          job.revision,
          next,
          peakValue,
        ]);
        if (updated.rowCount !== 1) throw new Error("exit_trigger_changed");
        peakValue = next;
      }
      return exitCause(full);
    };
    let hard = auto ? await hardOnBook(context) : null;
    if (auto && job.request.trigger === "ai" && !hard) {
      if (!policy.aiExit) return finish(pool, job, "skipped", "ai_disabled");
      const full = indicativeSellQuote(context, token, available, policy);
      const evidence = await evidenceFor(pool, job.market_id, job.event_id);
      const sellExamples = houseSellExamples(context, token, available, policy);
      if (!sellExamples.some((s) => s.depthVerified))
        return finish(
          pool,
          job,
          "skipped",
          sellExamples.some((s) => s.reason === "no_liquidity")
            ? "no_liquidity"
            : "no_executable_exit_size",
        );
      const { decision: model, reason: unavailable } = await houseModel(
        pool,
        job,
        policy,
        "exit",
        {
          side: job.outcome,
          bestBid: full.bestBid,
          bestAsk: full.bestAsk,
          signedFloor: full.price,
          sellExamples,
          sourceMovement,
          closesAt: position?.request.closesAt ?? null,
          ...((await originalHouseSignal(pool, position)) ?? {
            originalSignal: null,
            currentContractRules: null,
          }),
          bookObservedAt: context.bookSnapshot?.observedAt ?? null,
          entryReason: position?.result.decisionReason ?? null,
          indicativeFullNetRaw: sellNet(full).toString(),
          exitComparison: houseExitEconomics(
            sellNet(full),
            BigInt(full.makerAmount),
            basis
              ? costBasisForShares(
                  -BigInt(basis.raw),
                  BigInt(basis.units),
                  BigInt(full.makerAmount),
                )
              : null,
            job.request.previousNetPriceBps,
          ),
          sharesRaw: available.toString(),
          entryCostRaw: remainingCost?.toString(),
          evidence,
        },
        houseExitBasis(
          evidence,
          Number((sellNet(full) * 10000n) / BigInt(full.makerAmount)),
          sourceMovement?.state,
        ),
        context.bookSnapshot?.expiresAt,
      );
      const decisionBook = context;
      if (hardConfigured || model?.action === "sell") {
        ({ context, instrument } = await contextFor(
          pool,
          job,
          held ?? undefined,
        ));
        hard = await hardOnBook(context);
      }
      if (!hard) {
        if (!model || model.action !== "sell")
          return finish(pool, job, "skipped", model?.reason ?? unavailable);
        if (model.sellBps <= 0 || model.sellBps > policy.aiMaxSellBps)
          return finish(pool, job, "skipped", "ai_exit_outside_limits");
        amount = (available * BigInt(model.sellBps)) / 10_000n;
        decisionQuote = decisionSellTerms(decisionBook, token, amount, policy);
        decisionReason = model.reason;
      }
    }
    if (amount <= 0n || amount > available)
      return finish(pool, job, "skipped", "shares_changed");
    quote = sellQuote(context, token, amount, policy);
    if (decisionQuote && !houseSellTermsPreserved(decisionQuote, quote))
      return finish(pool, job, "skipped", "ai_exit_quote_changed");
    if (BigInt(quote.makerAmount) > amount || sellNet(quote) <= 0n)
      return finish(pool, job, "skipped", "sell_quote_unavailable");
    if (auto && (job.request.trigger === "price" || hard)) {
      const cause = exitCause(quote);
      if (!cause) return finish(pool, job, "skipped", "exit_threshold_not_met");
      decisionReason = cause;
    }
    if (auto && hardConfigured) {
      const expected =
        job.request.trigger === "price" || hard ? decisionReason : null;
      recheckExit = async (book) =>
        assertHouseExitAuthority(expected, await hardOnBook(book));
    }
    if (!auto) {
      if (!job.request.confirmedBy)
        return finish(pool, job, "review", "confirm_preview", {
          quote: {
            netRaw: sellNet(quote).toString(),
            shares: quote.makerAmount,
            price: quote.price,
            positionContract: instrument.positionContract,
          },
        });
      const preview = job.result.quote as
        | { netRaw: string; positionContract: string; shares: string }
        | undefined;
      if (
        !preview ||
        preview.positionContract !== instrument.positionContract ||
        preview.shares !== quote.makerAmount ||
        sellNet(quote) < BigInt(preview.netRaw)
      )
        return finish(pool, job, "skipped", "sell_preview_changed");
    }
  }
  const order = {
    salt: BigInt(`0x${randomBytes(6).toString("hex")}`).toString(),
    maker: a.deposit_wallet,
    signer: a.deposit_wallet,
    tokenId: token,
    side: side === "BUY" ? 0 : 1,
    makerAmount: quote.makerAmount,
    takerAmount: quote.takerAmount,
    signatureType: 3,
    timestamp: Date.now().toString(),
    metadata: ethers.ZeroHash,
    builder: context.feePolicySnapshot.builderCode ?? ethers.ZeroHash,
  };
  const signature = await signHouseOrder(wallet.key, {
    order,
    exchange: instrument.exchangeAddress,
    version: instrument.orderDomainVersion,
  });
  const allowance = await syncPolymarketBalanceAllowanceRoute({
    userId: a.user_id,
    signer: wallet.key.address,
    body:
      side === "BUY"
        ? { assetType: "COLLATERAL", signatureType: 3 }
        : {
            assetType: instrument.conditionalAssetType,
            assetContext: instrument,
            tokenId: token,
            signatureType: 3,
          },
  });
  if (!allowance.ok)
    return finish(pool, job, "skipped", "venue_balance_sync_unavailable");
  const result = await submitPolymarketClientSignedOrder({
    pool,
    signer: wallet.key.address,
    userId: a.user_id,
    body: {
      order: { ...order, signature, expiration: "0" },
      assetContext: instrument,
      orderType: "FOK",
      ...(side === "SELL" ? { positionWalletAddress: a.deposit_wallet } : {}),
    },
    beforeSubmit: async (hash) => {
      if (
        !(await venueLifecycleAllowsTradingAction(pool, "polymarket", side, {
          automation: auto,
        }))
      )
        throw new Error("venue_disabled");
      const bookExpiresAt = await assertHouseFokBeforeSubmit(
        context,
        quote,
        async () => (await contextFor(pool, job, instrument)).context,
        recheckExit,
      );
      await boundary(pool, job, hash, {
        bookExpiresAt,
        decisionReason,
        ...(manualLotBefore !== null
          ? { manualLotBeforeRaw: String(manualLotBefore) }
          : {}),
        quotePrice: quote.price,
        makerRaw: quote.makerAmount,
        takerRaw: quote.takerAmount,
        positionContract: instrument.positionContract,
        assetContext: instrument,
      });
    },
    onDefinitiveRejection: () =>
      finish(pool, job, "skipped", "venue_definitive_rejection"),
  });
  const row = (
    await pool.query<Action>("select * from house_trader_actions where id=$1", [
      job.id,
    ])
  ).rows[0];
  if (row.state === "skipped") return;
  if (result.ok)
    await finish(pool, job, "submitted", null, {
      venueOrderId: result.payload.orderId,
      acknowledgedExecution: result.payload.status === "matched",
      acknowledgedTransactionHashes: houseAcknowledgedTransactionHashes(
        result.payload.payload,
        result.payload.orderId,
        result.payload.orderHash,
      ),
    });
  else {
    if (row.state === "working")
      await finish(
        pool,
        job,
        "skipped",
        result.statusCode === 409 &&
          result.payload.code === "POLYMARKET_SELL_BALANCE_CHANGED"
          ? "sell_balance_changed_before_send"
          : result.statusCode === 409 &&
              result.payload.error ===
                "Polymarket trading action is temporarily disabled"
            ? "venue_disabled"
            : "trade_preflight_rejected",
      );
    else
      await finish(
        pool,
        job,
        "submitted",
        "trade_response_requires_reconciliation",
      );
  }
}

export async function observeTrade(
  pool: Pool,
  a: Account,
  job: Action,
  budget: { remaining: number; receiptsRemaining: number },
) {
  const instrument = parsePolymarketAssetContext(job.result.assetContext);
  if (
    !a.controller ||
    !job.reference ||
    !a.deposit_wallet ||
    !instrument ||
    instrument.assetId !== job.token_id ||
    instrument.marketId !== job.market_id ||
    (instrument.outcomeIndex === 0 ? "YES" : "NO") !== job.outcome
  )
    return finish(pool, job, "submitted", "order_identity_unavailable");
  const hash = job.reference;
  const receiptOwner = a.deposit_wallet;
  const side = job.kind === "buy" ? "BUY" : "SELL";
  const signer = a.controller;
  const stored = await readHouseStoredOrder(pool, {
    userId: a.user_id,
    hash,
    owner: a.deposit_wallet,
    signer,
    asset: instrument,
    side,
  });
  if (stored.state !== "ok")
    return finish(
      pool,
      job,
      "submitted",
      stored.state === "limit"
        ? "fill_evidence_limit_review"
        : "stored_order_identity_conflict",
    );
  const current = await AuthService.getVenueCredentials(
    a.user_id,
    "polymarket",
    a.controller,
  );
  const acknowledged = readHouseTransactionHashes(
    job.result.acknowledgedTransactionHashes,
  );
  const observedHashes = readHouseTransactionHashes(
    job.result.observedTransactionHashes,
  );
  const previousHashes = observedHashes.length ? observedHashes : acknowledged;
  const hasCredentials =
    current?.apiKey && current.apiSecret && current.apiPassphrase;
  if (!hasCredentials && !stored.fills.length && !previousHashes.length)
    return finish(pool, job, "submitted", "clob_credentials_pending");
  let hasSavedExecution =
    stored.hasExecution || job.result.acknowledgedExecution === true;
  let locators: ReturnType<typeof resolveHouseFillLocators>;
  if (current?.apiKey && current.apiSecret && current.apiPassphrase) {
    const request = {
      baseUrl: env.polymarketClobBase,
      address: a.controller,
      timeoutMs: 8_000,
      creds: {
        apiKey: current.apiKey,
        apiSecret: current.apiSecret,
        apiPassphrase: current.apiPassphrase,
      },
    };
    const consume = () => {
      if (budget.remaining <= 0) throw new EvidenceBudgetExhausted(1, 0);
      budget.remaining--;
    };
    const rememberExecution = async () => {
      if (hasSavedExecution) return;
      await finish(pool, job, "submitted", job.reason, {
        acknowledgedExecution: true,
      });
      hasSavedExecution = true;
    };
    const result = await readPolymarketFillCandidates({
      rememberExecution,
      owner: a.deposit_wallet,
      orderHash: hash,
      conditionId: instrument.conditionId,
      tokenId: instrument.assetId,
      side,
      consume,
      assertBudget: (count) => {
        const available = Math.min(HOUSE_MAX_FILL_EVIDENCE, budget.remaining);
        if (count > available)
          throw new EvidenceBudgetExhausted(count, available);
      },
      readOrder: async () => {
        const read = await fetchPolymarketOrderByHash({
          ...request,
          orderHash: hash,
        });
        if (!read.ok)
          await invalidatePolymarketCredentialsForInvalidApiKey({
            endpoint: "house-trader-order-observe",
            signer,
            upstream: read,
            userId: a.user_id,
          });
        return read;
      },
      readTrades: async (id) => {
        const read = await fetchPolymarketTrades({ ...request, query: { id } });
        if (!read.ok)
          await invalidatePolymarketCredentialsForInvalidApiKey({
            endpoint: "house-trader-fill-observe",
            signer,
            upstream: read,
            userId: a.user_id,
          });
        return read;
      },
    });
    locators = await locateHouseExecution({
      local: stored.fills,
      previousHashes,
      rememberExecution,
      remote: result,
      hasSavedExecution,
      incompleteReceipt: job.result.incompleteReceipt === true,
      orderHash: hash,
      owner: a.deposit_wallet,
      conditionId: instrument.conditionId,
      tokenId: instrument.assetId,
      side,
      readHistory: () => {
        consume();
        return fetchPolymarketTrades({
          ...request,
          query: houseTradeHistoryQuery(instrument.conditionId, job.created_at),
        });
      },
    });
  } else {
    locators = resolveHouseFillLocators(
      [
        ...stored.fills,
        ...previousHashes.map((hash) => ({
          provider_tx_hash: hash,
          provider_status: null,
        })),
      ],
      { state: "unavailable" },
      hasSavedExecution,
    );
    if ("hashes" in locators && previousHashes.length)
      locators.hintsOnly = true;
  }
  if ("noFill" in locators) return finishHouseZeroFill(pool, job, hash);
  if ("pending" in locators)
    return finish(pool, job, "submitted", locators.pending);
  const candidates = [
    ...new Set([...locators.hashes, ...previousHashes]),
  ].slice(0, HOUSE_MAX_FILL_EVIDENCE);
  // Persist locators BEFORE the finality wait, including on budget deferral.
  // They prevent a later empty/canceled response from releasing the reserve
  // but can never count as a fill without re-reading the finalized receipts.
  if (candidates.some((hash, index) => observedHashes[index] !== hash)) {
    await finish(pool, job, "submitted", job.reason, {
      acknowledgedExecution: true,
      observedTransactionHashes: candidates,
    });
  }
  if (locators.hashes.length > budget.receiptsRemaining)
    throw new EvidenceBudgetExhausted(
      locators.hashes.length,
      budget.receiptsRemaining,
    );
  const verified = await verifyHouseFokReceipts(
    locators.hintsOnly ? [] : locators.hashes,
    candidates,
    BigInt(String(job.result.makerRaw)),
    async (txHash) => {
      if (budget.receiptsRemaining <= 0)
        throw new EvidenceBudgetExhausted(1, 0);
      budget.receiptsRemaining--;
      const receipt = await fetchEmbeddedEthereumTransactionReceipt({
        chainId: 137,
        txHash,
        requireFinalized: true,
      });
      if (!receipt) return { pending: "polygon_finalized_receipt_pending" };
      if (!receipt.succeeded) return { pending: "polygon_fill_reverted" };
      const observed = houseTradeReceipt(receipt.logs, {
        hash,
        exchange: instrument.exchangeAddress,
        owner: receiptOwner,
        tokenId: instrument.assetId,
        ledger: instrument.positionContract,
        collateral: env.polymarketPusdAddress,
        side,
      });
      return observed ?? { pending: "polygon_fill_receipt_mismatch" };
    },
  );
  // FOK must match the full signed maker quantity. For BUY the actual cash may
  // include fees and price improvement; never use the quote as actual cost.
  if ("pending" in verified)
    return finish(pool, job, "submitted", verified.pending, {
      incompleteReceipt: true,
    });
  const { cash, shares, hashes } = verified;
  const price = Number(cash < 0n ? -cash : cash) / Number(shares);
  if (!stored.venueOrderId)
    await storeOrder(pool, {
      userId: a.user_id,
      walletAddress: a.deposit_wallet,
      signerAddress: a.controller,
      venue: "polymarket",
      venueOrderId: hash,
      tokenId: instrument.assetId,
      side,
      orderType: "FOK",
      price,
      size: Number(shares) / 1e6,
      status: "matched",
      errorMessage: null,
      rawError: null,
      orderHash: hash,
      orderPayloadVersion: "polymarket_clob_v2",
      orderPayload: {
        assetContext: instrument,
        makerAmount: job.result.makerRaw,
        takerAmount: job.result.takerRaw,
      },
      fundingRecoveryMode: "explicit_only",
    });
  const venueOrderId = stored.venueOrderId ?? hash;
  const terminal = await reconcilePolymarketTerminalOrder({
    userId: a.user_id,
    venueOrderId,
    statusHint: "matched",
    externalFilledSize: Number(shares) / 1e6,
    externalFillPrice: price,
    externalHasExecution: true,
    allowExternalExecutionEvidence: true,
    skipOnchainExecutionCheck: true,
  });
  if (terminal?.status !== "matched")
    return finish(
      pool,
      job,
      "submitted",
      "shared_order_reconciliation_pending",
    );
  return finish(pool, job, job.kind === "buy" ? "filled" : "done", null, {
    venueOrderId,
    fillSize: Number(shares) / 1e6,
    fillSharesRaw: shares.toString(),
    fillPrice: price,
    cashDeltaRaw: cash.toString(),
    tradeTxHashes: hashes,
    incompleteReceipt: false,
    sharedFillSyncPending: true,
  });
}

export async function repairHouseFillHistory(pool: Pool, a: Account) {
  if (!a.controller || !a.deposit_wallet) return;
  const {
    rows: [job],
  } = await pool.query<Action>(
    `select * from house_trader_actions where account_user_id=$1
      and result->>'sharedFillSyncPending'='true' order by updated_at,id limit 1`,
    [a.user_id],
  );
  if (!job || typeof job.result.venueOrderId !== "string") return;
  await finish(pool, job, job.state, job.reason);
  // A newer fill on the same account must not advance past this older FOK.
  const asset = parsePolymarketAssetContext(job.result.assetContext);
  if (!asset || !job.reference) return;
  const query = houseTradeHistoryQuery(asset.conditionId, job.created_at);
  const synced = await syncPolymarketTradesForSigner(
    pool,
    { userId: a.user_id, signerAddress: a.controller },
    {
      afterSecOverride: query.after,
      takerScope: {
        venueOrderId: job.result.venueOrderId,
        conditionId: query.market,
        owner: a.deposit_wallet,
        tokenId: asset.assetId,
        side: job.kind === "buy" ? "BUY" : "SELL",
        orderHash: job.reference,
        transactionHashes: readHouseTransactionHashes(job.result.tradeTxHashes),
        sharesRaw: String(job.result.fillSharesRaw),
      },
    },
  );
  if (!synced.scopedHistoryVerified) return;
  await pool.query(
    "update house_trader_actions set result=result - 'sharedFillSyncPending' where id=$1",
    [job.id],
  );
}
