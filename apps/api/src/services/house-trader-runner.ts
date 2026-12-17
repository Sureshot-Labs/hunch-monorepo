import { ethers } from "ethers";
import { tx, type Pool } from "@hunch/infra";
import { parsePolymarketAssetContext } from "@hunch/shared";
import {
  finalizedHousePayout,
  houseClosedResolution,
  houseRedeemUnits,
} from "./house-trader-resolution.js";
import { env } from "../env.js";
import { costBasisForShares, priceExit } from "./house-trader-policy.js";
import {
  readHousePeriod,
  baselineHousePeriod,
  housePortfolioTotalsSql,
  reconcileHouseMarkedLots,
} from "./house-trader-period.js";
import {
  advanceHouseTrailSql,
  houseTrail,
  readHouseTrail,
} from "./house-trader-trailing.js";
import {
  account,
  latestHouseSetup,
  enqueue,
  finish,
  hasHouseExitInFlight,
  readHouseAiExitAttempt,
  pollSignals,
  recordHouseWorker,
  type Account,
  type Action,
} from "./house-trader-store.js";
import {
  nextHouseAiExitReview,
  houseExitBasis,
  legacyHouseExitBasis,
  type HouseAiExitCheckpoint,
} from "./house-trader-exit-retry.js";
import { HouseWallet } from "./house-trader-wallet.js";
import {
  houseMarkKey,
  houseValuationContext,
  loadHousePositionMarks,
  summarizeHouseValuations,
  valueHousePosition,
  type HousePositionValuation,
} from "./house-trader-valuation.js";
import {
  doTrade,
  evidenceFor,
  observeTrade,
  contextFor,
  sellNet,
  indicativeSellQuote,
  trackedShares,
  repairHouseFillHistory,
} from "./house-trader-orders.js";
import {
  doWithdrawal,
  observeRedeem,
  setupHouse,
  submitRedeem,
} from "./house-trader-movements.js";
import { buildPolymarketRedemptionPlan } from "./polymarket-redemption-plan.js";
import { venueLifecycleAllowsTradingAction } from "./venue-lifecycle.js";
import {
  assertPolymarketFokDepth,
  PolymarketQuoteError,
} from "./polymarket-quote.js";
import { EvidenceBudgetExhausted } from "./verified-buy.js";
import { safePolymarketRelayerDiagnostic } from "./polymarket-deposit-wallet-relayer.js";
import { scanHouseSignals } from "./house-trader-scan.js";
import { houseSourceMovements } from "./house-trader-source.js";
import {
  housePositionMarketSql,
  houseQueuedWorkSql,
  houseClaimConflictSql,
} from "./house-trader-work-sql.js";

const safePreflightReasons = new Set([
  "exit_trigger_changed",
  "strategy_changed_or_paused",
  "venue_disabled",
  "signal_or_instrument_inactive",
  "signal_expired",
  "market_outside_close_window",
  "category_filtered",
  "position_open",
  "instrument_missing",
  "instrument_changed",
  "instrument_generation_changed",
  "position_binding_changed",
  "manual_confirmation_expired",
  "stale_orderbook",
  "wallet_setup_pending",
]);
const safeQuoteReasons = new Set([
  "stale_orderbook",
  "missing_top_of_book",
  "no_liquidity",
  "fee_unavailable",
  "market_not_accepting_orders",
  "invalid_orderbook",
  "amount_too_small",
]);

