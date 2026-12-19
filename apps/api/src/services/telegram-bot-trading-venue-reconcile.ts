import type { DbQuery } from "../db.js";
import { env } from "../env.js";
import {
  inspectLimitlessFreshCollateralHistory,
  readDirectLimitlessHistory,
} from "../funding/reconciliation/limitless-trade-attempt-reconciler.js";
import {
  polymarketOrderBindingJoinSql,
  polymarketOrderMarketIdSql,
} from "../lib/polymarket-order-ledger-sql.js";
import { sumErc20TransfersTo } from "../funding/execution/evm-erc20-receipt.js";
import { isRecord } from "../lib/type-guards.js";
import {
  fetchLimitlessHistoryReceiptLocators,
  limitlessHistoryClientIdSql,
  limitlessHistoryProviderIdSql,
} from "../repos/limitless-history-receipt-locators.js";
import {
  readLimitlessObservedLocator,
  appendLimitlessObservedLocatorSql,
  type LimitlessHistoryObservation,
} from "../repos/limitless-observed-locator.js";
import {
  createLimitlessHistoryReceiptReader,
  observeLimitlessCollateralHistoryFill,
} from "./limitless-collateral-history-proof.js";
import { persistedTradeTerminalOutcome } from "../funding/persistence/funding-trade-consumer-status.js";
import {
  fetchEmbeddedEthereumPrivyTransaction,
  fetchEmbeddedEthereumPrivyTransactionByReference,
  fetchEmbeddedEthereumTransactionReceipt,
} from "./embedded-ethereum.js";
import { resolveKalshiExecutionSettlementStatus } from "./kalshi-executions.js";
import { fetchLimitlessExactClientOrderStatus } from "./limitless-order-status.js";
import { withoutLimitlessRecoverySignatures } from "./limitless-clob-evidence-identity.js";
import {
  deterministicLimitlessClientOrderId,
  deterministicLimitlessDirectHandoffClientOrderId,
} from "./limitless-order-identity.js";
import {
  canonicalLimitlessTransactionHash,
  classifyFrozenLimitlessFokResult,
  isLimitlessTerminalRejectedStatus,
  parseLimitlessOrderResult,
} from "./limitless-order-result.js";
import { LIMITLESS_CLOB_CHAIN_ID } from "./limitless-trading-service.js";
import { inspectPolymarketSubmittedOrder } from "./polymarket-trading-execution-service.js";
import {
  fetchPolymarketRelayerTransaction,
  POLYMARKET_RELAYER_FAILED_STATES,
  POLYMARKET_RELAYER_SUCCESS_STATES,
} from "./polymarket-deposit-wallet-relayer.js";
import {
  buildRedemptionNotification,
  createNotificationSafe,
} from "./notifications.js";
import type { ApiBotTradingExecutor } from "./api-trading-service.js";
import { isDefinitiveSubmitRejection } from "./telegram-bot-trading-submit-error.js";
import type {
  PreparedTradeAuthorizationMode,
  PreparedTrade,
  PersistedTrade,
  SubmitResult,
  TradeIntent,
} from "./trading-types.js";

const FUNDING_REFERENCE_NOT_FOUND_GRACE_MS = 10 * 60 * 1_000;
export const LIMITLESS_DIRECT_NOT_FOUND_GRACE_MS = 5 * 60 * 1_000;

export function resolveMissingFundingReferenceState(
  recordedAt: Date | null,
  nowMs = Date.now(),
): "funding_not_found" | "funding_pending" {
  if (!recordedAt || !Number.isFinite(recordedAt.getTime())) {
    return "funding_pending";
  }
  return nowMs - recordedAt.getTime() >= FUNDING_REFERENCE_NOT_FOUND_GRACE_MS
    ? "funding_not_found"
    : "funding_pending";
}

type VenueReconcileIntentRow = {
  action: "buy" | "sell" | "redeem";
  id: string;
  telegram_user_id: string;
  user_id: string | null;
  authorization_id: string | null;
  venue: "kalshi" | "limitless" | "polymarket";
  market_id: string;
  event_id: string | null;
  side: "NO" | "YES" | null;
  amount_usd: string | null;
  error_code: string | null;
  idempotency_key: string;
  shares_raw: string | null;
  status: string;
  submit_started_at: Date | null;
  prepared_snapshot: Record<string, unknown> | null;
  quote_snapshot: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  order_id: string | null;
  execution_id: string | null;
  venue_order_id: string | null;
  tx_signature: string | null;
  funding_operation_id: string | null;
  funding_reservation_id: string | null;
  wallet_address: string | null;
  wallet_chain: "ethereum" | "solana" | null;
  privy_user_id: string | null;
  privy_wallet_id: string | null;
  limits: Record<string, unknown> | null;
  venue_market_id: string | null;
  market_title: string | null;
  market_status: string | null;
  outcomes: string | null;
  market_metadata: unknown;
  updated_at: Date;
};

type TransactionClient = DbQuery & { release: () => void };
type TransactionalDbQuery = DbQuery & {
  connect?: () => Promise<TransactionClient>;
};

export type TelegramVenueReconcileAuditItem = {
  ageMs: number | null;
  intentId: string;
  localExecutionId: string | null;
  localOrderId: string | null;
  preparedKeys: Record<string, unknown> | null;
  refs: {
    txSignature: string | null;
    venueOrderId: string | null;
  };
  result: "failed" | "pending" | "recovered" | "skipped" | "verified";
  venue: "kalshi" | "limitless" | "polymarket";
  venueState: string;
};

export type TelegramVenueReconcileSummary = {
  busy: boolean;
  dryRun: boolean;
  inspected: number;
  oldestAgeMs: number | null;
  recovered: number;
  failedVerified: number;
  pending: number;
  skipped: number;
  items: TelegramVenueReconcileAuditItem[];
};

const RECONCILE_LOCK_KEY = "telegram-bot-trading:venue-reconcile:v1";

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function sealedDirectHandoffId(
  row: Pick<VenueReconcileIntentRow, "prepared_snapshot" | "result">,
): string | null {
  const directClaim = isRecord(row.result?.appHandoffDirectTradeClaim)
    ? row.result.appHandoffDirectTradeClaim
    : null;
  const handoffId = readString(directClaim?.handoffId);
  return directClaim?.version === 2 &&
    handoffId &&
    typeof directClaim.planFingerprint === "string" &&
    row.prepared_snapshot?.authorizationMode === "client_signed" &&
    row.prepared_snapshot.preparedId === `handoff-v2:${handoffId}`
    ? handoffId
    : null;
}