async function redemption(
  pool: Pool,
  wallet: HouseWallet,
  a: Account,
  job: Action,
) {
  const instrument = parsePolymarketAssetContext(job.request.assetContext);
  const funder = a.deposit_wallet;
  if (
    !funder ||
    !job.token_id ||
    !job.outcome ||
    !instrument ||
    instrument.marketId !== job.market_id ||
    instrument.assetId !== job.token_id ||
    instrument.outcomeIndex !== (job.outcome === "YES" ? 0 : 1) ||
    !(await venueLifecycleAllowsTradingAction(pool, "polymarket", "REDEEM"))
  )
    return finish(pool, job, "skipped", "redeem_unavailable");
  const observed = await wallet.position(
    funder,
    instrument.positionContract,
    instrument.assetId,
  );
  if (observed <= 0n) return finish(pool, job, "skipped", "nothing_to_redeem");
  if (typeof job.request.positionId !== "string")
    return finish(pool, job, "skipped", "redeem_unavailable");
  const size = houseRedeemUnits(
    instrument.protocolVersion,
    observed,
    await trackedShares(
      pool,
      a.user_id,
      job.request.positionId,
      instrument.assetId,
    ),
  );
  if (size === null)
    return finish(pool, job, "skipped", "redeem_position_balance_differs");
  const plan = await buildPolymarketRedemptionPlan({
    assetContext: instrument,
    positionSize: ethers.formatUnits(size, 6),
    exactHouseInventory: size,
    rpcUrl: env.polygonRpcUrl,
    timeoutMs: env.polygonRpcTimeoutMs,
    funder,
    conditionalTokensAddress: env.polymarketConditionalTokensAddress,
    collateralTokenAddress: wallet.collateral,
    legacyCollateralTokenAddress: env.polymarketUsdceAddress,
    negRiskAdapterAddress: env.polymarketNegRiskAdapterAddress ?? null,
    ctfCollateralAdapterAddress:
      env.polymarketCtfCollateralAdapterAddress ?? null,
    negRiskCollateralAdapterAddress:
      env.polymarketNegRiskCollateralAdapterAddress ?? null,
    executionKind: "external_adapter",
    outcome: job.outcome,
    positionTokenId: instrument.assetId,
    conditionId: instrument.conditionId,
    isNegRisk: instrument.negRisk,
  });
  if (plan.reason === "resolved_zero_payout") {
    if (
      instrument.protocolVersion !== "v1" ||
      (await finalizedHousePayout(instrument, wallet.provider)) !== 0n
    )
      return finish(pool, job, "skipped", "redeem_zero_not_finalized");
    return tx(pool, async (db) => {
      const {
        rows: [currentRedeem],
      } = await db.query<Action>(
        "select * from house_trader_actions where id=$1 for update",
        [job.id],
      );
      if (
        currentRedeem.state !== "working" ||
        currentRedeem.claim_token !== job.claim_token
      )
        return;
      await finish(db, job, "done", "resolved_zero_payout", {
        cashDeltaRaw: "0",
        fillSharesRaw: size.toString(),
      });
      await db.query(
        `update house_trader_actions set state='done',reason='resolved_zero_payout',updated_at=now()
          where id=$1 and account_user_id=$2 and kind='buy' and state='filled'`,
        [job.request.positionId, a.user_id],
      );
    });
  }
  if (!plan.redeemable || !plan.targetAddress || !plan.data)
    return finish(pool, job, "skipped", "position_not_redeemable");
  if (
    instrument.protocolVersion === "v1" &&
    BigInt(
      (job.outcome === "YES" ? plan.noBalanceRaw : plan.yesBalanceRaw) ?? "0",
    ) > 0n
  )
    return finish(pool, job, "skipped", "redeem_has_untracked_sibling_balance");
  const expected = plan.expectedPayoutRaw ?? plan.payoutAmountRaw;
  if (expected == null)
    return finish(pool, job, "skipped", "redeem_payout_unknown");
  return submitRedeem(
    pool,
    wallet,
    a,
    job,
    { target: plan.targetAddress, value: "0", data: plan.data },
    size.toString(),
    expected,
  );
}

// A price signal authorizes only the full FOK. A smaller sale needs an
// independent AI decision, including its own cooldown, cap and executable quote.
export async function shouldReviewHouseAiExit(
  priceTriggered: boolean,
  aiEnabled: boolean,
  assertFullDepth: () => void,
  handleFullPriceExit: () => Promise<"handled" | "price_cooldown">,
) {
  if (!priceTriggered) return aiEnabled;
  try {
    assertFullDepth();
  } catch (error) {
    if (
      error instanceof PolymarketQuoteError &&
      error.reason === "no_liquidity"
    )
      return aiEnabled;
    throw error;
  }
  return (await handleFullPriceExit()) === "price_cooldown" && aiEnabled;
}

async function managePositions(pool: Pool, wallet: HouseWallet, a: Account) {
  const scanStarted = Date.now();
  if (!a.deposit_wallet) return;
  const positions = (
    await pool.query<Action>(
      `select * from house_trader_actions where account_user_id=$1 and kind='buy' and state='filled'
       and ($2::uuid is null or id>$2) order by id limit 20`,
      [a.user_id, a.position_cursor],
    )
  ).rows;
  const assets = new Map(
    positions.flatMap((position) => {
      const asset = houseValuationContext(position);
      return asset ? [[position.id, asset] as const] : [];
    }),
  );
  // Read only the existing 20-position page from local marks. A pricing
  // failure must not stop balance reconciliation, exits, or redemption.
  const marks = await loadHousePositionMarks(pool, [...assets.values()]).catch(
    () => null,
  );
  // One bounded page, both outcome legs. This is informational even when
  // the operator has turned off all automatic exits.
  const movements = await houseSourceMovements(pool, positions, {
    rpcUrl: env.polygonRpcUrl,
    timeoutMs: env.polygonRpcTimeoutMs,
  }).catch(() => null);
  const prior = Array.isArray(a.snapshot?.positions)
    ? a.snapshot.positions.filter(
        (p): p is { id: string } => typeof p?.id === "string",
      )
    : [];
  const shown = new Map<
    string,
    Record<string, unknown> & {
      balanceUnavailable?: boolean;
      valuation?: HousePositionValuation | null;
    }
  >(prior.map((p) => [p.id, p]));
  for (const pos of positions) {
    if (
      !pos.market_id ||
      !pos.event_id ||
      !pos.token_id ||
      !pos.outcome ||
      !pos.result.assetContext
    )
      continue;
    const instrument = parsePolymarketAssetContext(pos.result.assetContext);
    if (
      !instrument ||
      instrument.marketId !== pos.market_id ||
      instrument.assetId !== pos.token_id ||
      instrument.outcomeIndex !== (pos.outcome === "YES" ? 0 : 1)
    )
      continue;
    let positionRefreshed = false;
    try {
      const observed = await wallet.position(
        a.deposit_wallet,
        instrument.positionContract,
        pos.token_id,
      );
      const balanceCheckedAt = Date.now();
      const tracked = await trackedShares(
        pool,
        a.user_id,
        pos.id,
        pos.token_id,
      );
      const available = observed < tracked ? observed : tracked;
      if (available <= 0n) {
        // Zero just after a CLOB fill can still mean settlement is pending.
        // Require an observed nonzero balance or confirmed debit evidence.
        if (tracked === 0n) {
          shown.delete(pos.id);
          await finish(pool, pos, "done", "position_closed");
        } else {
          const old = shown.get(pos.id);
          if (old) shown.set(pos.id, { ...old, balanceUnavailable: true });
        }
        continue;
      }
      if (pos.result.seenBalance !== true)
        await finish(pool, pos, "filled", null, { seenBalance: true });
      const {
        rows: [market],
      } = await pool.query<{
        title: string;
        status: string;
        resolved_outcome: string | null;
        past_close: boolean | null;
      }>(housePositionMarketSql, [pos.market_id]);
      const purchased = Number(pos.result.fillSize);
      const fillPrice = Number(pos.result.fillPrice);
      const fullCost = costBasisForShares(
        -BigInt(String(pos.result.cashDeltaRaw)),
        BigInt(String(pos.result.fillSharesRaw)),
        available,
      );
      const asset = assets.get(pos.id);
      const sourceMovement = movements?.get(pos.id) ?? null;
      const positionValue = {
        sourceMovement,
        id: pos.id,
        market: pos.market_id,
        event: pos.event_id,
        entryReason:
          pos.result.decisionReason ?? pos.request.trigger ?? "signal",
        title: market?.title ?? pos.market_id,
        side: pos.outcome,
        sharesRaw: available.toString(),
        ledgerSharesRaw: tracked.toString(),
        fillPrice: pos.result.fillPrice,
        trailingPeakBps: readHouseTrail(pos.result.trailingPeak, a.revision),
        marketStatus: market?.status ?? null,
        checkedAt: new Date(balanceCheckedAt).toISOString(),
        balanceUnavailable: false,
        costRaw: fullCost?.toString() ?? null,
        valuation:
          asset && available === tracked
            ? valueHousePosition({
                asset,
                mark: marks?.get(houseMarkKey(asset)),
                shares: available,
                cost: fullCost,
                balanceCheckedAt,
                now: Date.now(),
              })
            : null,
      };
      shown.set(pos.id, positionValue);
      positionRefreshed = true;
      const base = {
        market: pos.market_id,
        event: pos.event_id,
        token: pos.token_id,
        outcome: pos.outcome,
      };
      if (
        market?.status?.toUpperCase() === "SETTLED" ||
        market?.resolved_outcome ||
        ((!market || market.status !== "ACTIVE" || market.past_close) &&
          (await houseClosedResolution(pos.id, Date.now(), () =>
            finalizedHousePayout(instrument, wallet.provider),
          )))
      ) {
        await tx(pool, async (db) => {
          const current = await account(db, true);
          if (
            !current ||
            (await hasHouseExitInFlight(db, a.user_id, pos.id, "redeem"))
          )
            return;
          await enqueue(db, current, {
            ...base,
            kind: "redeem",
            key: `redeem:${pos.id}:${Math.floor(Date.now() / 300_000)}`,
            request: { assetContext: instrument, positionId: pos.id },
          });
        });
        continue;
      }
      const policy = a.settings;
      if (
        market?.status !== "ACTIVE" ||
        !a.active ||
        !policy ||
        (policy.takeProfitBps === null &&
          policy.stopLossBps === null &&
          policy.trailArmBps == null &&
          !policy.aiExit)
      )
        continue;
      if (await hasHouseExitInFlight(pool, a.user_id, pos.id, null)) continue;
      if (
        !Number.isFinite(purchased) ||
        purchased <= 0 ||
        !Number.isFinite(fillPrice) ||
        fillPrice <= 0
      )
        continue;
      const { context } = await contextFor(pool, pos);
      const quote = indicativeSellQuote(
        context,
        pos.token_id,
        available,
        policy,
      );
      const net = sellNet(quote);
      // Use the canonical pUSD debit, including any charges present in the
      // fill receipt; the quote was a spending limit, not a fill.
      const purchasedRaw = BigInt(String(pos.result.fillSharesRaw));
      const paid = -BigInt(String(pos.result.cashDeltaRaw));
      if (paid <= 0n || purchasedRaw <= 0n || available > purchasedRaw)
        continue;
      if (net <= 0n || BigInt(quote.makerAmount) > available) continue;
      const cost = costBasisForShares(
        paid,
        purchasedRaw,
        BigInt(quote.makerAmount),
      );
      const trail = houseTrail(
        net,
        cost ?? 0n,
        positionValue.trailingPeakBps,
        policy,
      );
      const priceCause =
        cost === null
          ? null
          : (priceExit(net, cost, policy) ??
            (trail.triggered ? "trailing_stop" : null));
      if (trail.newPeak !== null) {
        try {
          assertPolymarketFokDepth(context.orderbook, quote);
          const updated = await pool.query(advanceHouseTrailSql, [
            pos.id,
            a.user_id,
            a.revision,
            { revision: a.revision, multipleBps: trail.newPeak },
            pos.result.trailingPeak ?? null,
          ]);
          if (updated.rowCount === 1)
            positionValue.trailingPeakBps = trail.newPeak;
        } catch (e) {
          if (
            !(e instanceof PolymarketQuoteError && e.reason === "no_liquidity")
          )
            throw e;
        }
      }
      const reviewAi = await shouldReviewHouseAiExit(
        priceCause !== null,
        policy.aiExit,
        () => assertPolymarketFokDepth(context.orderbook, quote),
        () =>
          tx(pool, async (db) => {
            const current = await account(db, true);
            if (!current?.active || current.revision !== a.revision)
              return "handled";
            if (await hasHouseExitInFlight(db, a.user_id, pos.id, "price")) {
              // Genuine pending work (including an unconfirmed manual preview)
              // owns the position. Only a price-specific skip may yield to AI.
              return (await hasHouseExitInFlight(db, a.user_id, pos.id, null))
                ? "handled"
                : "price_cooldown";
            }
            await enqueue(db, current, {
              ...base,
              kind: "sell",
              key: `exit-price:${pos.id}:${available}:${Math.floor(Date.now() / 60_000)}`,
              request: {
                automatic: true,
                positionId: pos.id,
                assetContext: instrument,
                trigger: "price",
              },
            });
            return "handled";
          }),
      );
      if (reviewAi) {
        const published = await evidenceFor(pool, pos.market_id, pos.event_id);
        const priceBps = Number((net * 10_000n) / BigInt(quote.makerAmount));
        const basis = houseExitBasis(
          published,
          priceBps,
          sourceMovement?.state,
        );
        const fingerprint = "evidence-v2";
        await tx(pool, async (db) => {
          const current = await account(db, true);
          if (
            !current?.active ||
            current.revision !== a.revision ||
            (await hasHouseExitInFlight(db, a.user_id, pos.id, null))
          )
            return;
          const data = (
            await db.query<Action>(
              "select * from house_trader_actions where id=$1",
              [pos.id],
            )
          ).rows[0];
          const old = data.result.lastExitReview as
            | HouseAiExitCheckpoint
            | undefined;
          const seeded = legacyHouseExitBasis(old, current.revision, basis);
          if (seeded) {
            await finish(db, data, "filled", null, { lastExitReview: seeded });
            return;
          }
          const previous =
            old?.revision === current.revision && old.actionId
              ? await readHouseAiExitAttempt(
                  db,
                  a.user_id,
                  pos.id,
                  old.actionId,
                )
              : undefined;
          const retryCount = nextHouseAiExitReview(
            old,
            previous,
            {
              hash: fingerprint,
              basis,
              price: priceBps,
              revision: current.revision,
              priceChangeBps: policy.aiPriceChangeBps,
            },
            Date.now(),
          );
          if (retryCount === null) return;
          const sequence = (old?.sequence ?? 0) + 1;
          const job = await enqueue(db, current, {
            ...base,
            kind: "sell",
            key: `exit-ai:${pos.id}:${sequence}`,
            request: {
              automatic: true,
              positionId: pos.id,
              assetContext: instrument,
              trigger: "ai",
              previousNetPriceBps:
                old?.revision === current.revision
                  ? (previous?.evaluated?.price ??
                    old.basis?.price ??
                    old.price)
                  : null,
            },
          });
          if (job)
            await finish(db, data, "filled", null, {
              lastExitReview: {
                actionId: job.id,
                retryCount,
                hash: fingerprint,
                basis,
                price: priceBps,
                sequence,
                revision: current.revision,
              },
            });
        });
      }
    } catch {
      /* A missing book or RPC response is not a liquidation signal. */
      const old = shown.get(pos.id);
      if (!positionRefreshed && old)
        shown.set(pos.id, { ...old, balanceUnavailable: true });
    }
  }
  const [balance, controllerBalance, controllerPolRaw] = await Promise.all([
    wallet.balance(a.deposit_wallet),
    wallet.balance(wallet.key.address),
    wallet.provider.getBalance(wallet.key.address).then(
      (n) => n.toString(),
      () => null,
    ),
  ]);
  const {
    rows: [totals],
  } = await pool.query(housePortfolioTotalsSql, [a.user_id]);
  const { openQuantities, ...financialTotals } = totals;
  const openIds = reconcileHouseMarkedLots(openQuantities, shown);
  const trackedIds = new Set(openIds);
  const snapshotAt = Date.now();
  const snapshot = {
    asOf: new Date(snapshotAt).toISOString(),
    pusdRaw: balance.toString(),
    collateral: wallet.collateral,
    chainId: 137,
    controllerPusdRaw: controllerBalance.toString(),
    controllerPolRaw,
    positions: [...shown]
      .filter(([id]) => trackedIds.has(id))
      .map(([, value]) => value),
    positionsAwaitingBalance: openIds.reduce(
      (count, id) => count + Number(!shown.has(id)),
      0,
    ),
    valuation: summarizeHouseValuations(openIds, shown, snapshotAt),
    ...financialTotals,
  };
  await pool.query(
    "update house_trader_account set snapshot=$1,position_cursor=$2 where singleton",
    [snapshot, positions.length === 20 ? positions.at(-1)?.id : null],
  );
  const pending = readHousePeriod(a.worker_status.performancePeriod);
  const baseline =
    pending && baselineHousePeriod(pending, snapshot, scanStarted, snapshotAt);
  if (baseline)
    await tx(pool, async (db) => {
      const locked = await account(db, true);
      const current = readHousePeriod(locked?.worker_status.performancePeriod);
      if (current?.id === baseline.id && !current.asOf)
        await recordHouseWorker(db, a.user_id, { performancePeriod: baseline });
    });
}