function readFiniteNumber(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatMicroShares(raw: string): string {
  const value = BigInt(raw);
  const whole = value / 1_000_000n;
  const fraction = (value % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function preparedKeys(
  snapshot: Record<string, unknown> | null,
): Record<string, unknown> | null {
  return snapshot && isRecord(snapshot.reconcileKeys)
    ? snapshot.reconcileKeys
    : null;
}

function recoveryPayload(
  snapshot: Record<string, unknown> | null,
): Record<string, unknown> | null {
  return snapshot && isRecord(snapshot.recoveryPayload)
    ? snapshot.recoveryPayload
    : null;
}

async function hasExactCollateralHistory(
  db: DbQuery,
  row: VenueReconcileIntentRow,
  providerOrderId?: string | null,
): Promise<boolean> {
  const payload = recoveryPayload(row.prepared_snapshot);
  const context = payload?.submissionContext;
  const order = payload?.orderPayload;
  if (
    row.venue !== "limitless" ||
    !row.user_id ||
    row.action === "redeem" ||
    !isRecord(context) ||
    !Object.hasOwn(context, "collateralFeeModule") ||
    !isRecord(order)
  )
    return false;
  return (
    (
      await fetchLimitlessHistoryReceiptLocators(db, {
        userId: row.user_id,
        walletAddress: readString(order.maker),
        tokenId: readString(payload?.tokenId) ?? readString(order.tokenId),
        side: row.action === "buy" ? "BUY" : "SELL",
        clientOrderId: readString(
          preparedKeys(row.prepared_snapshot)?.clientOrderId,
        ),
        providerOrderId,
      })
    ).length > 0
  );
}

/** Close only if the write's own snapshot still has no exact local locator. */
function safeTelegramLimitlessNegativeSql(
  providerIdSql = "null::text",
): string {
  const intent = "telegram_trade_intents";
  const context = `${intent}.prepared_snapshot #> '{recoveryPayload,submissionContext}'`;
  const orderedToken = `${intent}.prepared_snapshot #>> '{recoveryPayload,tokenId}'`;
  return `not exists(select 1 from orders history_order
    where ${intent}.venue='limitless' and (${context}) ? 'collateralFeeModule'
      and history_order.user_id=${intent}.user_id and history_order.venue='limitless'
      and lower(history_order.wallet_address)=lower(${intent}.prepared_snapshot #>> '{recoveryPayload,orderPayload,maker}')
      and history_order.token_id=case when (${orderedToken}) like 'limitless:%' then (${orderedToken}) else concat('limitless:',(${orderedToken})) end
      and history_order.side=upper(${intent}.action) and history_order.venue_order_id like 'history:%'
      and history_order.order_hash ~* '^0x[0-9a-f]{64}$'
      and (${limitlessHistoryClientIdSql("history_order.order_payload")}=${intent}.prepared_snapshot #>> '{reconcileKeys,clientOrderId}'
        or ${limitlessHistoryProviderIdSql("history_order.order_payload")}=coalesce(${providerIdSql},${intent}.result #>> '{limitlessLocator,providerOrderId}')))`;
}

function reconstructTradeIntent(
  row: VenueReconcileIntentRow,
): TradeIntent | null {
  if (
    !row.user_id ||
    !row.authorization_id ||
    !row.side ||
    (row.action === "buy" && !row.amount_usd) ||
    (row.action === "sell" && !row.shares_raw) ||
    row.action === "redeem" ||
    !row.wallet_address ||
    !row.wallet_chain
  ) {
    return null;
  }
  return {
    id: row.id,
    actor: {
      kind: "telegram_bot",
      userId: row.user_id,
      telegramUserId: row.telegram_user_id,
      authorizationId: row.authorization_id,
      source: "signal_bot",
    },
    venue: row.venue,
    target: {
      venue: row.venue,
      marketId: row.market_id,
      venueMarketId: row.venue_market_id,
      eventId: row.event_id,
      tokenId: null,
      outcome: row.side,
      title: row.market_title,
      raw: {
        metadata: row.market_metadata,
        outcomes: row.outcomes,
        status: row.market_status,
      },
    },
    executionAuthorization: {
      privyUserId: row.privy_user_id,
      privyWalletId: row.privy_wallet_id,
      kalshiEligibility:
        row.venue === "kalshi" && isRecord(row.limits?.kalshiEligibility)
          ? (row.limits?.kalshiEligibility as never)
          : null,
    },
    walletAddress: row.wallet_address,
    walletChain: row.wallet_chain,
    action: row.action === "sell" ? "SELL" : "BUY",
    outcome: row.side,
    amount:
      row.action === "sell"
        ? {
            type: "shares",
            value: formatMicroShares(row.shares_raw as string),
          }
        : { type: "usd", value: row.amount_usd as string },
    orderType: "FOK",
    idempotencyKey: `telegram-bot:${row.id}`,
    fundingReservation:
      row.funding_operation_id && row.funding_reservation_id
        ? {
            operationId: row.funding_operation_id,
            reservationId: row.funding_reservation_id,
          }
        : null,
    raw: {
      recovered: true,
      ...(row.action === "sell" ? { sharesRaw: row.shares_raw } : {}),
    },
  };
}

function reconstructPreparedTrade(
  row: VenueReconcileIntentRow,
  intent: TradeIntent,
): PreparedTrade | null {
  const snapshot = row.prepared_snapshot;
  const payload = recoveryPayload(snapshot);
  if (!snapshot || !payload) return null;
  const preparedId = readString(snapshot.preparedId);
  const authorizationMode = readString(snapshot.authorizationMode);
  const reconcileKeys = preparedKeys(snapshot);
  if (!preparedId || !authorizationMode || !reconcileKeys) return null;
  const expiresAtRaw = readString(snapshot.expiresAt);
  const expiresAt = expiresAtRaw ? new Date(expiresAtRaw) : null;
  return {
    preparedId,
    venue: row.venue,
    intent,
    quote: null,
    authorizationMode: authorizationMode as PreparedTradeAuthorizationMode,
    authorizationRequests: [],
    reconcileKeys,
    venuePayload: payload,
    expiresAt:
      expiresAt && Number.isFinite(expiresAt.getTime()) ? expiresAt : null,
  };
}

function limitlessTxHash(row: VenueReconcileIntentRow): string | null {
  const direct = readString(row.tx_signature);
  if (direct) return direct;
  const preparedHash = readString(
    preparedKeys(row.prepared_snapshot)?.orderHash,
  );
  if (/^0x[0-9a-f]{64}$/iu.test(preparedHash ?? "")) {
    return preparedHash;
  }
  const venueOrderId = readString(row.venue_order_id);
  return venueOrderId?.match(/^amm:(0x[0-9a-f]{64}):/i)?.[1] ?? null;
}

function fundingRouterReference(row: VenueReconcileIntentRow): {
  recordedAt: Date | null;
  referenceId: string | null;
  transactionId: string | null;
  txHash: string | null;
} | null {
  const transactions = row.result?.setupTransactions;
  if (!Array.isArray(transactions)) return null;
  for (const transaction of transactions) {
    if (!isRecord(transaction) || transaction.kind !== "funding_router") {
      continue;
    }
    const txHash = readString(transaction.txHash);
    const transactionId = readString(transaction.transactionId);
    const referenceId = readString(transaction.referenceId);
    const recordedAtRaw = readString(transaction.recordedAt);
    const recordedAt = recordedAtRaw ? new Date(recordedAtRaw) : null;
    if (
      /^0x[0-9a-f]{64}$/i.test(txHash ?? "") ||
      transactionId ||
      referenceId
    ) {
      return {
        recordedAt:
          recordedAt && Number.isFinite(recordedAt.getTime())
            ? recordedAt
            : null,
        referenceId,
        transactionId,
        txHash: /^0x[0-9a-f]{64}$/i.test(txHash ?? "") ? txHash : null,
      };
    }
  }
  return null;
}

async function inspectVenueSubmit(
  row: VenueReconcileIntentRow,
): Promise<{ state: string; submitResult: SubmitResult | null }> {
  if (row.action === "redeem") {
    const setup = isRecord(row.result?.setupTransaction)
      ? row.result?.setupTransaction
      : null;
    let txHash = readString(row.tx_signature) ?? readString(setup?.txHash);
    const transactionId = readString(setup?.transactionId);
    if (!txHash) {
      const transaction = transactionId
        ? await fetchPolymarketRelayerTransaction(transactionId)
        : null;
      if (!transaction) return { state: "redeem_pending", submitResult: null };
      if (POLYMARKET_RELAYER_FAILED_STATES.has(transaction.state ?? "")) {
        return {
          state: "redeem_reverted",
          submitResult: {
            venue: "polymarket",
            status: "failed",
            venueOrderId: null,
            orderHash: null,
            txSignature: transaction.transactionHash ?? null,
            price: null,
            size: null,
            raw: { transaction },
          },
        };
      }
      if (!POLYMARKET_RELAYER_SUCCESS_STATES.has(transaction.state ?? "")) {
        return { state: "redeem_pending", submitResult: null };
      }
      txHash = transaction.transactionHash ?? null;
    }
    if (!txHash) return { state: "redeem_pending", submitResult: null };
    const receipt = await fetchEmbeddedEthereumTransactionReceipt({
      chainId: 137,
      txHash,
    });
    if (!receipt) return { state: "redeem_pending", submitResult: null };
    const plan = isRecord(row.result?.plan) ? row.result.plan : null;
    const depositWallet = readString(setup?.depositWallet);
    const payoutTokenAddress = readString(plan?.payoutTokenAddress);
    const expectedPayoutRaw = readString(plan?.expectedPayoutRaw);
    const actualPayoutRaw =
      receipt.succeeded && depositWallet && payoutTokenAddress
        ? sumErc20TransfersTo({
            logs: receipt.logs,
            recipient: depositWallet,
            tokenAddress: payoutTokenAddress,
          })
        : 0n;
    const succeeded = Boolean(
      receipt.succeeded &&
      expectedPayoutRaw &&
      actualPayoutRaw >= BigInt(expectedPayoutRaw),
    );
    return {
      state: succeeded
        ? "redeem_confirmed"
        : receipt.succeeded
          ? "redeem_payout_missing"
          : "redeem_reverted",
      submitResult: {
        venue: "polymarket",
        status: succeeded ? "filled" : "failed",
        venueOrderId: null,
        orderHash: null,
        txSignature: txHash,
        price: null,
        size: null,
        raw: {
          receipt,
          redemption: true,
          actualPayoutRaw: actualPayoutRaw.toString(),
        },
      },
    };
  }
  const keys = preparedKeys(row.prepared_snapshot);
  if (row.venue === "polymarket") {
    const orderHash = readString(keys?.orderHash);
    const fundingReference = fundingRouterReference(row);
    if (!orderHash && fundingReference) {
      let fundingTxHash = fundingReference.txHash;
      if (!fundingTxHash) {
        const privyTransaction = fundingReference.transactionId
          ? await fetchEmbeddedEthereumPrivyTransaction({
              transactionId: fundingReference.transactionId,
            })
          : fundingReference.referenceId
            ? await fetchEmbeddedEthereumPrivyTransactionByReference({
                referenceId: fundingReference.referenceId,
              })
            : null;
        if (!privyTransaction) {
          return {
            state: resolveMissingFundingReferenceState(
              fundingReference.recordedAt,
            ),
            submitResult: null,
          };
        }
        if (
          privyTransaction.status === "execution_reverted" ||
          privyTransaction.status === "failed" ||
          privyTransaction.status === "provider_error" ||
          privyTransaction.status === "replaced"
        ) {
          return { state: "funding_reverted", submitResult: null };
        }
        fundingTxHash = privyTransaction.transactionHash;
      }
      if (!fundingTxHash) {
        return { state: "funding_pending", submitResult: null };
      }
      const receipt = await fetchEmbeddedEthereumTransactionReceipt({
        chainId: 137,
        txHash: fundingTxHash,
      });
      if (!receipt) return { state: "funding_pending", submitResult: null };
      return {
        state: receipt.succeeded ? "funding_confirmed" : "funding_reverted",
        submitResult: null,
      };
    }
    if (!orderHash || !row.user_id || !row.wallet_address) {
      return { state: "missing_order_hash", submitResult: null };
    }
    const inspected = await inspectPolymarketSubmittedOrder({
      orderHash,
      signer: row.wallet_address,
      userId: row.user_id,
    });
    return {
      state: inspected.state,
      submitResult: inspected.submitResult,
    };
  }
  if (row.venue === "limitless") {
    const tradeType = readString(keys?.tradeType);
    const clientOrderId = readString(keys?.clientOrderId);
    if (tradeType === "clob" && clientOrderId) {
      const preparedIdempotencyKey = readString(keys?.idempotencyKey);
      const directHandoffId = sealedDirectHandoffId(row);
      const expectedClientOrderId = directHandoffId
        ? deterministicLimitlessDirectHandoffClientOrderId(directHandoffId)
        : deterministicLimitlessClientOrderId(row.idempotency_key);
      if (
        (!directHandoffId && preparedIdempotencyKey !== row.idempotency_key) ||
        (directHandoffId &&
          preparedIdempotencyKey !== null &&
          preparedIdempotencyKey !== row.idempotency_key) ||
        clientOrderId !== expectedClientOrderId
      ) {
        return {
          state: "limitless_clob_identity_invalid",
          submitResult: null,
        };
      }
      const exactStatus =
        await fetchLimitlessExactClientOrderStatus(clientOrderId);
      if (exactStatus.kind === "not_found") {
        return { state: "limitless_clob_not_found", submitResult: null };
      }
      if (exactStatus.kind !== "found") {
        return { state: "limitless_clob_status_pending", submitResult: null };
      }
      const matched = exactStatus.item;
      const parsed = parseLimitlessOrderResult(matched.payload);
      const venueOrderId = matched.providerOrderId;
      const context = recoveryPayload(row.prepared_snapshot)?.submissionContext;
      const collateral =
        isRecord(context) && Object.hasOwn(context, "collateralFeeModule");
      const explicitTerminalFailure = isLimitlessTerminalRejectedStatus(
        parsed.status,
      );
      const collateralPending =
        collateral &&
        recoveryPayload(row.prepared_snapshot)?.orderType === "FOK" &&
        classifyFrozenLimitlessFokResult(parsed) === "pending";
      return {
        state: collateralPending
          ? "limitless_clob_status_pending"
          : parsed.terminalFill
            ? "limitless_clob_filled"
            : parsed.explicitNoFill
              ? "limitless_clob_no_fill"
              : explicitTerminalFailure
                ? "limitless_clob_rejected"
                : "limitless_clob_open",
        submitResult: {
          venue: "limitless",
          status: collateralPending
            ? "submitted"
            : parsed.terminalFill
              ? "filled"
              : parsed.explicitNoFill
                ? "no_fill"
                : explicitTerminalFailure
                  ? "failed"
                  : "submitted",
          venueOrderId,
          orderHash: parsed.txHash,
          txSignature: parsed.txHash,
          limitlessReceiptLocatorHashes: collateral
            ? readLimitlessObservedLocator(row.result?.limitlessLocator).hashes
            : undefined,
          price: null,
          size: null,
          raw: {
            clientOrderId,
            recovered: true,
            payload: collateral
              ? withoutLimitlessRecoverySignatures(matched.payload)
              : matched.payload,
          },
        },
      };
    }
    if (tradeType !== "amm") {
      return { state: "unsupported_limitless_clob", submitResult: null };
    }
    const txHash = limitlessTxHash(row);
    if (!txHash) return { state: "missing_tx_hash", submitResult: null };
    const receipt = await fetchEmbeddedEthereumTransactionReceipt({
      chainId: LIMITLESS_CLOB_CHAIN_ID,
      txHash,
    });
    if (!receipt) return { state: "pending_receipt", submitResult: null };
    const payload = recoveryPayload(row.prepared_snapshot);
    const tokenId = readString(payload?.tokenId);
    const price = Number(payload?.price);
    const size = Number(payload?.size);
    return {
      state: receipt.succeeded ? "confirmed" : "reverted",
      submitResult: {
        venue: "limitless",
        status: receipt.succeeded ? "filled" : "failed",
        venueOrderId:
          row.venue_order_id ??
          (tokenId ? `amm:${txHash}:${tokenId}` : `amm:${txHash}`),
        orderHash: txHash,
        txSignature: txHash,
        price: Number.isFinite(price) ? price : null,
        size: Number.isFinite(size) ? size : null,
        raw: { receipt, recovered: true },
      },
    };
  }
  const txSignature = readString(row.tx_signature);
  if (!txSignature) {
    return { state: "missing_tx_signature", submitResult: null };
  }
  const settlement = await resolveKalshiExecutionSettlementStatus({
    executionMode: null,
    txSignature,
  });
  if (!settlement) return { state: "pending_settlement", submitResult: null };
  const status: SubmitResult["status"] =
    settlement.status === "fulfilled"
      ? "filled"
      : settlement.status === "no_fill"
        ? "no_fill"
        : settlement.status === "failed"
          ? "failed"
          : settlement.status === "open"
            ? "open"
            : "submitted";
  return {
    state: settlement.status,
    submitResult: {
      venue: "kalshi",
      status,
      venueOrderId: row.venue_order_id,
      orderHash: null,
      txSignature,
      price: null,
      size: null,
      raw: { recovered: true, settlement: settlement.settlementRaw },
    },
  };
}

type LinkedLocalOrderInspection = Readonly<{
  persisted: PersistedTrade | null;
  state: string;
  submitResult: SubmitResult | null;
}>;

/**
 * An ordinary web venue endpoint may have already persisted the exact order
 * before the Telegram intent projector observes it. Prefer that authenticated
 * local fact over rebuilding provider-specific reconcile keys that a generic
 * Mini App handoff never stored in the Telegram preview snapshot. A linked
 * non-terminal row remains pending until the ordinary order writer advances
 * it; it must not be relabelled as an unsupported venue reconciliation.
 */
async function inspectLinkedLocalOrder(
  db: DbQuery,
  row: VenueReconcileIntentRow,
): Promise<LinkedLocalOrderInspection | null> {
  if (!row.order_id || !row.user_id || row.action === "redeem") return null;
  const result = await db.query<{
    filled_size: string | number | null;
    order_hash: string | null;
    price: string | number | null;
    size: string | number | null;
    status: string;
    venue_order_id: string;
  }>(
    `select stored_order.status,
            stored_order.venue_order_id,
            stored_order.order_hash,
            stored_order.price,
            stored_order.size,
            stored_order.filled_size
       from orders stored_order
       ${polymarketOrderBindingJoinSql("stored_order")}
       left join unified_tokens market_token
         on market_token.venue = stored_order.venue
        and market_token.token_id = stored_order.token_id
      where stored_order.id = $1::uuid
        and stored_order.user_id = $2::uuid
        and stored_order.venue = $3::text
        and stored_order.side = $4::text
        and ($6::uuid is null or stored_order.funding_operation_id = $6::uuid)
        and ($7::uuid is null or stored_order.funding_reservation_id = $7::uuid)
        and ${polymarketOrderMarketIdSql("stored_order", "market_token.market_id")} = $5::text
      limit 1`,
    [
      row.order_id,
      row.user_id,
      row.venue,
      row.action.toUpperCase(),
      row.market_id,
      row.funding_operation_id,
      row.funding_reservation_id,
    ],
  );
  const storedOrder = result.rows[0];
  if (!storedOrder) return null;
  const normalizedStatus = storedOrder.status.trim().toLowerCase();
  const terminalOutcome = persistedTradeTerminalOutcome(
    "web_order",
    normalizedStatus,
  );
  if (!terminalOutcome) {
    return {
      persisted: null,
      state: `linked_local_order_${normalizedStatus}`,
      submitResult: null,
    };
  }
  const price = readFiniteNumber(storedOrder.price);
  const filledSize = readFiniteNumber(storedOrder.filled_size);
  const size =
    filledSize != null && filledSize > 0
      ? filledSize
      : readFiniteNumber(storedOrder.size);
  const submitStatus: SubmitResult["status"] =
    terminalOutcome === "filled"
      ? "filled"
      : terminalOutcome === "no_fill"
        ? "no_fill"
        : "failed";
  return {
    persisted: {
      executionId: null,
      orderId: row.order_id,
      raw: { recoveredFromLinkedLocalOrder: true },
      status: storedOrder.status,
      venue: row.venue,
      venueOrderId: storedOrder.venue_order_id,
    },
    state: `linked_local_order_${normalizedStatus}`,
    submitResult: {
      orderHash: storedOrder.order_hash,
      price,
      raw: { recoveredFromLinkedLocalOrder: true },
      size,
      status: submitStatus,
      txSignature: storedOrder.order_hash,
      venue: row.venue,
      venueOrderId: storedOrder.venue_order_id,
    },
  };
}

type TelegramVenueReconcileDependencies = {
  inspectVenueSubmit: typeof inspectVenueSubmit;
  readHistoryReceipt?: Parameters<
    typeof observeLimitlessCollateralHistoryFill
  >[0]["readReceipt"];
};

const telegramVenueReconcileDependencies: TelegramVenueReconcileDependencies = {
  inspectVenueSubmit,
};

async function recordAuditOnly(input: {
  db: DbQuery;
  intentId: string;
  state: string;
  submitResult?: SubmitResult | null;
  limitlessLocator?: { txHash: string | null; providerOrderId: string | null };
  limitlessHistory?: LimitlessHistoryObservation;
}): Promise<void> {
  await input.db.query(
    `UPDATE telegram_trade_intents
        SET result = coalesce(result, '{}'::jsonb) || $2::jsonb || case
              when ($5::text is not null or $6::text is not null or $7::jsonb is not null) and
                ($5::text is null or coalesce(result #>> '{limitlessLocator,providerOrderId}',$5)=$5)
              then jsonb_build_object('limitlessLocator',${appendLimitlessObservedLocatorSql("result -> 'limitlessLocator'", "$5::text", "$6::text", "$7::jsonb")})
              else '{}'::jsonb end,
            venue_order_id = coalesce(venue_order_id, $3),
            tx_signature = coalesce(tx_signature, $4),
            updated_at = now()
      WHERE id = $1`,
    [
      input.intentId,
      JSON.stringify({
        venueReconcile: {
          checkedAt: new Date().toISOString(),
          state: input.state,
        },
      }),
      input.submitResult?.venueOrderId ?? null,
      input.submitResult?.txSignature ?? null,
      input.limitlessLocator?.providerOrderId ?? null,
      input.limitlessLocator?.txHash ?? null,
      input.limitlessHistory ? JSON.stringify(input.limitlessHistory) : null,
    ],
  );
}

function storedSubmitError(
  row: VenueReconcileIntentRow,
): Record<string, unknown> | null {
  return row.result && isRecord(row.result.error) ? row.result.error : null;
}

function isDefinitiveRejectedNotFound(
  row: VenueReconcileIntentRow,
  venueState: string,
): boolean {
  return (
    row.venue === "polymarket" &&
    row.status === "reconcile_required" &&
    venueState === "not_found" &&
    !row.venue_order_id &&
    !row.tx_signature &&
    isDefinitiveSubmitRejection(storedSubmitError(row))
  );
}

export function resolveLimitlessDirectNotFoundState(
  row: Pick<
    VenueReconcileIntentRow,
    | "error_code"
    | "execution_id"
    | "funding_operation_id"
    | "funding_reservation_id"
    | "idempotency_key"
    | "order_id"
    | "prepared_snapshot"
    | "result"
    | "status"
    | "submit_started_at"
    | "tx_signature"
    | "venue"
    | "venue_order_id"
  >,
  venueState: string,
  now = new Date(),
): "definitive_failure" | "pending" {
  const keys = preparedKeys(row.prepared_snapshot);
  const idempotencyKey = readString(keys?.idempotencyKey);
  const clientOrderId = readString(keys?.clientOrderId);
  const directHandoffId = sealedDirectHandoffId(row);
  const expectedClientOrderId = directHandoffId
    ? deterministicLimitlessDirectHandoffClientOrderId(directHandoffId)
    : idempotencyKey
      ? deterministicLimitlessClientOrderId(idempotencyKey)
      : null;
  const submitStartedAt = row.submit_started_at;
  const isSealedDirectExecuting =
    row.status === "executing" && directHandoffId !== null;
  const isUnknownSubmit =
    (row.status === "reconcile_required" &&
      row.error_code === "submit_state_unknown") ||
    isSealedDirectExecuting;
  return row.venue === "limitless" &&
    isUnknownSubmit &&
    venueState === "limitless_clob_not_found" &&
    row.funding_operation_id === null &&
    row.funding_reservation_id === null &&
    row.order_id === null &&
    row.execution_id === null &&
    row.venue_order_id === null &&
    row.tx_signature === null &&
    readString(keys?.tradeType) === "clob" &&
    (directHandoffId !== null
      ? idempotencyKey === null || idempotencyKey === row.idempotency_key
      : idempotencyKey === row.idempotency_key) &&
    clientOrderId !== null &&
    clientOrderId === expectedClientOrderId &&
    submitStartedAt instanceof Date &&
    Number.isFinite(submitStartedAt.getTime()) &&
    now.getTime() - submitStartedAt.getTime() >=
      LIMITLESS_DIRECT_NOT_FOUND_GRACE_MS
    ? "definitive_failure"
    : "pending";
}

async function finalizeLimitlessDirectNotFound(input: {
  clientOrderId: string;
  db: DbQuery;
  idempotencyKey: string;
  intentId: string;
  now: Date;
  expectedLocator: unknown;
}): Promise<boolean> {
  const result = await input.db.query(
    `update telegram_trade_intents
        set status = 'failed',
            error_code = 'limitless_exact_status_not_found',
            error_message = 'Limitless did not accept the prior order. A fresh retry is safe.',
            result = coalesce(result, '{}'::jsonb) || $5::jsonb,
            updated_at = clock_timestamp()
      where id = $1
        and venue = 'limitless'
        and idempotency_key = $2
        and (
          (status = 'reconcile_required' and error_code = 'submit_state_unknown')
          or (
            status = 'executing'
            and result->'appHandoffDirectTradeClaim'->>'version' = '2'
            and result->'appHandoffDirectTradeClaim'->>'handoffId' is not null
            and result->'appHandoffDirectTradeClaim'->>'planFingerprint' is not null
            and prepared_snapshot->>'authorizationMode' = 'client_signed'
            and prepared_snapshot->>'preparedId' = concat(
              'handoff-v2:',
              result->'appHandoffDirectTradeClaim'->>'handoffId'
            )
          )
        )
        and submit_started_at is not null
        and submit_started_at <= $3::timestamptz
        and prepared_snapshot->'reconcileKeys'->>'clientOrderId' = $4
        and (
          prepared_snapshot->'reconcileKeys'->>'idempotencyKey' = $2
          or (
            prepared_snapshot->'reconcileKeys'->>'idempotencyKey' is null
            and result->'appHandoffDirectTradeClaim'->>'version' = '2'
            and $4 = concat(
              'hunch-th2-',
              result->'appHandoffDirectTradeClaim'->>'handoffId'
            )
          )
        )
        and prepared_snapshot->'reconcileKeys'->>'tradeType' = 'clob'
        and funding_operation_id is null
        and funding_reservation_id is null
        and order_id is null
        and execution_id is null
        and venue_order_id is null
        and tx_signature is null
        and (result->'limitlessLocator') is not distinct from $6::jsonb
        and ${safeTelegramLimitlessNegativeSql()}`,
    [
      input.intentId,
      input.idempotencyKey,
      new Date(input.now.getTime() - LIMITLESS_DIRECT_NOT_FOUND_GRACE_MS),
      input.clientOrderId,
      JSON.stringify({
        venueReconcile: {
          checkedAt: input.now.toISOString(),
          state: "limitless_clob_not_found",
          terminal: true,
        },
      }),
      input.expectedLocator == null
        ? null
        : JSON.stringify(input.expectedLocator),
    ],
  );
  return (result.rowCount ?? 0) === 1;
}

async function finalizeDefinitiveRejectedIntent(input: {
  db: DbQuery;
  intentId: string;
  state: string;
}): Promise<void> {
  await input.db.query(
    `UPDATE telegram_trade_intents
        SET status = 'failed',
            error_code = 'venue_submit_rejected',
            error_message = 'Venue rejected the order before acceptance. Nothing was submitted.',
            result = coalesce(result, '{}'::jsonb) || $2::jsonb,
            updated_at = now()
      WHERE id = $1
        AND status = 'reconcile_required'
        AND venue_order_id IS NULL
        AND tx_signature IS NULL
        AND order_id IS NULL
        AND execution_id IS NULL
        AND result->'error'->>'code' = 'trade_submission_failed'
        AND result->'error'->>'statusCode' = '400'`,
    [
      input.intentId,
      JSON.stringify({
        venueReconcile: {
          checkedAt: new Date().toISOString(),
          state: input.state,
          terminal: true,
        },
      }),
    ],
  );
}

async function finalizeFundingOnlyIntent(input: {
  db: DbQuery;
  intentId: string;
  state: "funding_confirmed" | "funding_not_found" | "funding_reverted";
}): Promise<void> {
  const confirmed = input.state === "funding_confirmed";
  const notFound = input.state === "funding_not_found";
  await input.db.query(
    `UPDATE telegram_trade_intents
        SET status = 'failed',
            error_code = $2,
            error_message = $3,
            result = coalesce(result, '{}'::jsonb) || $4::jsonb,
            updated_at = now()
      WHERE id = $1
        AND status = ANY($5::text[])
        AND order_id IS NULL
        AND execution_id IS NULL
        AND venue_order_id IS NULL
        AND tx_signature IS NULL`,
    [
      input.intentId,
      confirmed
        ? "funding_confirmed_order_not_submitted"
        : notFound
          ? "funding_not_found"
          : "funding_reverted",
      confirmed
        ? "Funding confirmed; no CLOB order was submitted. A fresh retry is safe."
        : notFound
          ? "Funding reference was not accepted by the provider. A fresh retry is safe."
          : "Funding transaction reverted; no CLOB order was submitted.",
      JSON.stringify({
        venueReconcile: {
          checkedAt: new Date().toISOString(),
          state: input.state,
          terminal: true,
        },
      }),
      ["executing", "reconcile_required"],
    ],
  );
}

async function finalizeRecoveredIntent(input: {
  db: DbQuery;
  intentId: string;
  persisted: Awaited<ReturnType<ApiBotTradingExecutor["persistTrade"]>>;
  state: string;
  submitResult: SubmitResult;
}): Promise<void> {
  const failed = ["failed", "no_fill", "cancelled"].includes(
    input.submitResult.status,
  );
  const filled = input.submitResult.status === "filled";
  await input.db.query(
    `UPDATE telegram_trade_intents
        SET status = $2,
            error_code = $3,
            error_message = $4,
            order_id = coalesce(order_id, $5::uuid),
            execution_id = coalesce(execution_id, $6::uuid),
            venue_order_id = coalesce($7, venue_order_id),
            tx_signature = coalesce(tx_signature, $8),
            submitted_at = coalesce(submitted_at, now()),
            result = coalesce(result, '{}'::jsonb) || $9::jsonb,
            updated_at = now()
      WHERE id = $1
        AND status = ANY($10::text[])`,
    [
      input.intentId,
      filled ? "filled" : failed ? "failed" : "submitted",
      failed ? `venue_${input.submitResult.status}` : null,
      failed ? "Venue reconciliation confirmed a terminal non-fill." : null,
      input.persisted.orderId,
      input.persisted.executionId,
      input.persisted.venueOrderId ?? input.submitResult.venueOrderId,
      input.submitResult.txSignature,
      JSON.stringify({
        venueReconcile: {
          checkedAt: new Date().toISOString(),
          persisted: input.persisted,
          state: input.state,
          submitResult: input.submitResult,
        },
      }),
      ["executing", "reconcile_required", "submitted"],
    ],
  );
}

async function loadCandidates(
  db: DbQuery,
  input: {
    intentId?: string | null;
    limit: number;
    telegramUserId?: string | null;
  },
): Promise<VenueReconcileIntentRow[]> {
  const result = await db.query<VenueReconcileIntentRow>(
    `SELECT
       ti.id,
       ti.action,
       ti.telegram_user_id,
       ti.user_id,
       ti.authorization_id,
       ti.venue,
       ti.market_id,
       ti.event_id,
       ti.side,
       ti.amount_usd,
       ti.error_code,
       ti.idempotency_key,
       ti.shares_raw,
       ti.status,
       ti.submit_started_at,
       ti.prepared_snapshot,
       ti.quote_snapshot,
       ti.result,
       ti.order_id,
       ti.execution_id,
       ti.venue_order_id,
       ti.tx_signature,
       ti.funding_operation_id,
       ti.funding_reservation_id,
       a.wallet_address,
       a.wallet_chain,
       a.privy_user_id,
       a.privy_wallet_id,
       a.limits,
       m.venue_market_id,
       m.title AS market_title,
       m.status::text AS market_status,
       m.outcomes,
       m.metadata AS market_metadata,
       ti.updated_at
     FROM telegram_trade_intents ti
     LEFT JOIN telegram_bot_trading_authorizations a
       ON a.id = ti.authorization_id
     JOIN unified_markets m ON m.id = ti.market_id
     WHERE ti.status = ANY($1::text[]) AND ti.venue <> 'world'
       AND ($2::text IS NULL OR ti.telegram_user_id = $2)
       AND ($4::uuid IS NULL OR ti.id = $4::uuid)
     ORDER BY ti.updated_at ASC, ti.id ASC
     LIMIT $3`,
    [
      ["executing", "reconcile_required", "submitted"],
      input.telegramUserId ?? null,
      input.limit,
      input.intentId ?? null,
    ],
  );
  return result.rows;
}

export async function isTelegramVenueReconcileSchemaReady(
  db: DbQuery,
): Promise<boolean> {
  const result = await db.query<{ ready: boolean }>(
    `SELECT
       to_regclass('public.telegram_trade_intents') IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'telegram_trade_intents'
            AND column_name = 'prepared_snapshot'
       ) AS ready`,
  );
  return result.rows[0]?.ready === true;
}

export async function reconcileTelegramVenueIntents(
  db: DbQuery,
  trading: ApiBotTradingExecutor,
  input: {
    dryRun?: boolean;
    intentId?: string | null;
    limit?: number;
    telegramUserId?: string | number | null;
  } = {},
  dependencies: TelegramVenueReconcileDependencies = telegramVenueReconcileDependencies,
): Promise<TelegramVenueReconcileSummary> {
  const summary: TelegramVenueReconcileSummary = {
    busy: false,
    dryRun: input.dryRun !== false,
    inspected: 0,
    oldestAgeMs: null,
    recovered: 0,
    failedVerified: 0,
    pending: 0,
    skipped: 0,
    items: [],
  };
  if (!(await isTelegramVenueReconcileSchemaReady(db))) {
    summary.skipped = 1;
    return summary;
  }
  const transactional = db as TransactionalDbQuery;
  if (!transactional.connect) {
    summary.skipped = 1;
    return summary;
  }
  const client = await transactional.connect();
  try {
    await client.query("BEGIN");
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked",
      [RECONCILE_LOCK_KEY],
    );
    if (lock.rows[0]?.locked !== true) {
      summary.busy = true;
      await client.query("ROLLBACK");
      return summary;
    }
    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 5), 1), 25);
    const readHistoryReceipt =
      dependencies.readHistoryReceipt ?? createLimitlessHistoryReceiptReader();
    let historyRequestsLeft = 2;
    const rows = await loadCandidates(client, {
      intentId: input.intentId ?? null,
      limit,
      telegramUserId:
        input.telegramUserId == null ? null : String(input.telegramUserId),
    });
    for (const row of rows) {
      summary.inspected += 1;
      let inspection: Awaited<ReturnType<typeof inspectVenueSubmit>>;
      let postponedHistoryForCapacity = false;
      let newLimitlessLocator:
        | { txHash: string | null; providerOrderId: string | null }
        | undefined;
      let newLimitlessHistory: LimitlessHistoryObservation | undefined;
      let linkedLocalOrder: LinkedLocalOrderInspection | null = null;
      try {
        linkedLocalOrder = await inspectLinkedLocalOrder(client, row);
        inspection =
          linkedLocalOrder ?? (await dependencies.inspectVenueSubmit(row));
      } catch (error) {
        inspection = {
          state: error instanceof Error ? error.message : "inspection_failed",
          submitResult: null,
        };
      }
      if (
        row.venue === "limitless" &&
        (inspection.state === "limitless_clob_not_found" ||
          inspection.state === "limitless_clob_no_fill" ||
          inspection.state === "limitless_clob_rejected" ||
          inspection.state === "limitless_clob_status_pending")
      ) {
        try {
          const saved = recoveryPayload(row.prepared_snapshot);
          const context = saved?.submissionContext;
          const negative = inspection.state !== "limitless_clob_status_pending";
          if (
            isRecord(context) &&
            Object.hasOwn(context, "collateralFeeModule")
          ) {
            const retainedLocator = readLimitlessObservedLocator(
              row.result?.limitlessLocator,
            );
            const savedHash = canonicalLimitlessTransactionHash(
              row.tx_signature,
            );
            const exactHash = canonicalLimitlessTransactionHash(
              inspection.submitResult?.txSignature,
            );
            const exactProviderId =
              inspection.submitResult?.venueOrderId ?? row.venue_order_id;
            const providerOrderId =
              retainedLocator.providerOrderId ?? exactProviderId;
            const locatorConflict =
              retainedLocator.providerOrderId !== null &&
              exactProviderId !== null &&
              retainedLocator.providerOrderId !== exactProviderId;
            const hasLocalHistory = await hasExactCollateralHistory(
              client,
              row,
              providerOrderId,
            );
            if (
              !locatorConflict &&
              ((exactHash && !retainedLocator.hashes.includes(exactHash)) ||
                (!retainedLocator.providerOrderId &&
                  !negative &&
                  exactProviderId))
            )
              newLimitlessLocator = {
                txHash: exactHash,
                providerOrderId: exactProviderId,
              };
            const knownHashes = [
              ...new Set(
                [
                  ...retainedLocator.hashes,
                  savedHash,
                  locatorConflict ? null : exactHash,
                ].filter((hash): hash is string => Boolean(hash)),
              ),
            ];
            const assessments = new Map<string, "matched" | "unmatched">();
            const clientOrderId = readString(
              preparedKeys(row.prepared_snapshot)?.clientOrderId,
            );
            const tokenId = readString(saved?.tokenId);
            const handoffId = sealedDirectHandoffId(row);
            const proofInput =
              row.user_id &&
              row.action !== "redeem" &&
              !row.funding_operation_id &&
              tokenId &&
              handoffId &&
              clientOrderId ===
                deterministicLimitlessDirectHandoffClientOrderId(handoffId)
                ? {
                    db: client,
                    readReceipt: readHistoryReceipt,
                    userId: row.user_id,
                    tokenId,
                    clientOrderId,
                    side:
                      row.action === "buy"
                        ? ("BUY" as const)
                        : ("SELL" as const),
                    submission: {
                      context,
                      order: saved?.orderPayload,
                    },
                    providerOrderId,
                    observeUnboundLocators:
                      knownHashes.length > 0 && !providerOrderId,
                    extraLocators: knownHashes.map((tx_hash) => ({
                      tx_hash,
                      provider_order_id: providerOrderId,
                    })),
                    onLocatorResult: (
                      hash: string,
                      result: "matched" | "unmatched",
                    ) => assessments.set(hash, result),
                  }
                : null;
            let proof =
              proofInput && (hasLocalHistory || knownHashes.length)
                ? await observeLimitlessCollateralHistoryFill(proofInput)
                : null;
            let absenceClear = false;
            const ownerId = saved?.ownerId;
            const postedAt = row.submit_started_at;
            const canReadFresh =
              !proof &&
              proofInput &&
              typeof ownerId === "number" &&
              Number.isSafeInteger(ownerId) &&
              ownerId > 0 &&
              postedAt instanceof Date &&
              Date.now() - postedAt.getTime() >=
                LIMITLESS_DIRECT_NOT_FOUND_GRACE_MS &&
              env.limitlessHmacSecret &&
              env.limitlessHmacTokenId;
            postponedHistoryForCapacity =
              Boolean(canReadFresh) && historyRequestsLeft <= 0;
            if (canReadFresh && !postponedHistoryForCapacity) {
              historyRequestsLeft--;
              const investigation =
                await inspectLimitlessFreshCollateralHistory({
                  proofInput,
                  scope: {
                    ownerId,
                    clientOrderId: proofInput.clientOrderId,
                    postedAt,
                    providerOrderId,
                    historyScan: retainedLocator.historyScan,
                    tokenId: proofInput.tokenId,
                    side: proofInput.side,
                    marketSlug: readString(saved?.marketSlug) ?? undefined,
                  },
                  readHistoryPage: (scope) =>
                    readDirectLimitlessHistory(
                      {
                        apiBase: env.limitlessApiBase,
                        apiVersion: env.limitlessApiVersion,
                        timeoutMs: env.limitlessApiTimeoutMs,
                        hmacSecret: env.limitlessHmacSecret,
                        hmacTokenId: env.limitlessHmacTokenId,
                      },
                      scope,
                    ),
                  retain: async (history) => {
                    newLimitlessHistory = history;
                  },
                });
              proof = investigation.proof;
              absenceClear =
                investigation.absenceClear &&
                !locatorConflict &&
                !retainedLocator.overflow &&
                !(
                  inspection.state === "limitless_clob_not_found" &&
                  (retainedLocator.exactIdentityUnresolved ||
                    (retainedLocator.providerOrderId &&
                      knownHashes.length === 0))
                ) &&
                knownHashes.every(
                  (hash) => assessments.get(hash) === "unmatched",
                );
            }
            if (proof) {
              inspection = {
                state: "limitless_clob_finalized_history",
                submitResult: {
                  venue: "limitless",
                  status: "filled",
                  venueOrderId: proof.providerOrderId,
                  orderHash: proof.txHash,
                  txSignature: proof.txHash,
                  price: proof.price,
                  size: proof.size,
                  raw: { recoveredFromFinalizedHistory: true },
                },
              };
            } else if (!negative || hasLocalHistory || !absenceClear) {
              inspection = {
                state: "limitless_clob_history_conflict",
                submitResult: null,
              };
            }
          }
        } catch {
          inspection = {
            state: "limitless_clob_history_lookup_failed",
            submitResult: null,
          };
        }
      }
      const item: TelegramVenueReconcileAuditItem = {
        ageMs:
          row.updated_at instanceof Date &&
          Number.isFinite(row.updated_at.getTime())
            ? Math.max(0, Date.now() - row.updated_at.getTime())
            : null,
        intentId: row.id,
        localExecutionId: null,
        localOrderId: linkedLocalOrder?.persisted?.orderId ?? row.order_id,
        preparedKeys: preparedKeys(row.prepared_snapshot),
        refs: {
          txSignature: inspection.submitResult?.txSignature ?? row.tx_signature,
          venueOrderId:
            inspection.submitResult?.venueOrderId ?? row.venue_order_id,
        },
        result: "pending",
        venue: row.venue,
        venueState: inspection.state,
      };
      if (item.ageMs != null) {
        summary.oldestAgeMs = Math.max(summary.oldestAgeMs ?? 0, item.ageMs);
      }
      const submitResult = inspection.submitResult;
      if (!submitResult) {
        const reconcileNow = new Date();
        if (
          resolveLimitlessDirectNotFoundState(
            row,
            inspection.state,
            reconcileNow,
          ) === "definitive_failure"
        ) {
          if (summary.dryRun) {
            item.result = "failed";
            summary.failedVerified += 1;
            summary.items.push(item);
          } else {
            const keys = preparedKeys(row.prepared_snapshot);
            const finalized = await finalizeLimitlessDirectNotFound({
              clientOrderId: readString(keys?.clientOrderId) as string,
              db: client,
              idempotencyKey: row.idempotency_key,
              intentId: row.id,
              now: reconcileNow,
              expectedLocator: row.result?.limitlessLocator,
            });
            item.result = finalized ? "failed" : "pending";
            if (finalized) summary.failedVerified += 1;
            else summary.pending += 1;
            summary.items.push(item);
          }
          continue;
        }
        if (
          inspection.state === "funding_confirmed" ||
          inspection.state === "funding_not_found" ||
          inspection.state === "funding_reverted"
        ) {
          item.result = "failed";
          summary.failedVerified += 1;
          summary.items.push(item);
          if (!summary.dryRun) {
            await finalizeFundingOnlyIntent({
              db: client,
              intentId: row.id,
              state: inspection.state,
            });
          }
          continue;
        }
        if (isDefinitiveRejectedNotFound(row, inspection.state)) {
          item.result = "failed";
          summary.failedVerified += 1;
          summary.items.push(item);
          if (!summary.dryRun) {
            await finalizeDefinitiveRejectedIntent({
              db: client,
              intentId: row.id,
              state: inspection.state,
            });
          }
          continue;
        }
        item.result = inspection.state.startsWith("missing_")
          ? "skipped"
          : "pending";
        if (item.result === "skipped") summary.skipped += 1;
        else summary.pending += 1;
        summary.items.push(item);
        if (
          !summary.dryRun &&
          (!postponedHistoryForCapacity ||
            newLimitlessLocator ||
            newLimitlessHistory)
        ) {
          await recordAuditOnly({
            db: client,
            intentId: row.id,
            state: inspection.state,
            limitlessLocator: newLimitlessLocator,
            limitlessHistory: newLimitlessHistory,
          });
        }
        continue;
      }
      item.result = "verified";
      if (summary.dryRun) {
        summary.items.push(item);
        continue;
      }
      if (linkedLocalOrder?.persisted && linkedLocalOrder.submitResult) {
        await finalizeRecoveredIntent({
          db: client,
          intentId: row.id,
          persisted: linkedLocalOrder.persisted,
          state: linkedLocalOrder.state,
          submitResult: linkedLocalOrder.submitResult,
        });
        const failed = linkedLocalOrder.submitResult.status !== "filled";
        item.result = failed ? "failed" : "recovered";
        if (failed) summary.failedVerified += 1;
        else summary.recovered += 1;
        summary.items.push(item);
        continue;
      }
      if (row.action === "redeem") {
        const failed = submitResult.status === "failed";
        await client.query(
          `UPDATE telegram_trade_intents
              SET status = $2,
                  error_code = $3,
                  error_message = $4,
                  tx_signature = coalesce(tx_signature, $5),
                  submitted_at = coalesce(submitted_at, now()),
                  result = coalesce(result, '{}'::jsonb) || $6::jsonb,
                  updated_at = now()
            WHERE id = $1
              AND status = ANY($7::text[])`,
          [
            row.id,
            failed ? "failed" : "filled",
            failed ? inspection.state : null,
            failed
              ? inspection.state === "redeem_payout_missing"
                ? "Redemption transaction did not deliver the expected pUSD payout."
                : "Redemption transaction reverted."
              : null,
            submitResult.txSignature,
            JSON.stringify({
              venueReconcile: {
                checkedAt: new Date().toISOString(),
                state: inspection.state,
                submitResult,
              },
            }),
            ["executing", "reconcile_required", "submitted"],
          ],
        );
        const payoutRaw = isRecord(submitResult.raw)
          ? readString(submitResult.raw.actualPayoutRaw)
          : null;
        const setup = isRecord(row.result?.setupTransaction)
          ? row.result.setupTransaction
          : null;
        if (!failed && payoutRaw && row.user_id) {
          await createNotificationSafe(
            client,
            buildRedemptionNotification({
              amountUsd: payoutRaw ? Number(payoutRaw) / 1_000_000 : null,
              marketId: row.market_id,
              txHash: submitResult.txSignature,
              userId: row.user_id,
              venue: "polymarket",
              walletAddress:
                readString(setup?.depositWallet) ?? row.wallet_address,
            }),
          );
        }
        if (failed) summary.failedVerified += 1;
        else summary.recovered += 1;
        item.result = failed ? "failed" : "recovered";
        summary.items.push(item);
        continue;
      }
      const collateralSubmission = recoveryPayload(
        row.prepared_snapshot,
      )?.submissionContext;
      const collateralNoFill =
        row.venue === "limitless" &&
        submitResult.status === "no_fill" &&
        isRecord(collateralSubmission) &&
        Object.hasOwn(collateralSubmission, "collateralFeeModule");
      if (submitResult.status === "failed" || collateralNoFill) {
        const closed = await client.query(
          `UPDATE telegram_trade_intents
              SET status = 'failed',
                  error_code = case when $6::boolean then 'limitless_trade_no_fill' else 'venue_submit_failed' end,
                  error_message = case when $6::boolean then 'Limitless could not fill the order.'
                    else 'Venue reconciliation confirmed a failed submit.' end,
                  tx_signature = coalesce(tx_signature, $2),
                  venue_order_id = coalesce(venue_order_id, $3),
                  result = coalesce(result, '{}'::jsonb) || $4::jsonb,
                  updated_at = now()
            WHERE id = $1
              AND status = ANY($5::text[])
              AND (result->'limitlessLocator') is not distinct from $7::jsonb
              AND ${safeTelegramLimitlessNegativeSql("$3::text")}`,
          [
            row.id,
            submitResult.txSignature,
            submitResult.venueOrderId,
            JSON.stringify({
              venueReconcile: {
                checkedAt: new Date().toISOString(),
                state: inspection.state,
                submitResult,
              },
            }),
            ["executing", "reconcile_required", "submitted"],
            collateralNoFill,
            row.result?.limitlessLocator == null
              ? null
              : JSON.stringify(row.result.limitlessLocator),
          ],
        );
        if (closed.rowCount) summary.failedVerified += 1;
        else summary.pending += 1;
        item.result = closed.rowCount ? "failed" : "pending";
        summary.items.push(item);
        continue;
      }
      const intent = reconstructTradeIntent(row);
      const prepared = intent ? reconstructPreparedTrade(row, intent) : null;
      if (!intent || !prepared) {
        await recordAuditOnly({
          db: client,
          intentId: row.id,
          state: `${inspection.state}:prepared_payload_missing`,
          submitResult,
        });
        summary.skipped += 1;
        item.result = "skipped";
        item.venueState = `${inspection.state}:prepared_payload_missing`;
        summary.items.push(item);
        continue;
      }
      try {
        const persisted = await trading.persistTrade({
          intent,
          prepared,
          submitResult,
        });
        await trading.applyTradeEffects({ intent, persisted, submitResult });
        await finalizeRecoveredIntent({
          db: client,
          intentId: row.id,
          persisted,
          state: inspection.state,
          submitResult,
        });
        item.localExecutionId = persisted.executionId;
        item.localOrderId = persisted.orderId;
        item.result = "recovered";
        summary.recovered += 1;
      } catch (error) {
        await recordAuditOnly({
          db: client,
          intentId: row.id,
          state: `${inspection.state}:persistence_failed:${
            error instanceof Error ? error.message : "unknown"
          }`,
          submitResult,
        });
        item.result = "skipped";
        summary.skipped += 1;
      }
      summary.items.push(item);
    }
    await client.query("COMMIT");
    return summary;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