export async function houseTick(pool: Pool, wallet: HouseWallet) {
  const lease = await pool.connect();
  let locked = false;
  let userId: string | undefined;
  let stage = "account";
  try {
    locked = (
      await lease.query("select pg_try_advisory_lock(1363429702) as locked")
    ).rows[0].locked;
    if (!locked) return;
    const a = await account(pool);
    if (!a) return;
    userId = a.user_id;
    const startedAt = new Date().toISOString();
    if (a.controller && a.controller !== wallet.key.address) {
      await recordHouseWorker(pool, userId, {
        startedAt,
        status: "failed",
        failedAt: startedAt,
        failureStage: "controller_mismatch",
      });
      return;
    }
    await recordHouseWorker(pool, userId, { startedAt, status: "running" });
    stage = "credentials";
    let clobReady: boolean | null = null;
    if (a.deposit_wallet) {
      // Normal wallet-owned CLOB credential repair only. If the provider is
      // down, order observers stay pending; cash-out and redemption can run.
      clobReady = await wallet.connect(a, a.deposit_wallet).then(
        () => true,
        () => false,
      );
    }
    stage = "reconciliation";
    // A restart before the send boundary can safely resume. Beyond the boundary
    // never run the original command again, only its observation path.
    await pool.query(
      "update house_trader_actions set state='queued',claim_token=null where account_user_id=$1 and state='working' and reference is null",
      [a.user_id],
    );
    const pending = (
      await pool.query<Action>(
        `select * from house_trader_actions where account_user_id=$1
      and state in ('submitting','submitted') order by updated_at,id limit 20`,
        [a.user_id],
      )
    ).rows;
    let observed = 0;
    let observationErrors = 0;
    const evidenceBudget = { remaining: 36, receiptsRemaining: 36 };
    for (const job of pending) {
      const trade = job.kind === "buy" || job.kind === "sell";
      if (trade && evidenceBudget.remaining <= 0) continue;
      await pool.query(
        "update house_trader_actions set updated_at=now() where id=$1",
        [job.id],
      );
      observed++;
      try {
        if (job.kind === "setup") await setupHouse(pool, wallet, a, job);
        else if (job.kind === "withdraw")
          await doWithdrawal(pool, wallet, a, job);
        else if (job.kind === "redeem")
          await observeRedeem(pool, wallet, a, job);
        else await observeTrade(pool, a, job, evidenceBudget);
      } catch (error) {
        if (!(error instanceof EvidenceBudgetExhausted)) observationErrors++;
        // Preserve reference and reserve on an uncertain or deferred result.
        await finish(
          pool,
          job,
          "submitted",
          error instanceof EvidenceBudgetExhausted
            ? error.required > 32
              ? "fill_evidence_limit_review"
              : "fill_evidence_budget_deferred"
            : (job.reason ?? "reconciliation_dependency_unavailable"),
        );
      }
    }
    stage = "signals";
    const scan = await scanHouseSignals(a, Date.now(), () => pollSignals(pool));
    stage = "actions";
    const setup = await latestHouseSetup(pool, a.user_id);
    const tradingReady = !setup || setup.state === "done";
    const jobs = (
      await pool.query<Action>(houseQueuedWorkSql, [a.user_id, tradingReady])
    ).rows;
    for (const job of jobs) {
      const fresh = await account(pool);
      if (!fresh) break;
      if (
        job.request.automatic === true &&
        (!fresh.active || fresh.revision !== job.revision)
      ) {
        await finish(pool, job, "skipped", "strategy_changed_or_paused");
        continue;
      }
      const blocked = await pool.query(houseClaimConflictSql, [
        a.user_id,
        job.kind,
        job.token_id,
      ]);
      if (blocked.rows.length) {
        if (job.kind === "buy")
          await finish(pool, job, "skipped", "outstanding_submission");
        continue;
      }
      const {
        rows: [claim],
      } = await pool.query<Action>(
        `update house_trader_actions set state='working',claim_token=gen_random_uuid(),reason=null,updated_at=now()
          where id=$1 and state='queued' and reference is null returning *`,
        [job.id],
      );
      if (!claim) continue;
      try {
        if (job.kind === "setup") await setupHouse(pool, wallet, fresh, claim);
        else if (job.kind === "withdraw")
          await doWithdrawal(pool, wallet, fresh, claim);
        else if (job.kind === "redeem")
          await redemption(pool, wallet, fresh, claim);
        else await doTrade(pool, wallet, fresh, claim);
      } catch (error) {
        const current = (
          await pool.query<Action>(
            "select * from house_trader_actions where id=$1",
            [job.id],
          )
        ).rows[0];
        if (current.claim_token !== claim.claim_token) continue;
        if (current.state === "working" && claim.kind === "setup")
          await finish(pool, claim, "queued", "setup_retry");
        else if (current.state === "working")
          await finish(
            pool,
            claim,
            "skipped",
            error instanceof PolymarketQuoteError &&
              safeQuoteReasons.has(error.reason)
              ? error.reason
              : error instanceof Error &&
                  safePreflightReasons.has(error.message)
                ? error.message
                : "preflight_unavailable",
          );
        else if (current.state === "submitting")
          await finish(
            pool,
            claim,
            "submitted",
            "submission_requires_reconciliation",
            claim.kind === "setup" && current.result.phase === "approvals"
              ? { relayerDiagnostic: safePolymarketRelayerDiagnostic(error) }
              : undefined,
          );
      }
    }
    const fresh = await account(pool);
    stage = "portfolio";
    if (fresh?.deposit_wallet) await managePositions(pool, wallet, fresh);
    stage = "fill_history";
    const historyReady =
      !fresh ||
      (await repairHouseFillHistory(pool, fresh).then(
        () => true,
        () => false,
      ));
    stage = "checkpoint";
    await recordHouseWorker(pool, userId, {
      status: "completed",
      completedAt: new Date().toISOString(),
      clobReady,
      ...scan,
      observed,
      pendingExamined: pending.length,
      observationErrors,
      fillHistoryCheckAvailable: historyReady,
    });
  } catch (error) {
    if (locked && userId)
      await recordHouseWorker(pool, userId, {
        status: "failed",
        failedAt: new Date().toISOString(),
        failureStage: stage,
      }).catch(() => {});
    throw error;
  } finally {
    let discard = false;
    if (locked) {
      try {
        await lease.query("select pg_advisory_unlock(1363429702)");
      } catch {
        discard = true;
      }
    }
    lease.release(discard);
  }
}
