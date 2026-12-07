import crypto from "node:crypto";
import type { Pool } from "@hunch/infra";
import type { SocialSourceRef } from "../schemas/social-trade.js";
import {
  retainClientCopyBeforeSubmission,
  linkPersistedCopy,
  markCopyDefinitiveProviderRejection,
  type RetainedCopyAttempt,
} from "./social-copy.js";
import { rawDecimal } from "./verified-buy.js";
import { notifyPolymarketDefinitiveRejection } from "./polymarket-order-rejection.js";
import {
  advanceDirectFok,
  claimDirectFok,
  directFokView,
  observeDirectFok,
  readDirectFok,
  type DirectFokKey,
} from "./polymarket-direct-fok-attempt.js";
import { fetchPolymarketAssetBindings } from "@hunch/db";
import { selectPolymarketTradeAsset } from "./polymarket-trade-asset-selection.js";
import { isRpcRateLimit } from "@hunch/shared";
import {
  POLYMARKET_PROTOCOL_CONTRACTS,
  normalizePolymarketAssetId,
  parsePolymarketAssetContext,
  type PolymarketAssetContext,
  type PolymarketOrderDomainVersion,
  type PolymarketProtocolVersion,
} from "@hunch/shared";
import {
  resolvePolymarketAssetContext,
  resolvePolymarketOrderAssetContext,
  readPolymarketStoredOrderContext,
  polymarketContextFromMarketInfo,
  polymarketContextFromBinding,
  PolymarketAssetContextError,
  loadPolymarketHoldingLedgers,
  selectPolymarketSyncedOrderContext,
} from "./polymarket-asset-context.js";
import { ethers } from "ethers";

import {
  AuthService,
  type User,
  type VenueCredentials,
  type VenueCredentialsInfo,
} from "../auth.js";
import { pool, type DbQuery } from "../db.js";
import { env } from "../env.js";
import { markHotTokens } from "../lib/hot-tokens.js";
import {
  assertFundingReservationReadyForTrade,
  fetchFundingConsumerReservationForUser,
  releaseFundingReservationForDefinitiveTradeFailure,
} from "../funding/persistence/funding-evidence-repository.js";
import {
  canonicalJsonHash,
  canonicalJsonEqual,
} from "../funding/persistence/canonical.js";
import {
  buildFundingTradeConsumerIntent,
  compareFundingTradeConsumerIntentToConfirmedBound,
} from "../funding/persistence/funding-trade-consumer-intent.js";
import {
  markFundingTradeAttemptSubmissionStarted,
  recordFundingTradeAttemptOutcome,
} from "../funding/persistence/funding-trade-attempt-repository.js";
import { FundingPersistenceError } from "../funding/persistence/funding-operation-repository.js";
import { requestPriceRefreshForTokens } from "../lib/price-refresh.js";
import { isRecord } from "../lib/type-guards.js";
import { fetchPolymarketMarketInfo } from "../repos/polymarket-markets.js";
import {
  claimFundingTradeAttemptForVenueConsumer,
  claimTelegramAppHandoffV2DirectTradeSubmission,
  failTelegramAppHandoffV2DirectTradeSubmission,
  type TelegramAppHandoffV2DirectTradeSubmission,
  type TelegramAppHandoffV2ScopeAssertion,
} from "../repos/telegram-app-handoff-v2-direct-trade-repository.js";
import {
  fetchStoredOrderWalletContext,
  storeOrder,
} from "../repos/orders-repo.js";
import {
  buildOrderNotification,
  createNotificationSafe,
} from "./notifications.js";
import { applyOptimisticPositionTrade } from "./positions-optimistic.js";
import { venueLifecycleAllowsTradingAction } from "./venue-lifecycle.js";
import { tryRecordReferralFirstTradeConversion } from "./analytics-referrals.js";
import {
  amountUsd,
  applyOrderTradeEffects,
  assertServerEvmWalletAuthorization,
  createCapability,
  createServerWalletClient,
  buildTelegramTradeSourceMetadata,
  executePreparedTradeLifecycle,
  extractQuoteRaw,
  getPrivyWalletId,
  hasServerWalletClientConfig,
  isOrderable,
  loadMarketForVenue,
  normalizeSide,
  parsePreparedPayload,
  POLYGON_CHAIN_ID,
  readiness,
  resolvePolymarketBotPolicyFundingCapability,
  readNumber,
  readString,
  signEvmTypedData,
  toChecksumAddress,
  tokenForSide,
  tradingError,
  USDC_SCALE,
  verifyLinkedWallet,
  ZERO_BYTES32,
  type PreparedPayloadBase,
} from "./api-trading-common.js";
import { POLYMARKET_FUNDING_ROUTER_MAX_APPROVAL_RAW } from "./polymarket-automation-policy.js";
import type {
  ApiTradingApplicationServiceInput,
  ApiVenueTradingExecutor,
} from "./api-trading-types.js";
import {
  resolvePolymarketFeePolicySnapshot,
  validatePolymarketOrderBuilderCodeForConfig,
  type PolymarketFeePolicySnapshot,
} from "./polymarket-builder-fees.js";
import {
  extractOrderArray,
  extractOrderId,
  extractTokenId,
  fetchPolymarketOrderByHash,
  normalizeOpenOrder,
  polymarketL2Request,
  readCompletePolymarketOpenOrderPage,
  type PolymarketL2Credentials,
} from "./polymarket-clob-l2.js";
import {
  POLYMARKET_ORDER_TYPES,
  POLYMARKET_TYPED_DATA_SIGN_TYPES,
} from "./polymarket-signing-schema.js";
import { wrapDepositWalletOrderSignature } from "./polymarket-order-signature.js";
import {
  derivePolymarketFunders,
  isCanonicalPolymarketFunderCandidate,
  type PolymarketFunderCandidate,
} from "./polymarket-funder.js";
import {
  buildEmbeddedExecutionSingleFlightKey,
  type EmbeddedExecutionSingleFlightRedis,
  getEmbeddedExecutionSingleFlightPromise,
  runEmbeddedExecutionSingleFlight,
} from "./embedded-execution-singleflight.js";
import {
  executeServerEmbeddedEthereumTransaction,
  type EmbeddedEthereumTransactionSpec,
} from "./embedded-ethereum.js";
import { toPublicFundingTradeError } from "./funding-trade-public-errors.js";
import { requestPolymarketCredentials } from "./polymarket-credentials.js";
import {
  buildEmbeddedPolymarketConnectPayload,
  buildEmbeddedPolymarketConnectRequest,
  buildEmbeddedPolymarketOrderRequest,
  buildEmbeddedPolymarketTypedDataRequest,
  executeEmbeddedPolymarketConnectRequest,
  executeEmbeddedPolymarketOrderRequest,
  executeEmbeddedPolymarketTypedDataRequest,
  executeEmbeddedSignerApprovalRequests,
  prepareEmbeddedPolymarketSignerApprovalRequests,
  prepareEmbeddedPolymarketSignerApprovalTransactions,
  embeddedPolymarketAutomationApprovalsReady,
  resolveEmbeddedPolymarketWalletContext,
  type DepositWalletBatchPurpose,
  type EmbeddedPolymarketTypedData,
  type EmbeddedPolymarketWalletReference,
  type PolymarketOrderPayload,
} from "./polymarket-embedded.js";
import {
  inspectPolymarketDepositWallet,
  type PolymarketDepositWalletDerivation,
} from "./polymarket-deposit-wallet-derivation.js";
import { computePolymarketAccountMaxSpend } from "./polymarket-account-max-spend.js";
import {
  findMaxPolymarketMarketBuyUsdForFunds,
  quotePolymarketOrder,
} from "./polymarket-trading-service.js";
import { buildPolymarketRedemptionPlan } from "./polymarket-redemption-plan.js";
import {
  fetchErc1155BalancesByOwner,
  fetchEvmCode,
  fetchPolymarketOrderStatus,
  fetchPolymarketOrderStatusV2,
} from "./polygon-rpc.js";

import {
  buildPolymarketOrderDomain,
  computePolymarketOrderHashV2,
} from "./polymarket-order-hash.js";
import {
  fetchPolymarketOnchainSnapshot,
  POLYGON_NATIVE_USDC_ADDRESS,
} from "./polymarket-onchain.js";
import {
  type PolymarketClosedReasonHint,
  type PolymarketNoFillTerminalStatus,
  type PolymarketTerminalReconcileStatus,
  POLYMARKET_UNCONFIRMED_STATUS,
  POLYMARKET_TRADING_PAUSED_CODE,
  canApplyPolymarketNoFillTerminalStatus,
  extractPolymarketImmediateFill,
  isPolymarketTradingPausedResponse,
  isPolymarketUnconfirmedStatus,
  resolvePolymarketTerminalReconcileStatus,
  resolvePolymarketUnconfirmedReconcileDecision,
  summarizePolymarketClobOrderExecution,
  summarizePolymarketOnchainOrderExecution,
  summarizePolymarketV2OnchainOrderExecution,
} from "./polymarket-order-execution.js";
import { syncPolymarketTradesForSigner } from "./positions-sync.js";
import {
  fetchOpenOrderCollateralLocks,
  fetchPolymarketOpenOrderPositionLocks,
} from "./open-order-collateral.js";
import {
  calculatePolymarketQuote,
  validatePolymarketLimitBuy,
  calculatePolymarketSignedBuyRequiredSpendRaw,
  quotePolymarketMarketBuyWithinBudget,
  loadPolymarketQuoteContext,
  PolymarketQuoteError,
  type PolymarketQuoteResult,
} from "./polymarket-quote.js";
import {
  computePolymarketClobOpenOrderLocks,
  computePolymarketClobOpenPositionLocks,
  computePolymarketExecutableFunds,
  computePolymarketFundingRouterPusdAvailableRaw,
  evaluatePolymarketBuyApprovalReadiness,
  polymarketAllowanceSatisfiesBuyApproval,
  polymarketPositionLockKey,
  type PolymarketFunderExecutionKind,
} from "./polymarket-max-spend.js";
import {
  buildPolymarketFundingPlan,
  PolymarketFundingPlanError,
  type PolymarketFundingPlan,
} from "./polymarket-funding-router.js";
import type {
  EnsureReadinessInput,
  EnsureReadinessResult,
  PersistedTrade,
  PersistTradeInput,
  PrepareTradeInput,
  PreparedTrade,
  SubmitPreparedTradeInput,
  SubmitResult,
  TradeIntent,
  TradeQuote,
  TradeQuoteInput,
  TradeSide,
  TradingReadiness,
  TradingReadinessInput,
} from "./trading-types.js";

const POLY_DECIMALS = 6;
const POLYMARKET_CREDENTIALS_INVALID_CODE = "polymarket_credentials_invalid";
const POLYMARKET_TRADING_PAUSED_MESSAGE =
  "Polymarket trading is temporarily paused. No order was accepted. Try again later.";
const POLYMARKET_UNCONFIRMED_LIMIT = 25;
const POLYMARKET_CLOB_NOT_FOUND_NO_FILL_GRACE_MS = 10_000;
const POLYMARKET_UNCONFIRMED_TRADE_SYNC_LOOKBACK_MS = 30_000;
const POLYMARKET_ORDER_RETRY_DELAYS_MS = [250, 750, 1500] as const;
const POLYMARKET_SELL_BALANCE_CHANGED_CODE = "POLYMARKET_SELL_BALANCE_CHANGED";
const POLYMARKET_SERVICE_NOT_READY_STATUS = 425;
const POLYMARKET_SUBMIT_SETTLEMENT_ATTEMPTS = 5;
const POLYMARKET_SUBMIT_SETTLEMENT_DELAY_MS = 800;
const EVM_ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const ERC20_APPROVAL_INTERFACE = new ethers.Interface([
  "function approve(address spender,uint256 amount) returns (bool)",
]);

type PolymarketL2RequestResult = Awaited<
  ReturnType<typeof polymarketL2Request>
>;

type PolymarketPreparedPayload = PreparedPayloadBase & {
  action: PolymarketSide;
  exchangeAddress: string;
  feePolicySnapshot: unknown;
  kind: "polymarket";
  orderHash: string;
  orderPayload: Record<string, unknown>;
  orderType: "FOK";
  positionWalletAddress: string;
  price: number | null;
  /** Fee-inclusive collateral cap required by this signed BUY order. */
  requiredSpendRaw: string | null;
  size: number | null;
  tokenId: string | null;
  assetContext?: PolymarketAssetContext | null;
};

type PolymarketBotQuoteRaw = PolymarketQuoteResult & {
  feePolicySnapshot?: PolymarketFeePolicySnapshot | null;
  fundingPlan?: PolymarketFundingPlan | null;
};

type PolymarketSide = "BUY" | "SELL";
type PolymarketOrderType = "FAK" | "FOK" | "GTC" | "GTD";
type PolymarketClobOrderType = "FAK" | "FOK" | "GTC" | "GTD";

type PolymarketRouteLogger = {
  error?: (input: unknown, message?: string) => void;
  warn?: (input: unknown, message?: string) => void;
};

type PolymarketWarnLogger = {
  warn: (input: unknown, message?: string) => void;
};

function optionalWarnLogger(
  log?: PolymarketRouteLogger | null,
): PolymarketWarnLogger | undefined {
  return log?.warn
    ? {
        warn: (input, message) => log.warn?.(input, message),
      }
    : undefined;
}

function requiredWarnLogger(
  log?: PolymarketRouteLogger | null,
): PolymarketWarnLogger {
  return optionalWarnLogger(log) ?? { warn: () => undefined };
}

type PolymarketClientOrderBody = {
  sourceRef?: SocialSourceRef;
  copyIdempotencyKey?: string;
  assetContext?: PolymarketAssetContext;
  deferExec?: boolean;
  exchangeAddress?: string | null;
  negRisk?: boolean | null;
  order: Record<string, unknown>;
  orderType?: unknown;
  postOnly?: boolean;
  positionWalletAddress?: string | null;
  fundingOperationId?: string;
  fundingReservationId?: string;
  telegramAppHandoffId?: string;
  telegramAppHandoffPlanFingerprint?: string;
};

type PolymarketOpenOrdersQuery = {
  asset_id?: string | null;
  assetId?: string | null;
  id?: string | null;
  market?: string | null;
};

type PolymarketBalanceAllowanceSyncBody = {
  assetContext?: PolymarketAssetContext;
  assetType: string;
  signatureType?: number | null;
  tokenId?: string | null;
};

type PolymarketCancelOrderBody = {
  orderID: string;
};

type PolymarketOrderHashBody = {
  assetContext?: PolymarketAssetContext;
  exchangeAddress?: string | null;
  negRisk?: boolean | null;
  order: Record<string, unknown>;
};

type PolymarketMaxSpendBody = {
  assetContext?: PolymarketAssetContext;
  limitPrice?: number;
  verifyFunding?: boolean;
  connectedExternalWalletRefs?: string[];
  amountType?: string | null;
  funderAddress?: string | null;
  fundingScope?: "account" | null;
  orderType?: string | null;
  slippageBps?: number | null;
  tokenId: string;
};

type PolymarketFunderDeriveQuery = {
  includeMagicProxy?: unknown;
  refresh?: unknown;
  walletAddress?: string | null;
};

type PolymarketFunderDeriveBatchBody = {
  includeMagicProxy?: boolean | null;
  refresh?: boolean | null;
  wallets: string[];
};

type PolymarketQuoteBody = {
  assetContext?: PolymarketAssetContext;
  strictSlippage?: boolean;
  amount?: number | null;
  amountType?: "usd" | "shares" | null;
  amountUsd?: number | null;
  includeFundingPlan?: boolean | null;
  includeSellAvailability?: boolean;
  limitPrice?: number | null;
  orderType?: PolymarketOrderType | null;
  postOnly?: boolean | null;
  side: PolymarketSide;
  slippageBps?: number | null;
  tokenId: string;
};

const POLYMARKET_INTERACTIVE_QUOTE_TIMEOUT_MS = 12_000;

async function withinPolymarketInteractiveQuoteDeadline<T>(
  promise: Promise<T>,
  timeoutMs = POLYMARKET_INTERACTIVE_QUOTE_TIMEOUT_MS,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(
      () =>
        reject(
          new PolymarketQuoteError(
            504,
            "Polymarket quote timed out. Try again.",
            "quote_timeout",
          ),
        ),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

type PolymarketMarketInfoQuery = {
  conditionId?: string | null;
  marketId?: string | null;
  tokenId?: string | null;
  positionContract?: string;
};

type PolymarketOrderParamsQuery = {
  tokenId: string;
};

type PolymarketAccountQuery = {
  funderAddress?: string | null;
  refresh?: boolean | null;
};

type PolymarketRedemptionPlanQuery = {
  positionContract?: string | null;
  positionSize?: string | null;
  conditionId?: string | null;
  funderAddress?: string | null;
  negRisk?: boolean | null;
  negRiskParentConditionId?: string | null;
  negRiskRequestId?: string | null;
  outcome: "YES" | "NO";
  questionId?: string | null;
  tokenId: string;
};

type PolymarketEmbeddedSignOrderPrepareBody = {
  exchangeAddress: string;
  order: PolymarketOrderPayload;
};

type PolymarketEmbeddedSignOrderBody =
  PolymarketEmbeddedSignOrderPrepareBody & {
    authorizationSignature: string;
  };

type PolymarketEmbeddedSignTypedDataPrepareBody = {
  depositWalletBatchPurpose?: DepositWalletBatchPurpose | null;
  id?: string | null;
  label?: string | null;
  typedData: EmbeddedPolymarketTypedData;
};

type PolymarketEmbeddedSignTypedDataBody =
  PolymarketEmbeddedSignTypedDataPrepareBody & {
    authorizationSignature: string;
  };

type EmbeddedAuthorizationRequestSignature = {
  id: string;
  signature: string;
};

type PolymarketEmbeddedEnsureReadyBody = {
  funderAddress?: string | null;
};

type PolymarketEmbeddedEnsureReadyExecuteBody =
  PolymarketEmbeddedEnsureReadyBody & {
    connectNonce?: number | null;
    connectTimestamp?: string | null;
    signedRequests: EmbeddedAuthorizationRequestSignature[];
  };

type PolymarketOrdersSyncBody = {
  orderIds?: string[];
  targetWalletAddress?: string | null;
};

type PolymarketSyncLogger = {
  error: (input: unknown, message?: string) => void;
  warn: (input: unknown, message?: string) => void;
};

type PolymarketAccountPayload = Record<string, unknown>;

type PolymarketAccountCacheEntry = {
  value: PolymarketAccountPayload;
  expiresAt: number;
};

const polymarketAccountCache = new Map<string, PolymarketAccountCacheEntry>();
const polymarketAccountInflight = new Map<
  string,
  Promise<PolymarketAccountPayload>
>();

type PolymarketUnconfirmedRow = {
  id: string;
  venue_order_id: string | null;
  token_id: string | null;
  side: string | null;
  wallet_address: string | null;
  price: number | string | null;
  size: number | string | null;
  order_type: string | null;
  order_hash: string | null;
  order_payload: unknown | null;
  order_payload_version: string | null;
  posted_at: Date | null;
};

export type PolymarketClientSignedOrderResult =
  | {
      ok: false;
      payload: Record<string, unknown>;
      statusCode: number;
    }
  | {
      ok: true;
      payload: {
        ok: true;
        venue: "polymarket";
        orderId: string;
        orderHash: string;
        status: string;
        stored: string;
        state?: ReturnType<typeof directFokView>["state"];
        nextAction?: ReturnType<typeof directFokView>["nextAction"];
        referralFirstTrade?: unknown;
        payload: unknown;
      };
    };

export type PolymarketRouteOperationResult =
  | {
      ok: false;
      payload: Record<string, unknown>;
      statusCode: number;
    }
  | {
      ok: true;
      payload: Record<string, unknown>;
    };

const capabilities = createCapability({
  authorizationMode: "embedded_privy_evm",
  supportsSell: true,
  venue: "polymarket",
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeAddress(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "1" || normalized === "true" || normalized === "yes") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no") {
    return false;
  }
  return undefined;
}

function normalizeFeeBps(value: unknown): number {
  if (value == null || value === "") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function normalizeEvmAddress(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return ethers.getAddress(value);
  } catch {
    return null;
  }
}

function approvalSatisfiesEmbeddedAutomation(
  value: bigint | null | undefined,
): boolean {
  return polymarketAllowanceSatisfiesBuyApproval(value);
}

function isEvmAddress(value: string | null | undefined): value is string {
  return typeof value === "string" && EVM_ADDRESS_RE.test(value.trim());
}

function buildPolymarketCancelSignerCandidates(inputs: {
  requestedWalletAddress: string | null | undefined;
  storedSignerAddress: string | null | undefined;
  storedWalletAddress: string | null | undefined;
}): string[] {
  return Array.from(
    new Map(
      [
        inputs.storedSignerAddress,
        inputs.requestedWalletAddress,
        inputs.storedWalletAddress,
      ]
        .filter(isEvmAddress)
        .map((address) => [address.toLowerCase(), address]),
    ).values(),
  );
}

type EmbeddedPolymarketEnsureReadyIdentity =
  | { user: User; userId?: never; walletId?: never }
  | { user?: never; userId: string; walletId: string };

export async function resolveEmbeddedPolymarketEnsureReadyState(
  input: {
    requestedFunder?: string | null;
    signer: string;
    protocolVersion?: PolymarketProtocolVersion;
    action?: TradeSide;
  } & EmbeddedPolymarketEnsureReadyIdentity,
) {
  const userId = input.user?.id ?? input.userId?.trim() ?? "";
  if (!userId) {
    throw new Error("Polymarket readiness requires a user id.");
  }
  const context: EmbeddedPolymarketWalletReference = input.user
    ? await resolveEmbeddedPolymarketWalletContext({
        user: input.user,
        signer: input.signer,
      })
    : {
        signer:
          normalizeEvmAddress(input.signer) ??
          (() => {
            throw new Error("Polymarket readiness requires a valid signer.");
          })(),
        walletId:
          input.walletId?.trim() ||
          (() => {
            throw new Error("Polymarket readiness requires a wallet id.");
          })(),
      };
  const credsInfo = await AuthService.getVenueCredentialsInfo(
    userId,
    "polymarket",
    input.signer,
  );
  const storedFunder = credsInfo?.funderAddress ?? null;
  const funderDerivation = await derivePolymarketFunders({
    signer: input.signer,
    storedFunder: input.requestedFunder ?? storedFunder,
    includeMagicProxy: true,
    bypassCodeCache: true,
  });
  const signerNormalized = normalizeEvmAddress(input.signer);
  const findCandidate = (address: string | null | undefined) => {
    const normalized = normalizeEvmAddress(address);
    if (!normalized) return null;
    return (
      funderDerivation.candidates.find(
        (candidate) => normalizeEvmAddress(candidate.funder) === normalized,
      ) ?? null
    );
  };
  const requestedCandidate = findCandidate(input.requestedFunder ?? null);
  const storedCandidate =
    requestedCandidate &&
    storedFunder &&
    normalizeEvmAddress(storedFunder) ===
      normalizeEvmAddress(requestedCandidate.funder)
      ? requestedCandidate
      : findCandidate(storedFunder);
  const desiredDistinctCandidate =
    (requestedCandidate &&
    normalizeEvmAddress(requestedCandidate.funder) !== signerNormalized
      ? requestedCandidate
      : null) ??
    (storedCandidate &&
    normalizeEvmAddress(storedCandidate.funder) !== signerNormalized
      ? storedCandidate
      : null);
  let canonicalDepositWallet: PolymarketDepositWalletDerivation | null = null;
  if (desiredDistinctCandidate?.signatureType === 3) {
    canonicalDepositWallet = await inspectPolymarketDepositWallet({
      owner: input.signer,
      rpcUrl: env.polygonRpcUrl,
      timeoutMs: env.polygonRpcTimeoutMs,
    });
    if (
      !isCanonicalPolymarketFunderCandidate({
        candidate: desiredDistinctCandidate,
        canonicalDepositWallet,
        signer: input.signer,
      })
    ) {
      throw new Error(
        "Polymarket funder is not the canonical deployed Deposit Wallet for this signer.",
      );
    }
  }
  const canPreserveDistinctCandidate = Boolean(
    desiredDistinctCandidate &&
    isCanonicalPolymarketFunderCandidate({
      candidate: desiredDistinctCandidate,
      canonicalDepositWallet,
      signer: input.signer,
    }),
  );
  const effectiveDistinctFunder = canPreserveDistinctCandidate
    ? (desiredDistinctCandidate?.funder ?? null)
    : null;
  const effectiveFunder = effectiveDistinctFunder ?? input.signer;
  const snapshot = await fetchPolymarketOnchainSnapshot({
    rpcUrl: env.polygonRpcUrl,
    timeoutMs: env.polygonRpcTimeoutMs,
    signer: input.signer,
    funder: effectiveFunder,
    includeFeeCollectorNonce: false,
    includeProtocolV2: input.protocolVersion === "v2",
    negRiskAdapterAddress: env.polymarketNegRiskAdapterAddress,
    ctfCollateralAdapterAddress: env.polymarketCtfCollateralAdapterAddress,
    negRiskCollateralAdapterAddress:
      env.polymarketNegRiskCollateralAdapterAddress,
    feeCollectorAddress: null,
  });

  const currentApprovals = {
    exchangeApproved: snapshot.okExchange,
    negRiskExchangeApproved: snapshot.okNegRisk,
    negRiskAdapterApproved: env.polymarketNegRiskAdapterAddress
      ? (snapshot.okNegRiskAdapter ?? false)
      : true,
    ctfCollateralAdapterApproved: env.polymarketCtfCollateralAdapterAddress
      ? (snapshot.okCtfCollateralAdapter ?? false)
      : true,
    negRiskCollateralAdapterApproved:
      env.polymarketNegRiskCollateralAdapterAddress
        ? (snapshot.okNegRiskCollateralAdapter ?? false)
        : true,
    feeCollectorApproved: true,
    exchangeAllowanceOk: approvalSatisfiesEmbeddedAutomation(
      snapshot.allowanceExchange,
    ),
    negRiskExchangeAllowanceOk: approvalSatisfiesEmbeddedAutomation(
      snapshot.allowanceNegRisk,
    ),
    negRiskAdapterAllowanceOk: env.polymarketNegRiskAdapterAddress
      ? approvalSatisfiesEmbeddedAutomation(
          snapshot.allowanceNegRiskAdapter ?? null,
        )
      : true,
    feeCollectorAllowanceOk: true,
    ...(input.protocolVersion === "v2"
      ? {
          v3ExchangeApproved: snapshot.protocolV2?.okExchange === true,
          v3ExchangeAllowanceOk: approvalSatisfiesEmbeddedAutomation(
            snapshot.protocolV2?.allowanceExchange ?? null,
          ),
        }
      : {}),
  };
  const approvalRequests = prepareEmbeddedPolymarketSignerApprovalRequests({
    context,
    funder: effectiveFunder,
    protocolVersion: input.protocolVersion,
    action: input.action,
    currentApprovals,
  });
  const approvalTransactions =
    prepareEmbeddedPolymarketSignerApprovalTransactions({
      signer: context.signer,
      funder: effectiveFunder,
      protocolVersion: input.protocolVersion,
      action: input.action,
      currentApprovals,
    });
  const setupApprovalsReady = embeddedPolymarketAutomationApprovalsReady({
    protocolVersion: input.protocolVersion,
    action: input.action,
    currentApprovals,
  });

  if (approvalRequests.length !== approvalTransactions.length) {
    throw new Error("Polymarket approval plan is inconsistent.");
  }

  return {
    context,
    credsInfo,
    effectiveFunder,
    effectiveDistinctFunder,
    approvalRequests,
    approvalTransactions,
    setupApprovalsReady,
    // Readiness inspection must never mutate or clear the stored funder. A
    // transient Polygon RPC failure is not evidence that a deposit wallet
    // disappeared.
    clearedStoredFunder: false,
  };
}

export function buildEmbeddedPolymarketEnsureReadyResponse(args: {
  approvalExecution?: {
    funder: string;
    funderKind: "signer" | "safe" | "magic" | "deposit_wallet";
    signer: string;
    transactionHashes: string[];
  } | null;
  approvalsApplied?: boolean;
  clearedStoredFunder: boolean;
  connected?: boolean;
  effectiveDistinctFunder: string | null;
  effectiveFunder: string;
  signer: string;
}) {
  return {
    ok: true,
    signer: args.signer,
    funder: args.effectiveFunder,
    funderSource: args.effectiveDistinctFunder ? "stored" : "signer",
    connected: args.connected ?? false,
    clearedStoredFunder: args.clearedStoredFunder,
    approvalsApplied: args.approvalsApplied ?? false,
    approvalExecution: args.approvalExecution ?? null,
  };
}

export function shouldPersistEmbeddedPolymarketFunderBinding(input: {
  hasCredentials: boolean;
  storedFunder: string | null | undefined;
  effectiveDistinctFunder: string | null | undefined;
}): boolean {
  const effectiveFunder = normalizeEvmAddress(input.effectiveDistinctFunder);
  return Boolean(
    input.hasCredentials &&
    effectiveFunder &&
    normalizeEvmAddress(input.storedFunder) !== effectiveFunder,
  );
}

function embeddedPolymarketPreparationFailure(
  error: unknown,
): Extract<PolymarketRouteOperationResult, { ok: false }> {
  const message =
    error instanceof Error
      ? error.message
      : "Embedded setup preparation failed";
  const rateLimited = isRpcRateLimit(error);
  return {
    ok: false,
    statusCode: rateLimited ? 503 : 500,
    payload: {
      error: message,
      code: rateLimited
        ? "polymarket_rpc_rate_limited"
        : "polymarket_embedded_preparation_failed",
      retryable: rateLimited,
    },
  };
}

export async function prepareEmbeddedPolymarketEnsureReadyRoute(input: {
  body: PolymarketEmbeddedEnsureReadyBody;
  log?: PolymarketRouteLogger | null;
  signer: string;
  user: User;
}): Promise<PolymarketRouteOperationResult> {
  try {
    const lockKey =
      normalizeEvmAddress(input.signer) ?? input.signer.toLowerCase();
    const existingExecution = getEmbeddedExecutionSingleFlightPromise<
      Record<string, unknown>
    >(
      buildEmbeddedExecutionSingleFlightKey(
        "polymarket-private",
        "embedded-ensure-ready",
        lockKey,
      ),
    );
    if (existingExecution) {
      await existingExecution;
      const settledState = await resolveEmbeddedPolymarketEnsureReadyState({
        user: input.user,
        signer: input.signer,
        requestedFunder: input.body.funderAddress ?? null,
      });
      return {
        ok: true,
        payload: {
          ok: true,
          signer: input.signer,
          funder: settledState.effectiveFunder,
          funderSource: settledState.effectiveDistinctFunder
            ? "stored"
            : "signer",
          clearedStoredFunder: settledState.clearedStoredFunder,
          requests: [],
        },
      };
    }

    const state = await resolveEmbeddedPolymarketEnsureReadyState({
      user: input.user,
      signer: input.signer,
      requestedFunder: input.body.funderAddress ?? null,
    });

    const requests = [...state.approvalRequests];
    if (!state.credsInfo) {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const nonce = crypto.randomInt(1_000_000_000);
      requests.unshift(
        buildEmbeddedPolymarketConnectRequest({
          context: state.context,
          timestamp,
          nonce,
        }),
      );
      return {
        ok: true,
        payload: {
          ok: true,
          signer: input.signer,
          funder: state.effectiveFunder,
          funderSource: state.effectiveDistinctFunder ? "stored" : "signer",
          clearedStoredFunder: state.clearedStoredFunder,
          connectTimestamp: timestamp,
          connectNonce: nonce,
          requests,
        },
      };
    }

    return {
      ok: true,
      payload: {
        ok: true,
        signer: input.signer,
        funder: state.effectiveFunder,
        funderSource: state.effectiveDistinctFunder ? "stored" : "signer",
        clearedStoredFunder: state.clearedStoredFunder,
        requests,
      },
    };
  } catch (error) {
    input.log?.error?.(
      { err: error, userId: input.user.id, signer: input.signer },
      "Failed to prepare embedded Polymarket readiness",
    );
    return embeddedPolymarketPreparationFailure(error);
  }
}

export async function executeEmbeddedPolymarketEnsureReadyRoute(input: {
  body: PolymarketEmbeddedEnsureReadyExecuteBody;
  log?: PolymarketRouteLogger | null;
  redis?: EmbeddedExecutionSingleFlightRedis | null;
  signer: string;
  user: User;
}): Promise<PolymarketRouteOperationResult> {
  try {
    const lockKey =
      normalizeEvmAddress(input.signer) ?? input.signer.toLowerCase();
    const singleFlightKey = buildEmbeddedExecutionSingleFlightKey(
      "polymarket-private",
      "embedded-ensure-ready",
      lockKey,
    );
    const existingExecution =
      getEmbeddedExecutionSingleFlightPromise<Record<string, unknown>>(
        singleFlightKey,
      );
    if (existingExecution) {
      return {
        ok: true,
        payload: await existingExecution,
      };
    }

    const result = await runEmbeddedExecutionSingleFlight({
      key: singleFlightKey,
      redis: input.redis,
      run: async () => {
        const state = await resolveEmbeddedPolymarketEnsureReadyState({
          user: input.user,
          signer: input.signer,
          requestedFunder: input.body.funderAddress ?? null,
        });

        let connected = false;
        if (!state.credsInfo) {
          const connectRequest = input.body.signedRequests.find(
            (entry) => entry.id === "polymarket-connect",
          );
          if (!connectRequest?.signature?.trim()) {
            throw new Error(
              "Missing Privy authorization signature for Polymarket connect",
            );
          }
          const connectTimestamp = input.body.connectTimestamp?.trim() ?? "";
          const connectNonce = input.body.connectNonce;
          if (!connectTimestamp || connectNonce == null) {
            throw new Error(
              "Embedded Polymarket connect requires the prepared timestamp and nonce.",
            );
          }
          const preparedConnectRequest = buildEmbeddedPolymarketConnectRequest({
            context: state.context,
            timestamp: connectTimestamp,
            nonce: connectNonce,
          });
          const connectSignature =
            await executeEmbeddedPolymarketConnectRequest({
              request: preparedConnectRequest,
              authorizationSignature: connectRequest.signature,
            });
          const { apiKey, apiSecret, passphrase } =
            await requestPolymarketCredentials({
              walletAddress: input.signer,
              signature: connectSignature,
              timestamp: connectTimestamp,
              nonce: connectNonce,
            });
          const additionalData: Record<string, unknown> = {
            passphrase,
            ...(state.effectiveDistinctFunder
              ? { funderAddress: state.effectiveDistinctFunder }
              : {}),
          };
          await AuthService.createOrUpdateVenueCredentials(
            input.user.id,
            input.signer,
            "polymarket",
            apiKey,
            apiSecret,
            additionalData,
          );
          connected = true;
        }

        const approvalRequests = state.approvalRequests;
        const approvalSignatures = input.body.signedRequests.filter((entry) =>
          entry.id.startsWith("approval-"),
        );
        const txHashes = await executeEmbeddedSignerApprovalRequests({
          requests: approvalRequests,
          signatures: approvalSignatures,
        });

        const funderToPersist = state.effectiveDistinctFunder;
        if (
          funderToPersist &&
          shouldPersistEmbeddedPolymarketFunderBinding({
            hasCredentials: Boolean(state.credsInfo),
            storedFunder: state.credsInfo?.funderAddress,
            effectiveDistinctFunder: funderToPersist,
          })
        ) {
          await AuthService.updateVenueFunderAddress(
            input.user.id,
            input.signer,
            "polymarket",
            funderToPersist,
          );
        }

        return buildEmbeddedPolymarketEnsureReadyResponse({
          signer: input.signer,
          effectiveFunder: state.effectiveFunder,
          effectiveDistinctFunder: state.effectiveDistinctFunder,
          clearedStoredFunder: state.clearedStoredFunder,
          connected,
          approvalsApplied: txHashes.length > 0,
          approvalExecution:
            txHashes.length > 0
              ? {
                  signer: input.signer,
                  funder: state.effectiveFunder,
                  funderKind: "signer",
                  transactionHashes: txHashes,
                }
              : null,
        });
      },
    });

    return {
      ok: true,
      payload: result,
    };
  } catch (error) {
    const responseStatus =
      typeof (error as { responseStatus?: unknown })?.responseStatus ===
      "number"
        ? (error as { responseStatus: number }).responseStatus
        : 500;
    const responsePayload =
      (error as { responsePayload?: unknown })?.responsePayload ?? undefined;
    input.log?.error?.(
      { error, userId: input.user.id, signer: input.signer },
      "Failed to execute embedded Polymarket readiness",
    );
    return {
      ok: false,
      statusCode: responseStatus,
      payload: {
        error: error instanceof Error ? error.message : "Embedded setup failed",
        ...(responsePayload !== undefined && isRecord(responsePayload)
          ? (responsePayload as Record<string, unknown>)
          : {}),
      },
    };
  }
}

function summarizePolymarketCancelPayload(inputs: {
  payload: unknown;
  orderId: string;
}): {
  canceled: string[];
  isCanceled: boolean;
  notCanceledReason: string | null;
} {
  const canceledRaw = isRecord(inputs.payload) ? inputs.payload.canceled : null;
  const canceled = Array.isArray(canceledRaw)
    ? canceledRaw.filter((value): value is string => typeof value === "string")
    : [];

  if (canceled.includes(inputs.orderId)) {
    return { canceled, isCanceled: true, notCanceledReason: null };
  }

  const notCanceled = isRecord(inputs.payload)
    ? inputs.payload.not_canceled
    : null;
  const notCanceledReason =
    isRecord(notCanceled) && typeof notCanceled[inputs.orderId] === "string"
      ? (notCanceled[inputs.orderId] as string)
      : canceled.length === 0
        ? `Order[${inputs.orderId}] was not canceled by Polymarket`
        : null;

  return { canceled, isCanceled: false, notCanceledReason };
}

function isPolymarketAlreadyClosedReason(
  reason: string | null | undefined,
): boolean {
  if (!reason) return false;
  const normalized = reason.trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized.includes("already canceled") ||
    normalized.includes("already cancelled") ||
    normalized.includes("already matched") ||
    normalized.includes("matched orders can't be canceled") ||
    normalized.includes("matched orders can't be cancelled") ||
    normalized.includes("matched orders cannot be canceled") ||
    normalized.includes("matched orders cannot be cancelled") ||
    normalized.includes("can't be found") ||
    normalized.includes("cannot be found") ||
    normalized.includes("not found")
  );
}

function resolvePolymarketClosedReasonHint(
  reason: string | null | undefined,
): PolymarketClosedReasonHint {
  if (!reason) return null;
  const normalized = reason.trim().toLowerCase();
  if (!normalized) return null;
  const mentionsMatched =
    normalized.includes("matched orders can't be canceled") ||
    normalized.includes("matched orders can't be cancelled") ||
    normalized.includes("matched orders cannot be canceled") ||
    normalized.includes("matched orders cannot be cancelled") ||
    normalized.includes("already matched") ||
    normalized.includes(" or matched");
  const mentionsCancelled =
    normalized.includes("already canceled") ||
    normalized.includes("already cancelled");
  const mentionsNotFound =
    normalized.includes("can't be found") ||
    normalized.includes("cannot be found") ||
    normalized.includes("not found");
  if ((mentionsMatched && mentionsCancelled) || mentionsNotFound) {
    return null;
  }
  if (
    normalized.includes("matched orders can't be canceled") ||
    normalized.includes("matched orders can't be cancelled") ||
    normalized.includes("matched orders cannot be canceled") ||
    normalized.includes("matched orders cannot be cancelled") ||
    normalized.includes("already matched")
  ) {
    return "matched";
  }
  if (mentionsCancelled) {
    return "cancelled";
  }
  return null;
}

function buildPolymarketAccountCacheKey(inputs: {
  credentialsKey: string;
  funder: string;
  funderUpdatedAt: string | null;
  signer: string;
  userId: string;
}): string {
  return [
    inputs.userId,
    normalizeAddress(inputs.signer),
    normalizeAddress(inputs.funder),
    inputs.credentialsKey,
    inputs.funderUpdatedAt ?? "none",
  ].join("|");
}

function readPolymarketAccountCache(
  key: string,
): PolymarketAccountPayload | null {
  if (env.polymarketAccountCacheTtlMs <= 0) return null;
  const entry = polymarketAccountCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    polymarketAccountCache.delete(key);
    return null;
  }
  return entry.value;
}

function writePolymarketAccountCache(
  key: string,
  value: PolymarketAccountPayload,
) {
  if (env.polymarketAccountCacheTtlMs <= 0) return;
  polymarketAccountCache.set(key, {
    value,
    expiresAt: Date.now() + env.polymarketAccountCacheTtlMs,
  });
}

function extractPolymarketUpstreamMessage(payload: unknown): string | null {
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    return trimmed.length ? trimmed : null;
  }
  if (!isRecord(payload)) return null;

  const direct = [
    payload.error,
    payload.message,
    payload.msg,
    payload.detail,
    payload.reason,
  ];
  for (const value of direct) {
    if (typeof value === "string" && value.trim().length) {
      return value.trim();
    }
  }

  const nestedError = payload.error;
  if (isRecord(nestedError)) {
    const nested = [
      nestedError.message,
      nestedError.error,
      nestedError.msg,
      nestedError.detail,
      nestedError.reason,
    ];
    for (const value of nested) {
      if (typeof value === "string" && value.trim().length) {
        return value.trim();
      }
    }
  }

  const errors = payload.errors;
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      if (typeof entry === "string" && entry.trim().length) {
        return entry.trim();
      }
      if (isRecord(entry)) {
        const nested = [
          entry.message,
          entry.error,
          entry.msg,
          entry.detail,
          entry.reason,
        ];
        for (const value of nested) {
          if (typeof value === "string" && value.trim().length) {
            return value.trim();
          }
        }
      }
    }
  }

  return null;
}

export function isPolymarketInvalidApiKeyResponse(inputs: {
  status: number;
  payload: unknown;
}): boolean {
  if (inputs.status !== 401) return false;
  const message = extractPolymarketUpstreamMessage(inputs.payload);
  if (!message) return false;
  const normalized = message.toLowerCase();
  return (
    normalized.includes("unauthorized/invalid api key") ||
    normalized.includes("invalid api key")
  );
}

export async function invalidatePolymarketCredentialsForInvalidApiKey(inputs: {
  endpoint: string;
  log?: PolymarketRouteLogger | null;
  signer: string;
  upstream: { status: number; payload: unknown };
  userId: string;
}): Promise<boolean> {
  if (!isPolymarketInvalidApiKeyResponse(inputs.upstream)) return false;

  const upstreamMessage = extractPolymarketUpstreamMessage(
    inputs.upstream.payload,
  );
  let deactivated = 0;
  try {
    deactivated = await AuthService.deactivateVenueCredentials(
      inputs.userId,
      "polymarket",
      inputs.signer,
    );
  } catch (error) {
    inputs.log?.error?.(
      {
        error,
        userId: inputs.userId,
        signer: inputs.signer,
        endpoint: inputs.endpoint,
        upstreamStatus: inputs.upstream.status,
        upstreamMessage,
      },
      "Failed to deactivate stale Polymarket credentials",
    );
  }

  inputs.log?.warn?.(
    {
      userId: inputs.userId,
      signer: inputs.signer,
      endpoint: inputs.endpoint,
      upstreamStatus: inputs.upstream.status,
      upstreamMessage,
      deactivated,
    },
    "Polymarket credentials invalidated after CLOB auth failure",
  );

  return true;
}

function isPolymarketDepositWalletRequiredMessage(
  message: string | null,
): boolean {
  const normalized = message?.toLowerCase() ?? "";
  return (
    normalized.includes("maker address not allowed") &&
    normalized.includes("deposit wallet")
  );
}

function polymarketCredentialsInvalidPayload(upstream: {
  status: number;
  payload: unknown;
}): Record<string, unknown> {
  return {
    error: "Reconnect Polymarket to refresh trading credentials.",
    code: POLYMARKET_CREDENTIALS_INVALID_CODE,
    reconnectRequired: true,
    status: upstream.status,
    payload: upstream.payload,
  };
}

function extractPolymarketOrderStatus(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const direct = payload.status;
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim();
  }
  if (isRecord(payload.order)) {
    const nested = payload.order.status;
    if (typeof nested === "string" && nested.trim()) {
      return nested.trim();
    }
  }
  const result = payload.result;
  if (typeof result === "string" && result.trim()) {
    return result.trim();
  }
  return null;
}

function isPolymarketOrderLookupNotFoundResponse(
  status: number | null | undefined,
  payload: unknown,
  orderId: string,
): boolean {
  if (status === 404) return true;
  if (status !== 400 && status !== 410) return false;
  const message = extractPolymarketUpstreamMessage(payload)?.toLowerCase();
  if (!message) return false;
  const hasNotFoundText =
    message.includes("not found") ||
    message.includes("can't be found") ||
    message.includes("cannot be found");
  if (!hasNotFoundText) return false;
  const normalizedOrderId = orderId.trim().toLowerCase();
  if (normalizedOrderId.length > 0 && message.includes(normalizedOrderId)) {
    return true;
  }
  return Boolean(
    message.match(
      /\b(order|hash)\b.{0,80}(not found|can't be found|cannot be found)/,
    ) ??
    message.match(
      /(not found|can't be found|cannot be found).{0,80}\b(order|hash)\b/,
    ),
  );
}

export async function reconcilePolymarketTerminalOrder(inputs: {
  userId: string;
  venueOrderId: string;
  statusHint?: PolymarketClosedReasonHint;
  externalFilledSize?: number | null;
  externalFillPrice?: number | null;
  externalHasExecution?: boolean;
  skipOnchainExecutionCheck?: boolean;
  allowAmbiguousNoFillReconcile?: boolean;
  allowExternalExecutionEvidence?: boolean;
  terminalNoFillStatus?: PolymarketNoFillTerminalStatus | null;
}): Promise<{
  status: PolymarketTerminalReconcileStatus;
  tokenId: string | null;
  side: string | null;
  size: number | null;
  price: number | null;
  walletAddress: string | null;
} | null> {
  const { rows } = await pool.query<{
    id: string;
    status: string | null;
    token_id: string | null;
    side: string | null;
    wallet_address: string | null;
    price: number | string | null;
    size: number | string | null;
    order_hash: string | null;
    order_payload: unknown | null;
    order_payload_version: string | null;
    order_type: string | null;
    filled_size: number | string | null;
    average_fill_price: number | string | null;
    has_positive_fill_rows: boolean;
  }>(
    `
      select
        id,
        status,
        token_id,
        side,
        wallet_address,
        price,
        size,
        order_hash,
        order_payload,
        order_payload_version,
        order_type,
        filled_size,
        average_fill_price,
        exists (
          select 1
          from order_fills f
          where f.order_id = orders.id
            and coalesce(f.fill_size, 0) > 0
        ) as has_positive_fill_rows
      from orders
      where user_id = $1
        and venue = 'polymarket'
        and venue_order_id = $2
      order by
        (order_hash is not null)::int desc,
        posted_at desc nulls last,
        id desc
      limit 1
    `,
    [inputs.userId, inputs.venueOrderId],
  );

  const row = rows[0];
  if (!row) return null;

  const orderHash = row.order_hash?.trim() ?? null;
  const makerAmount = readMakerAmountFromOrderPayload(row.order_payload);
  const filledSize = parsePositiveNumber(row.filled_size);
  const orderSize = parsePositiveNumber(row.size);
  const averageFillPrice = parsePositiveNumber(row.average_fill_price);
  const orderPrice = parsePositiveNumber(row.price);
  const orderType = row.order_type?.trim().toUpperCase() ?? "";
  const externalFilledSize = parsePositiveNumber(inputs.externalFilledSize);
  const externalFillPrice = parsePositiveNumber(inputs.externalFillPrice);
  const hasExternalExecution =
    inputs.externalHasExecution === true || externalFilledSize != null;
  const hasStoredFill = filledSize != null || row.has_positive_fill_rows;
  const storedFillKind =
    hasStoredFill &&
    (orderType === "FOK" ||
      (filledSize != null && orderSize != null && filledSize >= orderSize))
      ? "full"
      : hasStoredFill
        ? "partial"
        : null;
  let executionSummary: { hasExecution: boolean } | null = null;

  if (
    !inputs.skipOnchainExecutionCheck &&
    !hasStoredFill &&
    orderHash &&
    makerAmount != null &&
    makerAmount > 0n
  ) {
    const exchangeAddress = await resolvePolymarketOrderExchangeAddress({
      tokenId: row.token_id?.trim() || null,
      orderPayload: row.order_payload,
    });
    executionSummary = await fetchPolymarketExecutionSummary({
      exchangeAddress,
      orderHash,
      makerAmount,
      orderPayloadVersion:
        row.order_payload_version ??
        resolvePolymarketOrderPayloadVersion(row.order_payload),
    });
  }

  const hasExecutionEvidence =
    hasStoredFill ||
    executionSummary?.hasExecution === true ||
    (inputs.allowExternalExecutionEvidence !== false && hasExternalExecution);
  const hasDefinitiveNoFillEvidence = inputs.statusHint === "cancelled";
  if (
    !hasExecutionEvidence &&
    !hasDefinitiveNoFillEvidence &&
    inputs.allowAmbiguousNoFillReconcile !== true
  ) {
    return null;
  }

  const nextStatus = resolvePolymarketTerminalReconcileStatus({
    statusHint: inputs.statusHint,
    hasStoredFill:
      storedFillKind === "full" || (!hasStoredFill && hasExecutionEvidence),
    storedFillKind,
    executionSummary,
    noFillStatus: inputs.terminalNoFillStatus ?? null,
  });
  if (!nextStatus) return null;
  const allowPartialTerminalClose =
    storedFillKind === "partial" &&
    (nextStatus === "cancelled" || nextStatus === "expired");
  if (
    nextStatus !== "matched" &&
    !allowPartialTerminalClose &&
    !canApplyPolymarketNoFillTerminalStatus({
      currentStatus: row.status,
      hasPositiveFillRows: row.has_positive_fill_rows,
    })
  ) {
    return null;
  }

  const updateResult = await pool.query(
    `
      update orders o
      set status = $2,
          cancelled_at = case when $2 = 'cancelled' then coalesce(cancelled_at, now()) else cancelled_at end,
          filled_at = case when $2 = 'matched' then coalesce(filled_at, now()) else filled_at end,
          filled_size = case
            when $2 = 'matched' and $4::numeric is not null and coalesce(filled_size, 0) = 0
              then $4::numeric
            else filled_size
          end,
          average_fill_price = case
            when $2 = 'matched' and $5::numeric is not null and average_fill_price is null
              then $5::numeric
            else average_fill_price
          end,
          last_update = now()
      where o.user_id = $1
        and o.id = $6
        and o.venue = 'polymarket'
        and o.venue_order_id = $3
        and (
          $2 = 'matched'
          or (
            $7::boolean = true
            and lower(coalesce(o.status, '')) = 'partially_filled'
            and exists (
              select 1
              from order_fills f
              where f.order_id = o.id
                and coalesce(f.fill_size, 0) > 0
            )
          )
          or (
            lower(coalesce(o.status, '')) in ('pending', 'submitted', 'live', 'open', 'delayed', 'unconfirmed')
            and not exists (
              select 1
              from order_fills f
              where f.order_id = o.id
                and coalesce(f.fill_size, 0) > 0
            )
          )
        )
    `,
    [
      inputs.userId,
      nextStatus,
      inputs.venueOrderId,
      externalFilledSize,
      externalFillPrice,
      row.id,
      allowPartialTerminalClose,
    ],
  );

  if ((updateResult.rowCount ?? 0) === 0) return null;

  return {
    status: nextStatus,
    tokenId: row.token_id ?? null,
    side: row.side ?? null,
    size:
      nextStatus === "matched"
        ? (externalFilledSize ?? filledSize ?? orderSize)
        : orderSize,
    price:
      nextStatus === "matched"
        ? (externalFillPrice ?? averageFillPrice ?? orderPrice)
        : orderPrice,
    walletAddress: row.wallet_address ?? null,
  };
}

export async function markPolymarketDelayedOrderUnconfirmed(inputs: {
  userId: string;
  venueOrderId: string;
}): Promise<boolean> {
  const result = await pool.query(
    `
      update orders
      set status = $3,
          last_update = now()
      where user_id = $1
        and venue = 'polymarket'
        and venue_order_id = $2
        and lower(coalesce(status, '')) = 'delayed'
    `,
    [inputs.userId, inputs.venueOrderId, POLYMARKET_UNCONFIRMED_STATUS],
  );
  return (result.rowCount ?? 0) > 0;
}

async function hasPolymarketOrderExecutionEvidence(
  orderId: string,
): Promise<boolean> {
  const { rows } = await pool.query<{ has_execution: boolean }>(
    `
      select
        (
          lower(coalesce(o.status, '')) in ('matched', 'filled', 'partially_filled')
          or coalesce(o.filled_size, 0) > 0
          or exists (
            select 1
            from order_fills f
            where f.order_id = o.id
              and coalesce(f.fill_size, 0) > 0
          )
        ) as has_execution
      from orders o
      where o.id = $1
      limit 1
    `,
    [orderId],
  );
  return rows[0]?.has_execution === true;
}

export async function hasPolymarketVenueOrderExecutionEvidence(inputs: {
  userId: string;
  venueOrderId: string;
}): Promise<boolean> {
  const { rows } = await pool.query<{ has_execution: boolean }>(
    `
      select
        (
          lower(coalesce(o.status, '')) in ('matched', 'filled', 'partially_filled')
          or coalesce(o.filled_size, 0) > 0
          or exists (
            select 1
            from order_fills f
            where f.order_id = o.id
              and coalesce(f.fill_size, 0) > 0
          )
        ) as has_execution
      from orders o
      where o.user_id = $1
        and o.venue = 'polymarket'
        and o.venue_order_id = $2
      limit 1
    `,
    [inputs.userId, inputs.venueOrderId],
  );
  return rows[0]?.has_execution === true;
}

export async function isPolymarketOrderNoFillGraceElapsed(inputs: {
  userId: string;
  venueOrderId: string;
}): Promise<boolean> {
  const { rows } = await pool.query<{ posted_at: Date | null }>(
    `
      select posted_at
      from orders
      where user_id = $1
        and venue = 'polymarket'
        and venue_order_id = $2
      order by posted_at desc nulls last
      limit 1
    `,
    [inputs.userId, inputs.venueOrderId],
  );
  return isPolymarketNoFillGraceElapsed(rows[0]?.posted_at ?? null);
}

export async function fetchPolymarketClobOrderExecutionEvidence(inputs: {
  creds: PolymarketL2Credentials;
  log: { warn: (payload: unknown, message?: string) => void };
  orderId: string;
  signer: string;
}): Promise<{
  checked: boolean;
  externalFillPrice: number | null;
  externalFilledSize: number | null;
  hasExecution: boolean;
  orderType: string | null;
  orderStatus: string | null;
  payload: unknown;
  statusHint: PolymarketClosedReasonHint;
}> {
  try {
    const upstream = await fetchPolymarketOrderByHash({
      baseUrl: env.polymarketClobBase,
      timeoutMs: 10_000,
      address: inputs.signer,
      creds: inputs.creds,
      orderHash: inputs.orderId,
    });

    if (!upstream.ok) {
      if (
        isPolymarketOrderLookupNotFoundResponse(
          upstream.status,
          upstream.payload,
          inputs.orderId,
        )
      ) {
        return {
          checked: true,
          externalFillPrice: null,
          externalFilledSize: null,
          hasExecution: false,
          orderType: null,
          orderStatus: "not_found",
          payload: upstream.payload,
          statusHint: null,
        };
      }

      inputs.log.warn(
        {
          orderId: inputs.orderId,
          signer: inputs.signer,
          status: upstream.status,
          payload: upstream.payload,
        },
        "Polymarket cancel reconcile order status lookup failed",
      );
      return {
        checked: false,
        externalFillPrice: null,
        externalFilledSize: null,
        hasExecution: false,
        orderType: null,
        orderStatus: null,
        payload: upstream.payload,
        statusHint: null,
      };
    }

    if (!upstream.order) {
      inputs.log.warn(
        {
          orderId: inputs.orderId,
          signer: inputs.signer,
          payload: upstream.payload,
        },
        "Polymarket order status lookup returned no order",
      );
      return {
        checked: true,
        externalFillPrice: null,
        externalFilledSize: null,
        hasExecution: false,
        orderType: null,
        orderStatus: "not_found",
        payload: upstream.payload,
        statusHint: null,
      };
    }

    const summary = summarizePolymarketClobOrderExecution({
      associateTrades: upstream.order?.associateTrades ?? null,
      sizeMatched: upstream.order?.sizeMatched ?? null,
      status: upstream.order?.status ?? null,
    });

    return {
      checked: true,
      externalFillPrice: summary.hasExecution
        ? parsePositiveNumber(upstream.order?.price)
        : null,
      externalFilledSize: summary.hasExecution
        ? parsePositiveNumber(upstream.order?.sizeMatched)
        : null,
      hasExecution: summary.hasExecution,
      orderType: upstream.order?.type ?? null,
      orderStatus: upstream.order?.status ?? null,
      payload: upstream.payload,
      statusHint: summary.statusHint,
    };
  } catch (error) {
    inputs.log.warn(
      { error, orderId: inputs.orderId, signer: inputs.signer },
      "Polymarket cancel reconcile order status lookup errored",
    );
    return {
      checked: false,
      externalFillPrice: null,
      externalFilledSize: null,
      hasExecution: false,
      orderType: null,
      orderStatus: null,
      payload: null,
      statusHint: null,
    };
  }
}

export async function inspectPolymarketSubmittedOrder(inputs: {
  log?: { warn: (payload: unknown, message?: string) => void };
  orderHash: string;
  signer: string;
  userId: string;
}): Promise<{
  state: "found" | "not_found" | "unavailable";
  submitResult: SubmitResult | null;
  raw: unknown;
}> {
  const creds = await AuthService.getVenueCredentials(
    inputs.userId,
    "polymarket",
    inputs.signer,
  );
  if (!creds?.apiKey || !creds.apiSecret || !creds.apiPassphrase) {
    return {
      state: "unavailable",
      submitResult: null,
      raw: { reason: "credentials_unavailable" },
    };
  }
  const evidence = await fetchPolymarketClobOrderExecutionEvidence({
    creds: {
      apiKey: creds.apiKey,
      apiSecret: creds.apiSecret,
      apiPassphrase: creds.apiPassphrase,
    },
    log: inputs.log ?? { warn: () => undefined },
    orderId: inputs.orderHash,
    signer: inputs.signer,
  });
  if (!evidence.checked) {
    return { state: "unavailable", submitResult: null, raw: evidence };
  }
  if (evidence.orderStatus === "not_found") {
    return { state: "not_found", submitResult: null, raw: evidence };
  }
  const venueOrderId = extractOrderId(evidence.payload);
  if (!venueOrderId) {
    return { state: "unavailable", submitResult: null, raw: evidence };
  }
  const normalizedStatus = evidence.orderStatus?.trim().toLowerCase() ?? "";
  const status: SubmitResult["status"] = evidence.hasExecution
    ? "filled"
    : ["cancelled", "canceled", "expired", "unmatched", "no_fill"].includes(
          normalizedStatus,
        )
      ? "no_fill"
      : ["failed", "rejected"].includes(normalizedStatus)
        ? "failed"
        : ["live", "open"].includes(normalizedStatus)
          ? "open"
          : "submitted";
  return {
    state: "found",
    submitResult: {
      venue: "polymarket",
      status,
      venueOrderId,
      orderHash: inputs.orderHash,
      txSignature: null,
      price: evidence.externalFillPrice,
      size: evidence.externalFilledSize,
      raw: { evidence, status: evidence.orderStatus },
    },
    raw: evidence,
  };
}

function isPolymarketClobOpenStatus(status: string | null | undefined) {
  const normalized = status?.trim().toLowerCase() ?? "";
  return (
    normalized === "open" ||
    normalized === "live" ||
    normalized === "pending" ||
    normalized === "partially_filled"
  );
}

function isPolymarketClobCancelledStatus(status: string | null | undefined) {
  const normalized = status?.trim().toLowerCase() ?? "";
  return (
    normalized === "cancelled" ||
    normalized === "canceled" ||
    normalized === "cancelled_by_user" ||
    normalized === "canceled_by_user"
  );
}

export function isPolymarketClobNoFillTerminalStatus(
  status: string | null | undefined,
) {
  return resolvePolymarketClobNoFillTerminalStatus(status) != null;
}

export function resolvePolymarketClobNoFillTerminalStatus(
  status: string | null | undefined,
): PolymarketNoFillTerminalStatus | null {
  const normalized = status?.trim().toLowerCase() ?? "";
  if (normalized === "expired") return "expired";
  if (
    normalized === "not_found" ||
    normalized === "invalid" ||
    normalized === "unmatched"
  ) {
    return "unmatched";
  }
  return null;
}

function isPolymarketPendingLocalOrderStatus(
  status: string | null | undefined,
) {
  const normalized = status?.trim().toLowerCase() ?? "";
  return normalized === "delayed" || normalized === "unconfirmed";
}

async function markPolymarketOrderLiveFromClob(inputs: {
  userId: string;
  venueOrderId: string;
}): Promise<boolean> {
  const result = await pool.query(
    `
      update orders
      set status = 'live',
          last_update = now()
      where user_id = $1
        and venue = 'polymarket'
        and venue_order_id = $2
        and lower(coalesce(status, '')) in ('delayed', 'unconfirmed')
        and cancelled_at is null
        and lower(coalesce(status, '')) in ('pending', 'submitted', 'live', 'open', 'delayed', 'unconfirmed')
    `,
    [inputs.userId, inputs.venueOrderId],
  );
  return (result.rowCount ?? 0) > 0;
}

function normalizePolymarketOrdersSyncOrderIds(
  values: string[] | undefined,
): string[] {
  if (!values?.length) return [];
  const ids = new Map<string, string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    ids.set(trimmed.toLowerCase(), trimmed);
  }
  return Array.from(ids.values());
}

async function fetchStoredPolymarketOrderSigners(inputs: {
  userId: string;
  orderIds: string[];
}): Promise<string[]> {
  if (inputs.orderIds.length === 0) return [];
  const { rows } = await pool.query<{ signer_address: string | null }>(
    `
      select distinct signer_address
      from orders
      where user_id = $1
        and venue = 'polymarket'
        and venue_order_id = any($2::text[])
        and signer_address is not null
      order by signer_address
    `,
    [inputs.userId, inputs.orderIds],
  );
  return rows
    .map((row) => row.signer_address?.trim() ?? "")
    .filter((address) => EVM_ADDRESS_RE.test(address));
}

async function fetchStoredPolymarketOrderWallets(inputs: {
  userId: string;
  orderIds: string[];
}): Promise<string[]> {
  if (inputs.orderIds.length === 0) return [];
  const { rows } = await pool.query<{ wallet_address: string | null }>(
    `
      select distinct wallet_address
      from orders
      where user_id = $1
        and venue = 'polymarket'
        and venue_order_id = any($2::text[])
        and wallet_address is not null
      order by wallet_address
    `,
    [inputs.userId, inputs.orderIds],
  );
  return rows
    .map((row) => row.wallet_address?.trim() ?? "")
    .filter((address) => EVM_ADDRESS_RE.test(address));
}

async function fetchPolymarketCredentialSignersForTargetWallet(inputs: {
  userId: string;
  targetWalletAddress: string | null;
}): Promise<string[]> {
  const target = inputs.targetWalletAddress?.trim() ?? "";
  if (!EVM_ADDRESS_RE.test(target)) return [];
  const { rows } = await pool.query<{ wallet_address: string }>(
    `
      select wallet_address
      from user_venue_credentials
      where user_id = $1
        and venue = 'polymarket'
        and is_active = true
        and (
          lower(wallet_address) = lower($2)
          or lower(coalesce(funder_address, '')) = lower($2)
        )
      order by
        case when lower(wallet_address) = lower($2) then 0 else 1 end,
        last_used_at desc nulls last,
        updated_at desc
    `,
    [inputs.userId, target],
  );
  return rows
    .map((row) => row.wallet_address.trim())
    .filter((address) => EVM_ADDRESS_RE.test(address));
}

async function resolvePolymarketOrdersSyncSignerCandidates(inputs: {
  userId: string;
  authWalletAddress: string | null | undefined;
  orderIds: string[];
  targetWalletAddress: string | null;
}): Promise<{ authFallbackSigner: string | null; signers: string[] }> {
  const candidates = new Map<string, string>();
  let authFallbackSigner: string | null = null;
  const isTargeted =
    inputs.orderIds.length > 0 || Boolean(inputs.targetWalletAddress?.trim());
  const addCandidate = (value: string | null | undefined) => {
    const trimmed = value?.trim() ?? "";
    if (!EVM_ADDRESS_RE.test(trimmed)) return;
    candidates.set(trimmed.toLowerCase(), trimmed);
  };

  for (const signer of await fetchStoredPolymarketOrderSigners({
    userId: inputs.userId,
    orderIds: inputs.orderIds,
  })) {
    addCandidate(signer);
  }

  for (const signer of await fetchPolymarketCredentialSignersForTargetWallet({
    userId: inputs.userId,
    targetWalletAddress: inputs.targetWalletAddress,
  })) {
    addCandidate(signer);
  }

  for (const wallet of await fetchStoredPolymarketOrderWallets({
    userId: inputs.userId,
    orderIds: inputs.orderIds,
  })) {
    for (const signer of await fetchPolymarketCredentialSignersForTargetWallet({
      userId: inputs.userId,
      targetWalletAddress: wallet,
    })) {
      addCandidate(signer);
    }
  }

  if (!isTargeted) {
    addCandidate(inputs.authWalletAddress);
  } else if (inputs.orderIds.length > 0 && candidates.size === 0) {
    const trimmed = inputs.authWalletAddress?.trim() ?? "";
    if (EVM_ADDRESS_RE.test(trimmed)) {
      authFallbackSigner = trimmed;
    }
  }
  if (inputs.orderIds.length > 0 && authFallbackSigner == null && isTargeted) {
    const trimmed = inputs.authWalletAddress?.trim() ?? "";
    if (EVM_ADDRESS_RE.test(trimmed)) {
      authFallbackSigner = trimmed;
    }
  }
  return {
    authFallbackSigner,
    signers: Array.from(candidates.values()),
  };
}

function normalizePolymarketSyncWalletAliases(
  values: Array<string | null | undefined>,
): string[] {
  const aliases = new Map<string, string>();
  for (const value of values) {
    const trimmed = value?.trim() ?? "";
    if (!EVM_ADDRESS_RE.test(trimmed)) continue;
    aliases.set(trimmed.toLowerCase(), trimmed.toLowerCase());
  }
  return Array.from(aliases.values());
}

function resolvePolymarketSignerWalletAliases(inputs: {
  signer: string;
  funderAddress?: string | null;
  authWalletAddress?: string | null;
  targetWalletAddress?: string | null;
}): string[] {
  const signerAliases = normalizePolymarketSyncWalletAliases([
    inputs.signer,
    inputs.funderAddress,
  ]);
  const signerAliasSet = new Set(signerAliases);
  const optionalAliases = normalizePolymarketSyncWalletAliases([
    inputs.authWalletAddress,
    inputs.targetWalletAddress,
  ]).filter((alias) => signerAliasSet.has(alias));
  return normalizePolymarketSyncWalletAliases([
    ...signerAliases,
    ...optionalAliases,
  ]);
}

async function backfillPolymarketRequestedOrderSigner(inputs: {
  userId: string;
  signerAddress: string;
  requestedOrderIds: string[];
  walletAliases: string[];
}): Promise<number> {
  if (
    inputs.requestedOrderIds.length === 0 ||
    inputs.walletAliases.length === 0
  ) {
    return 0;
  }
  const result = await pool.query(
    `
      update orders
      set signer_address = $2
      where user_id = $1
        and venue = 'polymarket'
        and venue_order_id = any($3::text[])
        and (signer_address is null or btrim(signer_address) = '')
        and lower(coalesce(wallet_address, '')) = any($4::text[])
    `,
    [
      inputs.userId,
      inputs.signerAddress,
      inputs.requestedOrderIds,
      inputs.walletAliases,
    ],
  );
  return result.rowCount ?? 0;
}

function isPolymarketNoFillGraceElapsed(postedAt: Date | null | undefined) {
  if (!postedAt) return false;
  return (
    Date.now() - postedAt.getTime() >=
    POLYMARKET_CLOB_NOT_FOUND_NO_FILL_GRACE_MS
  );
}

function resolvePolymarketUnconfirmedTradeSyncAfterSecOverride(
  rows: Array<{ posted_at: Date | null | undefined }>,
): number | null {
  let earliestPostedAtMs: number | null = null;
  for (const row of rows) {
    const postedAtMs = row.posted_at?.getTime();
    if (postedAtMs == null || !Number.isFinite(postedAtMs)) continue;
    earliestPostedAtMs =
      earliestPostedAtMs == null
        ? postedAtMs
        : Math.min(earliestPostedAtMs, postedAtMs);
  }
  if (earliestPostedAtMs == null) return null;
  return Math.max(
    0,
    Math.floor(
      (earliestPostedAtMs - POLYMARKET_UNCONFIRMED_TRADE_SYNC_LOOKBACK_MS) /
        1000,
    ),
  );
}

function resolvePolymarketOpenOrderTimestampMs(inputs: {
  createdAt?: string | null;
  postedAt?: Date | null;
}): number | null {
  const createdAt = parseNumberish(inputs.createdAt);
  if (createdAt != null && createdAt > 0) {
    return createdAt > 1_000_000_000_000 ? createdAt : createdAt * 1000;
  }
  const postedAtMs = inputs.postedAt?.getTime();
  return postedAtMs != null && Number.isFinite(postedAtMs) ? postedAtMs : null;
}

function resolvePolymarketTradeSyncAfterSecFromMs(
  timestampMs: number | null,
): number | null {
  if (timestampMs == null || !Number.isFinite(timestampMs)) return null;
  return Math.max(
    0,
    Math.floor(
      (timestampMs - POLYMARKET_UNCONFIRMED_TRADE_SYNC_LOOKBACK_MS) / 1000,
    ),
  );
}

async function reconcileDelayedPolymarketOrdersAfterOpenSync(inputs: {
  creds: PolymarketL2Credentials;
  openVenueOrderIds: string[];
  requestedOrderIds: string[];
  signerAddress: string;
  userId: string;
  walletAliases: string[];
  log: { warn: (payload: unknown, message?: string) => void };
}) {
  const { rows } = await pool.query<{
    id: string;
    venue_order_id: string;
    order_type: string | null;
    posted_at: Date | null;
  }>(
    `
      select id, venue_order_id, order_type, posted_at
      from orders
      where user_id = $1
        and venue = 'polymarket'
        and lower(coalesce(status, '')) = 'delayed'
        and venue_order_id is not null
        and (
          lower(coalesce(signer_address, '')) = any($2::text[])
          or lower(coalesce(wallet_address, '')) = any($2::text[])
        )
        and (
          venue_order_id = any($3::text[])
          or not (venue_order_id = any($4::text[]))
        )
      order by
        (venue_order_id = any($3::text[])) desc,
        posted_at desc nulls last,
        last_update desc nulls last
      limit $5
    `,
    [
      inputs.userId,
      inputs.walletAliases,
      inputs.requestedOrderIds,
      inputs.openVenueOrderIds,
      25 + inputs.requestedOrderIds.length,
    ],
  );

  let checked = 0;
  let matchedCount = 0;
  let cancelledCount = 0;
  let unmatchedCount = 0;
  let unconfirmedCount = 0;
  let skippedOpenCount = 0;
  let liveCount = 0;
  let expiredCount = 0;
  const tradeSyncAfterSecOverride =
    resolvePolymarketUnconfirmedTradeSyncAfterSecOverride(rows);
  let tradeSyncForFillPromise: Promise<void> | null = null;
  const syncFillsOnce = () => {
    tradeSyncForFillPromise ??= (async () => {
      await syncPolymarketTradesForSigner(
        pool,
        {
          userId: inputs.userId,
          signerAddress: inputs.signerAddress,
        },
        {
          afterSecOverride: tradeSyncAfterSecOverride,
        },
      );
    })();
    return tradeSyncForFillPromise;
  };

  for (const row of rows) {
    const orderId = row.venue_order_id?.trim();
    if (!orderId) continue;
    const evidence = await fetchPolymarketClobOrderExecutionEvidence({
      creds: inputs.creds,
      log: inputs.log,
      orderId,
      signer: inputs.signerAddress,
    });
    if (!evidence.checked) continue;
    checked += 1;
    if (evidence.hasExecution) {
      try {
        await syncFillsOnce();
      } catch (error) {
        inputs.log.warn(
          {
            error,
            userId: inputs.userId,
            signerAddress: inputs.signerAddress,
            orderId,
            afterSecOverride: tradeSyncAfterSecOverride,
          },
          "Polymarket delayed order fill sync failed",
        );
      }
      if (!(await hasPolymarketOrderExecutionEvidence(row.id))) {
        const marked = await markPolymarketDelayedOrderUnconfirmed({
          userId: inputs.userId,
          venueOrderId: orderId,
        });
        if (marked) unconfirmedCount += 1;
        continue;
      }
    }

    if (
      !evidence.hasExecution &&
      isPolymarketClobOpenStatus(evidence.orderStatus)
    ) {
      skippedOpenCount += 1;
      const markedLive = await markPolymarketOrderLiveFromClob({
        userId: inputs.userId,
        venueOrderId: orderId,
      });
      if (markedLive) liveCount += 1;
      continue;
    }

    const noFillTerminalStatus = evidence.hasExecution
      ? null
      : resolvePolymarketClobNoFillTerminalStatus(evidence.orderStatus);

    const reconciled = await reconcilePolymarketTerminalOrder({
      userId: inputs.userId,
      venueOrderId: orderId,
      statusHint: evidence.statusHint,
      externalFilledSize: evidence.externalFilledSize,
      externalFillPrice: evidence.externalFillPrice,
      externalHasExecution: evidence.hasExecution,
      skipOnchainExecutionCheck: true,
      allowAmbiguousNoFillReconcile:
        noFillTerminalStatus != null &&
        isPolymarketNoFillGraceElapsed(row.posted_at),
      allowExternalExecutionEvidence: false,
      terminalNoFillStatus: noFillTerminalStatus,
    });

    if (reconciled?.status === "matched") matchedCount += 1;
    if (reconciled?.status === "cancelled") cancelledCount += 1;
    if (reconciled?.status === "unmatched") unmatchedCount += 1;
    if (reconciled?.status === "expired") expiredCount += 1;
    if (!reconciled) {
      const marked = await markPolymarketDelayedOrderUnconfirmed({
        userId: inputs.userId,
        venueOrderId: orderId,
      });
      if (marked) unconfirmedCount += 1;
    }
    if (reconciled && reconciled.status !== "matched") {
      void createNotificationSafe(
        pool,
        buildOrderNotification({
          userId: inputs.userId,
          venue: "polymarket",
          status: reconciled.status,
          action: reconciled.side,
          size: reconciled.size,
          price: reconciled.price,
          orderId,
          tokenId: reconciled.tokenId,
          walletAddress: reconciled.walletAddress ?? inputs.signerAddress,
        }),
        inputs.log,
      );
    }
  }

  return {
    checked,
    matchedCount,
    cancelledCount,
    unmatchedCount,
    expiredCount,
    unconfirmedCount,
    skippedOpenCount,
    liveCount,
  };
}

async function reconcileUnconfirmedOrders(inputs: {
  creds: PolymarketL2Credentials;
  userId: string;
  requestedOrderIds: string[];
  signerAddress: string;
  walletAliases: string[];
  log: { warn: (payload: unknown, message?: string) => void };
}) {
  const { rows } = await pool.query<PolymarketUnconfirmedRow>(
    `
      select
        id,
        venue_order_id,
        token_id,
        side,
        wallet_address,
        price,
        size,
        order_type,
        order_hash,
        order_payload,
        order_payload_version,
        posted_at
      from orders
      where user_id = $1
        and venue = 'polymarket'
        and status = $3
        and (
          order_hash is not null
          or venue_order_id is not null
        )
        and (
          lower(coalesce(signer_address, '')) = any($2::text[])
          or lower(coalesce(wallet_address, '')) = any($2::text[])
        )
      order by
        (venue_order_id = any($4::text[])) desc,
        posted_at desc nulls last
      limit $5
    `,
    [
      inputs.userId,
      inputs.walletAliases,
      POLYMARKET_UNCONFIRMED_STATUS,
      inputs.requestedOrderIds,
      POLYMARKET_UNCONFIRMED_LIMIT + inputs.requestedOrderIds.length,
    ],
  );

  if (!rows.length) {
    return {
      checked: 0,
      confirmedCount: 0,
      cancelledCount: 0,
      unmatchedCount: 0,
      expiredCount: 0,
    };
  }

  let confirmedCount = 0;
  let cancelledCount = 0;
  let unmatchedCount = 0;
  let expiredCount = 0;
  const exchangeAddressByContext = new Map<string, string>();
  const tradeSyncAfterSecOverride =
    resolvePolymarketUnconfirmedTradeSyncAfterSecOverride(rows);
  let tradeSyncForFillPromise: Promise<void> | null = null;
  const syncUnconfirmedFillsOnce = () => {
    tradeSyncForFillPromise ??= (async () => {
      await syncPolymarketTradesForSigner(
        pool,
        {
          userId: inputs.userId,
          signerAddress: inputs.signerAddress,
        },
        {
          afterSecOverride: tradeSyncAfterSecOverride,
        },
      );
    })();
    return tradeSyncForFillPromise;
  };

  for (const row of rows) {
    const orderHash = row.order_hash?.trim();
    const makerAmount = readMakerAmountFromOrderPayload(row.order_payload);

    try {
      if (orderHash && makerAmount != null && makerAmount > 0n) {
        const tokenId = row.token_id?.trim() || null;
        const storedContext = readPolymarketStoredOrderContext(
          row.order_payload,
        );
        const contextKey = `${storedContext?.positionContract ?? "legacy"}:${tokenId ?? ""}`;
        let exchangeAddress =
          tokenId != null
            ? (exchangeAddressByContext.get(contextKey) ?? null)
            : null;
        if (!exchangeAddress) {
          exchangeAddress = await resolvePolymarketOrderExchangeAddress({
            tokenId,
            orderPayload: row.order_payload,
          });
          if (tokenId) {
            exchangeAddressByContext.set(contextKey, exchangeAddress);
          }
        }

        const summary = await fetchPolymarketExecutionSummary({
          exchangeAddress,
          orderHash,
          makerAmount,
          orderPayloadVersion:
            row.order_payload_version ??
            resolvePolymarketOrderPayloadVersion(row.order_payload),
        });
        const decision = resolvePolymarketUnconfirmedReconcileDecision(summary);
        if (decision === "sync_for_fill") {
          try {
            await syncUnconfirmedFillsOnce();
          } catch (error) {
            inputs.log.warn(
              {
                error,
                userId: inputs.userId,
                signerAddress: inputs.signerAddress,
                orderId: row.id,
                venueOrderId: row.venue_order_id,
                afterSecOverride: tradeSyncAfterSecOverride,
              },
              "Polymarket unconfirmed order fill sync failed",
            );
          }
          if (await hasPolymarketOrderExecutionEvidence(row.id)) {
            confirmedCount += 1;
          }
          continue;
        }
        if (!isPolymarketUnconfirmedStatus(decision)) {
          const updateResult = await pool.query(
            `
              update orders o
              set status = $2,
                  filled_at = null,
                  last_update = now()
              where o.id = $1
                and o.status = $3
                and lower(coalesce(o.status, '')) in ('pending', 'submitted', 'live', 'open', 'delayed', 'unconfirmed')
                and not exists (
                  select 1
                  from order_fills f
                  where f.order_id = o.id
                    and coalesce(f.fill_size, 0) > 0
                )
            `,
            [row.id, decision, POLYMARKET_UNCONFIRMED_STATUS],
          );
          if ((updateResult.rowCount ?? 0) === 0) continue;
          if (decision === "unmatched") {
            unmatchedCount += 1;
            void createNotificationSafe(
              pool,
              buildOrderNotification({
                userId: inputs.userId,
                venue: "polymarket",
                status: decision,
                action: row.side,
                size: row.size,
                price: row.price,
                orderId: row.venue_order_id,
                tokenId: row.token_id,
                walletAddress: row.wallet_address ?? inputs.signerAddress,
              }),
              inputs.log,
            );
          }
          continue;
        }
      }

      const venueOrderId = row.venue_order_id?.trim();
      if (venueOrderId) {
        const evidence = await fetchPolymarketClobOrderExecutionEvidence({
          creds: inputs.creds,
          log: inputs.log,
          orderId: venueOrderId,
          signer: inputs.signerAddress,
        });
        if (!evidence.checked) continue;
        if (evidence.hasExecution) {
          try {
            await syncUnconfirmedFillsOnce();
          } catch (error) {
            inputs.log.warn(
              {
                error,
                userId: inputs.userId,
                signerAddress: inputs.signerAddress,
                orderId: row.id,
                venueOrderId,
                afterSecOverride: tradeSyncAfterSecOverride,
              },
              "Polymarket unconfirmed order fill sync failed",
            );
          }
          if (!(await hasPolymarketOrderExecutionEvidence(row.id))) {
            continue;
          }
          if (
            evidence.statusHint === "cancelled" ||
            isPolymarketClobCancelledStatus(evidence.orderStatus)
          ) {
            const reconciled = await reconcilePolymarketTerminalOrder({
              userId: inputs.userId,
              venueOrderId,
              statusHint: "cancelled",
              externalFilledSize: null,
              externalFillPrice: null,
              externalHasExecution: false,
              skipOnchainExecutionCheck: true,
              allowAmbiguousNoFillReconcile: true,
              allowExternalExecutionEvidence: false,
              terminalNoFillStatus: null,
            });
            if (reconciled?.status === "cancelled") {
              cancelledCount += 1;
              void createNotificationSafe(
                pool,
                buildOrderNotification({
                  userId: inputs.userId,
                  venue: "polymarket",
                  status: "cancelled",
                  action: reconciled.side,
                  size: reconciled.size,
                  price: reconciled.price,
                  orderId: venueOrderId,
                  tokenId: reconciled.tokenId,
                  walletAddress:
                    reconciled.walletAddress ?? inputs.signerAddress,
                }),
                inputs.log,
              );
              continue;
            }
          }
          confirmedCount += 1;
          continue;
        }
        if (
          evidence.statusHint === "cancelled" ||
          isPolymarketClobCancelledStatus(evidence.orderStatus)
        ) {
          const reconciled = await reconcilePolymarketTerminalOrder({
            userId: inputs.userId,
            venueOrderId,
            statusHint: "cancelled",
            externalFilledSize: null,
            externalFillPrice: null,
            externalHasExecution: false,
            skipOnchainExecutionCheck: true,
            allowAmbiguousNoFillReconcile: true,
            allowExternalExecutionEvidence: false,
            terminalNoFillStatus: null,
          });
          if (reconciled?.status === "cancelled") {
            cancelledCount += 1;
            void createNotificationSafe(
              pool,
              buildOrderNotification({
                userId: inputs.userId,
                venue: "polymarket",
                status: "cancelled",
                action: reconciled.side,
                size: reconciled.size,
                price: reconciled.price,
                orderId: venueOrderId,
                tokenId: reconciled.tokenId,
                walletAddress: reconciled.walletAddress ?? inputs.signerAddress,
              }),
              inputs.log,
            );
          }
          continue;
        }
        if (isPolymarketClobOpenStatus(evidence.orderStatus)) {
          await markPolymarketOrderLiveFromClob({
            userId: inputs.userId,
            venueOrderId,
          });
          continue;
        }
        const noFillTerminalStatus = resolvePolymarketClobNoFillTerminalStatus(
          evidence.orderStatus,
        );
        if (
          noFillTerminalStatus != null &&
          isPolymarketNoFillGraceElapsed(row.posted_at)
        ) {
          const reconciled = await reconcilePolymarketTerminalOrder({
            userId: inputs.userId,
            venueOrderId,
            statusHint: null,
            externalFilledSize: null,
            externalFillPrice: null,
            externalHasExecution: false,
            skipOnchainExecutionCheck: true,
            allowAmbiguousNoFillReconcile: true,
            allowExternalExecutionEvidence: false,
            terminalNoFillStatus: noFillTerminalStatus,
          });
          if (
            reconciled?.status === "unmatched" ||
            reconciled?.status === "expired"
          ) {
            if (reconciled.status === "unmatched") unmatchedCount += 1;
            if (reconciled.status === "expired") expiredCount += 1;
            void createNotificationSafe(
              pool,
              buildOrderNotification({
                userId: inputs.userId,
                venue: "polymarket",
                status: reconciled.status,
                action: reconciled.side,
                size: reconciled.size,
                price: reconciled.price,
                orderId: venueOrderId,
                tokenId: reconciled.tokenId,
                walletAddress: reconciled.walletAddress ?? inputs.signerAddress,
              }),
              inputs.log,
            );
          }
        }
      }
    } catch (error) {
      inputs.log.warn(
        {
          error,
          userId: inputs.userId,
          signerAddress: inputs.signerAddress,
          orderId: row.id,
          orderHash,
        },
        "Polymarket unconfirmed order reconcile failed",
      );
    }
  }

  return {
    checked: rows.length,
    confirmedCount,
    cancelledCount,
    unmatchedCount,
    expiredCount,
  };
}

type PolymarketOrdersSyncStats = {
  changed: boolean;
  fetched: number;
  storedNew: number;
  alreadyKnown: number;
  skippedNoId: number;
  skippedContextUnavailable: number;
  sampleVenueOrderIds: string[];
  tradeSync: {
    insertedFillCount: number;
    persistedFillCount: number;
    positionsRecomputed: boolean;
  };
  delayedSync: {
    checked: number;
    matchedCount: number;
    cancelledCount: number;
    unmatchedCount: number;
    expiredCount: number;
    unconfirmedCount: number;
    skippedOpenCount: number;
    liveCount: number;
  };
  settlementSync: {
    checked: number;
    confirmedCount: number;
    cancelledCount: number;
    unmatchedCount: number;
    expiredCount: number;
  };
};

type PolymarketOrdersSyncSignerResult =
  | {
      ok: true;
      signer: string;
      stats: PolymarketOrdersSyncStats;
    }
  | {
      ok: false;
      kind: "credentials_invalid" | "upstream";
      status: number;
      payload: unknown;
      tried?: { get: string };
    };

function emptyPolymarketOrdersSyncStats(): PolymarketOrdersSyncStats {
  return {
    changed: false,
    fetched: 0,
    storedNew: 0,
    alreadyKnown: 0,
    skippedNoId: 0,
    skippedContextUnavailable: 0,
    sampleVenueOrderIds: [],
    tradeSync: {
      insertedFillCount: 0,
      persistedFillCount: 0,
      positionsRecomputed: false,
    },
    delayedSync: {
      checked: 0,
      matchedCount: 0,
      cancelledCount: 0,
      unmatchedCount: 0,
      expiredCount: 0,
      unconfirmedCount: 0,
      skippedOpenCount: 0,
      liveCount: 0,
    },
    settlementSync: {
      checked: 0,
      confirmedCount: 0,
      cancelledCount: 0,
      unmatchedCount: 0,
      expiredCount: 0,
    },
  };
}

function mergePolymarketOrdersSyncStats(
  base: PolymarketOrdersSyncStats,
  next: PolymarketOrdersSyncStats,
): PolymarketOrdersSyncStats {
  return {
    changed: base.changed || next.changed,
    fetched: base.fetched + next.fetched,
    storedNew: base.storedNew + next.storedNew,
    alreadyKnown: base.alreadyKnown + next.alreadyKnown,
    skippedNoId: base.skippedNoId + next.skippedNoId,
    skippedContextUnavailable:
      base.skippedContextUnavailable + next.skippedContextUnavailable,
    sampleVenueOrderIds: [
      ...base.sampleVenueOrderIds,
      ...next.sampleVenueOrderIds,
    ].slice(0, 10),
    tradeSync: {
      insertedFillCount:
        base.tradeSync.insertedFillCount + next.tradeSync.insertedFillCount,
      persistedFillCount:
        base.tradeSync.persistedFillCount + next.tradeSync.persistedFillCount,
      positionsRecomputed:
        base.tradeSync.positionsRecomputed ||
        next.tradeSync.positionsRecomputed,
    },
    delayedSync: {
      checked: base.delayedSync.checked + next.delayedSync.checked,
      matchedCount:
        base.delayedSync.matchedCount + next.delayedSync.matchedCount,
      cancelledCount:
        base.delayedSync.cancelledCount + next.delayedSync.cancelledCount,
      unmatchedCount:
        base.delayedSync.unmatchedCount + next.delayedSync.unmatchedCount,
      expiredCount:
        base.delayedSync.expiredCount + next.delayedSync.expiredCount,
      unconfirmedCount:
        base.delayedSync.unconfirmedCount + next.delayedSync.unconfirmedCount,
      skippedOpenCount:
        base.delayedSync.skippedOpenCount + next.delayedSync.skippedOpenCount,
      liveCount: base.delayedSync.liveCount + next.delayedSync.liveCount,
    },
    settlementSync: {
      checked: base.settlementSync.checked + next.settlementSync.checked,
      confirmedCount:
        base.settlementSync.confirmedCount + next.settlementSync.confirmedCount,
      cancelledCount:
        base.settlementSync.cancelledCount + next.settlementSync.cancelledCount,
      unmatchedCount:
        base.settlementSync.unmatchedCount + next.settlementSync.unmatchedCount,
      expiredCount:
        base.settlementSync.expiredCount + next.settlementSync.expiredCount,
    },
  };
}

async function syncPolymarketOrdersForSigner(inputs: {
  userId: string;
  signer: string;
  creds: PolymarketL2Credentials & { funderAddress?: string | null };
  authWalletAddress?: string | null;
  requestedOrderIds: string[];
  targetWalletAddress?: string | null;
  log: PolymarketSyncLogger;
}): Promise<PolymarketOrdersSyncSignerResult> {
  const requestPathAll = "/data/orders";
  const walletAliases = resolvePolymarketSignerWalletAliases({
    signer: inputs.signer,
    funderAddress: inputs.creds.funderAddress,
    authWalletAddress: inputs.authWalletAddress,
    targetWalletAddress: inputs.targetWalletAddress,
  });
  const signerBackfillCount = await backfillPolymarketRequestedOrderSigner({
    userId: inputs.userId,
    signerAddress: inputs.signer,
    requestedOrderIds: inputs.requestedOrderIds,
    walletAliases,
  });

  const upstream = await polymarketL2Request({
    baseUrl: env.polymarketClobBase,
    timeoutMs: 10_000,
    address: inputs.signer,
    creds: {
      apiKey: inputs.creds.apiKey,
      apiSecret: inputs.creds.apiSecret,
      apiPassphrase: inputs.creds.apiPassphrase,
    },
    method: "GET",
    requestPath: requestPathAll,
  });

  if (!upstream.ok) {
    if (
      await invalidatePolymarketCredentialsForInvalidApiKey({
        userId: inputs.userId,
        signer: inputs.signer,
        endpoint: "orders/sync",
        upstream,
        log: inputs.log,
      })
    ) {
      return {
        ok: false,
        kind: "credentials_invalid",
        status: upstream.status,
        payload: upstream.payload,
      };
    }

    return {
      ok: false,
      kind: "upstream",
      status: upstream.status,
      tried: { get: requestPathAll },
      payload: upstream.payload,
    };
  }

  const ordersRaw = extractOrderArray(upstream.payload);
  const funder = inputs.creds.funderAddress ?? inputs.signer;
  const orderLedgers = await loadPolymarketHoldingLedgers(
    pool,
    ordersRaw.flatMap((order) => {
      const token = normalizeOpenOrder(order)?.assetId ?? extractTokenId(order);
      return token ? [token] : [];
    }),
  );

  let storedNew = 0;
  let alreadyKnown = 0;
  let skippedNoId = 0;
  let skippedContextUnavailable = 0;
  let existingOpenMarkedLive = 0;
  let openOrderExecutionEvidenceCount = 0;
  let openOrderExecutionAfterSecOverride: number | null = null;
  const orderIds: string[] = [];

  for (const o of ordersRaw) {
    const venueOrderId = extractOrderId(o);
    if (!venueOrderId) {
      skippedNoId += 1;
      continue;
    }
    orderIds.push(venueOrderId);

    const normalizedOpenOrder = normalizeOpenOrder(o);
    const openOrderExecution = summarizePolymarketClobOrderExecution({
      associateTrades: normalizedOpenOrder?.associateTrades ?? null,
      sizeMatched: normalizedOpenOrder?.sizeMatched ?? null,
      status: normalizedOpenOrder?.status ?? null,
    });
    const tokenId = normalizedOpenOrder?.assetId ?? extractTokenId(o);
    const record = isRecord(o) ? o : null;
    const orderType =
      (record ? extractOrderType(record) : null) ??
      (normalizedOpenOrder?.type
        ? normalizeOrderType(normalizedOpenOrder.type)
        : null);
    const sideRaw =
      normalizedOpenOrder?.side?.toUpperCase() ??
      (typeof record?.side === "string" ? record.side.toUpperCase() : null);
    const side = sideRaw === "BUY" || sideRaw === "SELL" ? sideRaw : null;
    const derivedAmounts =
      side && record
        ? derivePriceAndSize(record, side)
        : { price: null, size: null };
    const { price, size } =
      derivedAmounts.price != null && derivedAmounts.size != null
        ? derivedAmounts
        : derivePriceAndSizeFromOpenOrder(normalizedOpenOrder, side);
    const orderWalletAddress = normalizedOpenOrder?.makerAddress ?? funder;
    let assetContext: PolymarketAssetContext | null = null;
    try {
      if (tokenId)
        assetContext = selectPolymarketSyncedOrderContext(
          orderLedgers,
          tokenId,
          normalizedOpenOrder?.market ?? null,
        );
    } catch {
      // Keep the upstream ID in openVenueOrderIds: incomplete derived identity
      // must not be mistaken for evidence that the venue order disappeared.
      skippedContextUnavailable += 1;
      inputs.log.warn(
        { userId: inputs.userId, venueOrderId, tokenId },
        "Polymarket order sync skipped ambiguous ledger identity",
      );
      continue;
    }

    const result = await storeOrder(pool, {
      userId: inputs.userId,
      walletAddress: orderWalletAddress,
      signerAddress: inputs.signer,
      venue: "polymarket",
      venueOrderId,
      tokenId,
      side,
      orderType: orderType ?? undefined,
      price,
      size,
      status: "live",
      errorMessage: null,
      rawError: null,
      orderPayload: assetContext && record ? { ...record, assetContext } : o,
    });

    if (result.kind === "stored") storedNew += 1;
    if (openOrderExecution.hasExecution) {
      openOrderExecutionEvidenceCount += 1;
      const candidateAfterSec = resolvePolymarketTradeSyncAfterSecFromMs(
        resolvePolymarketOpenOrderTimestampMs({
          createdAt: normalizedOpenOrder?.createdAt ?? null,
          postedAt: result.order.posted_at,
        }),
      );
      if (candidateAfterSec != null) {
        openOrderExecutionAfterSecOverride =
          openOrderExecutionAfterSecOverride == null
            ? candidateAfterSec
            : Math.min(openOrderExecutionAfterSecOverride, candidateAfterSec);
      }
    }
    if (result.kind === "exists") {
      alreadyKnown += 1;
      if (
        !openOrderExecution.hasExecution &&
        isPolymarketPendingLocalOrderStatus(result.order.status)
      ) {
        const markedLive = await markPolymarketOrderLiveFromClob({
          userId: inputs.userId,
          venueOrderId,
        });
        if (markedLive) existingOpenMarkedLive += 1;
      }
    }
  }

  let tradeSync = {
    insertedFillCount: 0,
    persistedFillCount: 0,
    positionsRecomputed: false,
  };
  try {
    tradeSync = await syncPolymarketTradesForSigner(
      pool,
      {
        userId: inputs.userId,
        signerAddress: inputs.signer,
      },
      {
        afterSecOverride: openOrderExecutionAfterSecOverride,
      },
    );
  } catch (error) {
    inputs.log.error(
      { error, userId: inputs.userId, signer: inputs.signer },
      "Polymarket trade sync during orders sync failed",
    );
  }

  let delayedSync = {
    checked: 0,
    matchedCount: 0,
    cancelledCount: 0,
    unmatchedCount: 0,
    expiredCount: 0,
    unconfirmedCount: 0,
    skippedOpenCount: 0,
    liveCount: 0,
  };
  try {
    delayedSync = await reconcileDelayedPolymarketOrdersAfterOpenSync({
      creds: {
        apiKey: inputs.creds.apiKey,
        apiSecret: inputs.creds.apiSecret,
        apiPassphrase: inputs.creds.apiPassphrase,
      },
      openVenueOrderIds: orderIds,
      requestedOrderIds: inputs.requestedOrderIds,
      signerAddress: inputs.signer,
      userId: inputs.userId,
      walletAliases,
      log: inputs.log,
    });
  } catch (error) {
    inputs.log.error(
      { error, userId: inputs.userId, signer: inputs.signer },
      "Polymarket delayed order reconcile during orders sync failed",
    );
  }

  let settlementSync = {
    checked: 0,
    confirmedCount: 0,
    cancelledCount: 0,
    unmatchedCount: 0,
    expiredCount: 0,
  };
  try {
    settlementSync = await reconcileUnconfirmedOrders({
      creds: {
        apiKey: inputs.creds.apiKey,
        apiSecret: inputs.creds.apiSecret,
        apiPassphrase: inputs.creds.apiPassphrase,
      },
      userId: inputs.userId,
      requestedOrderIds: inputs.requestedOrderIds,
      signerAddress: inputs.signer,
      walletAliases,
      log: inputs.log,
    });
  } catch (error) {
    inputs.log.error(
      { error, userId: inputs.userId, signer: inputs.signer },
      "Polymarket unconfirmed order reconcile during orders sync failed",
    );
  }

  const stats: PolymarketOrdersSyncStats = {
    changed:
      storedNew > 0 ||
      signerBackfillCount > 0 ||
      existingOpenMarkedLive > 0 ||
      openOrderExecutionEvidenceCount > 0 ||
      tradeSync.insertedFillCount > 0 ||
      tradeSync.persistedFillCount > 0 ||
      delayedSync.matchedCount > 0 ||
      delayedSync.cancelledCount > 0 ||
      delayedSync.unmatchedCount > 0 ||
      delayedSync.expiredCount > 0 ||
      delayedSync.unconfirmedCount > 0 ||
      delayedSync.liveCount > 0 ||
      settlementSync.confirmedCount > 0 ||
      settlementSync.cancelledCount > 0 ||
      settlementSync.unmatchedCount > 0 ||
      settlementSync.expiredCount > 0,
    fetched: ordersRaw.length,
    storedNew,
    alreadyKnown,
    skippedNoId,
    skippedContextUnavailable,
    sampleVenueOrderIds: orderIds.slice(0, 10),
    tradeSync,
    delayedSync: {
      ...delayedSync,
      liveCount: delayedSync.liveCount + existingOpenMarkedLive,
    },
    settlementSync,
  };

  return {
    ok: true,
    signer: inputs.signer,
    stats,
  };
}

function derivePriceAndSizeFromOpenOrder(
  order: ReturnType<typeof normalizeOpenOrder>,
  side: PolymarketSide | null,
): { price: number | null; size: number | null } {
  if (!order || !side) return { price: null, size: null };

  const price =
    typeof order.price === "string" && order.price.trim().length > 0
      ? Number(order.price)
      : null;
  const size =
    typeof order.originalSize === "string" &&
    order.originalSize.trim().length > 0
      ? Number(order.originalSize)
      : null;

  if (
    price == null ||
    size == null ||
    !Number.isFinite(price) ||
    !Number.isFinite(size)
  ) {
    return { price: null, size: null };
  }

  return { price, size };
}

function extractOrderType(
  order: Record<string, unknown>,
): PolymarketOrderType | null {
  const raw =
    order.orderType ?? order.order_type ?? order.type ?? order.order_type;
  return normalizeOrderType(raw);
}

export async function fetchPolymarketMarketInfoRoute(input: {
  log?: PolymarketRouteLogger | null;
  pool: ApiTradingApplicationServiceInput["pool"];
  query: PolymarketMarketInfoQuery;
  signer: string;
  userId: string;
}): Promise<PolymarketRouteOperationResult> {
  if (!input.signer.startsWith("0x")) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Polymarket market info requires an EVM wallet address",
      },
    };
  }

  try {
    const info = await fetchPolymarketMarketInfo(input.pool, {
      tokenId: input.query.tokenId ?? undefined,
      marketId: input.query.marketId ?? undefined,
      conditionId: input.query.conditionId ?? undefined,
    });

    if (!info) {
      return {
        ok: false,
        statusCode: 404,
        payload: { error: "Polymarket market not found" },
      };
    }

    let clobTokenIds: string[] | null = null;
    if (info.clob_token_ids) {
      try {
        const parsed = JSON.parse(info.clob_token_ids);
        if (Array.isArray(parsed)) {
          clobTokenIds = parsed.map((value) => String(value));
        }
      } catch {
        clobTokenIds = null;
      }
    }

    const assetContext = input.query.tokenId
      ? await resolvePolymarketAssetContext(
          input.pool,
          input.query.tokenId,
          info,
          undefined,
          input.query.positionContract,
        )
      : null;
    const negRisk =
      assetContext?.negRisk ??
      (info.neg_risk != null ? Boolean(info.neg_risk) : null);
    const takerFeeBps = normalizeFeeBps(info.taker_fee_bps);
    const makerFeeBps = normalizeFeeBps(info.maker_fee_bps);

    return {
      ok: true,
      payload: {
        ok: true,
        tokenId: input.query.tokenId ?? null,
        marketId: input.query.marketId ?? null,
        conditionId: input.query.conditionId ?? null,
        polymarketId: info.polymarket_id,
        unifiedMarketId: info.unified_market_id,
        clobTokenIds,
        tokenYes: clobTokenIds?.[0] ?? null,
        tokenNo: clobTokenIds?.[1] ?? null,
        negRisk,
        exchangeAddress:
          assetContext?.exchangeAddress ?? exchangeAddressForNegRisk(negRisk),
        ...(assetContext ? { assetContext } : {}),
        orderPriceMinTickSize:
          info.order_price_min_tick_size != null
            ? Number(info.order_price_min_tick_size)
            : null,
        orderMinSize:
          info.order_min_size != null ? Number(info.order_min_size) : null,
        acceptingOrders:
          info.accepting_orders != null ? Boolean(info.accepting_orders) : null,
        takerFeeBps,
        makerFeeBps,
      },
    };
  } catch (error) {
    input.log?.error?.(
      {
        error,
        userId: input.userId,
        signer: input.signer,
        query: input.query,
      },
      "Failed to fetch Polymarket market info",
    );
    return {
      ok: false,
      statusCode: 502,
      payload: { error: "Failed to fetch Polymarket market info" },
    };
  }
}

export async function buildPolymarketOrderParamsRoute(input: {
  pool: ApiTradingApplicationServiceInput["pool"];
  query: PolymarketOrderParamsQuery;
  signer: string;
}): Promise<PolymarketRouteOperationResult> {
  if (!input.signer.startsWith("0x")) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Polymarket order params require an EVM wallet address",
      },
    };
  }

  const tokenId = input.query.tokenId.trim();
  if (!tokenId) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: "tokenId is required" },
    };
  }

  const marketInfo = await fetchPolymarketMarketInfo(input.pool, { tokenId });
  const assetContext = await resolvePolymarketAssetContext(
    input.pool,
    tokenId,
    marketInfo,
  );
  const takerFeeBps = normalizeFeeBps(marketInfo?.taker_fee_bps);
  const makerFeeBps = normalizeFeeBps(marketInfo?.maker_fee_bps);
  const feePolicySnapshot = await resolvePolymarketFeePolicySnapshot(
    input.pool,
  );

  return {
    ok: true,
    payload: {
      ok: true,
      version: "polymarket_clob_v2",
      tokenId,
      timestamp: Date.now().toString(),
      metadata: ZERO_BYTES32,
      builder: feePolicySnapshot.builderCode,
      assetContext,
      exchangeAddress:
        assetContext?.exchangeAddress ??
        (marketInfo?.neg_risk === true
          ? env.polymarketNegRiskExchangeAddress
          : env.polymarketExchangeAddress),
      collateralAddress: env.polymarketUsdcAddress,
      takerFeeBps,
      makerFeeBps,
      builderCollectionMode: feePolicySnapshot.collectionMode,
      builderTakerFeeBps: feePolicySnapshot.builderTakerFeeBps,
      builderMakerFeeBps: feePolicySnapshot.builderMakerFeeBps,
      builderRateSource: feePolicySnapshot.builderRateSource,
      builderEnabled: feePolicySnapshot.builderEnabled,
    },
  };
}

export async function quotePolymarketOrderRoute(input: {
  body: PolymarketQuoteBody;
  log?: PolymarketRouteLogger | null;
  pool: ApiTradingApplicationServiceInput["pool"];
  signer: string;
  userId: string;
}): Promise<PolymarketRouteOperationResult> {
  if (
    !(await venueLifecycleAllowsTradingAction(
      input.pool,
      "polymarket",
      input.body.side,
    ))
  ) {
    return {
      ok: false,
      statusCode: 409,
      payload: { error: "Polymarket trading action is temporarily disabled" },
    };
  }
  if (!input.signer.startsWith("0x")) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: "Polymarket quote requires an EVM wallet address" },
    };
  }

  const body = input.body;
  const tokenId = body.tokenId.trim();
  if (!tokenId) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: "tokenId is required" },
    };
  }

  void markHotTokens({ tokenIds: [tokenId], venue: "polymarket" });
  void requestPriceRefreshForTokens({
    tokenIds: [tokenId],
    venue: "polymarket",
  });

  const orderType = normalizeOrderTypeForClob(body.orderType ?? "FOK");
  const amountType = (body.amountType ?? "usd") === "shares" ? "shares" : "usd";
  const amountUsdInput =
    amountType === "usd" ? (body.amountUsd ?? body.amount) : null;
  const amountSharesInput = amountType === "shares" ? body.amount : null;

  try {
    const quoteStartedAt = performance.now();
    const quote = await withinPolymarketInteractiveQuoteDeadline(
      quotePolymarketOrder(input.pool, {
        tokenId,
        side: body.side,
        assetContext: body.assetContext,
        orderType,
        amountType,
        amountUsdInput,
        amountSharesInput,
        limitPrice: body.limitPrice,
        postOnly: body.postOnly === true,
        slippageBps: body.slippageBps,
        strictSlippage: body.strictSlippage,
        logWarn: ({ error, tokenId: warningTokenId, conditionId }) =>
          input.log?.warn?.(
            { error, tokenId: warningTokenId, conditionId },
            "Failed to fetch Polymarket CLOB fee curve; using local fee fallback",
          ),
      }),
    );

    let fundingPlan: PolymarketFundingPlan | null = null;
    let fundingPlanError: string | null = null;
    if (body.side === "BUY" && body.includeFundingPlan !== false) {
      try {
        const signer = toChecksumAddress(input.signer);
        const creds = signer
          ? await AuthService.getVenueCredentials(
              input.userId,
              "polymarket",
              signer,
            )
          : null;
        if (signer && creds?.apiKey && creds.apiSecret && creds.apiPassphrase) {
          const funders = await derivePolymarketFunders({
            signer,
            storedFunder: creds.funderAddress ?? null,
            includeMagicProxy: true,
          });
          const candidate = funders.recommended;
          const funderExecutionKind =
            resolvePolymarketFunderExecutionKindForMaxSpend(candidate);
          const requiredSpendRaw = parseBigIntValue(quote.totalRequiredUsdcRaw);
          if (candidate && funderExecutionKind && requiredSpendRaw) {
            const funds = await resolvePolymarketMaxSpendFunds({
              creds: {
                apiKey: creds.apiKey,
                apiSecret: creds.apiSecret,
                apiPassphrase: creds.apiPassphrase,
              },
              funder: candidate.funder,
              funderExecutionKind,
              negRisk: quote.negRisk,
              pool: input.pool,
              signer,
              userId: input.userId,
            });
            fundingPlan = buildPreparedPolymarketFundingPlan({
              signer,
              funder: candidate.funder,
              funderExecutionKind,
              funds,
              requiredSpendRaw,
            });
          }
        }
      } catch (error) {
        fundingPlanError =
          error instanceof Error
            ? error.message
            : "Polymarket funding plan is unavailable.";
        input.log?.warn?.(
          { error, signer: input.signer, tokenId },
          "Failed to build Polymarket funding plan for quote",
        );
      }
    }

    const availabilityBudgetMs = Math.floor(
      POLYMARKET_INTERACTIVE_QUOTE_TIMEOUT_MS -
        (performance.now() - quoteStartedAt),
    );
    const wantsSellAvailability =
      body.side === "SELL" && body.includeSellAvailability === true;
    const sellAvailability =
      wantsSellAvailability && availabilityBudgetMs > 0
        ? await withinPolymarketInteractiveQuoteDeadline(
            resolvePolymarketAvailablePositionRaw({
              pool: input.pool,
              signer: input.signer,
              tokenId: quote.tokenId,
              userId: input.userId,
              assetContext: quote.assetContext,
              requireCompleteQuoteEvidence: true,
            }),
            availabilityBudgetMs,
          ).then(
            (available) => ({
              funderAddress: available.funder,
              requestedSharesRaw: quote.makerAmount,
              availableSharesRaw: available.availableRaw.toString(),
              lockedSharesRaw: available.lockedRaw.toString(),
              quantityFits: BigInt(quote.makerAmount) <= available.availableRaw,
            }),
            () => null,
          )
        : wantsSellAvailability
          ? null
          : undefined;
    return {
      ok: true,
      payload: {
        ...quote,
        fundingPlan,
        fundingPlanError,
        ...(sellAvailability !== undefined ? { sellAvailability } : {}),
      },
    };
  } catch (error) {
    if (error instanceof PolymarketQuoteError) {
      return {
        ok: false,
        statusCode: error.statusCode,
        payload: { error: error.publicMessage, code: error.reason },
      };
    }
    input.log?.error?.(
      { error, userId: input.userId, signer: input.signer, body },
      "Failed to quote Polymarket order",
    );
    return {
      ok: false,
      statusCode: 502,
      payload: { error: "Polymarket quote failed" },
    };
  }
}

export async function derivePolymarketFundersRoute(input: {
  authenticatedWalletAddress?: string | null;
  query: PolymarketFunderDeriveQuery;
  userId: string;
}): Promise<PolymarketRouteOperationResult> {
  const walletOverride =
    typeof input.query.walletAddress === "string"
      ? input.query.walletAddress.trim()
      : null;
  const signer = walletOverride || input.authenticatedWalletAddress;
  if (!signer) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: "walletAddress is required" },
    };
  }

  if (!signer.startsWith("0x")) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Polymarket funder derive requires an EVM wallet address",
      },
    };
  }

  if (walletOverride) {
    const walletRecord = await AuthService.getUserWalletByAddress(
      input.userId,
      signer,
    );
    if (!walletRecord) {
      return {
        ok: false,
        statusCode: 403,
        payload: { error: "walletAddress does not belong to the current user" },
      };
    }
  }

  const credsInfo = await AuthService.getVenueCredentialsInfo(
    input.userId,
    "polymarket",
    signer,
  );

  const includeMagicProxy =
    parseOptionalBoolean(input.query.includeMagicProxy) ?? false;
  const refresh = parseOptionalBoolean(input.query.refresh) === true;

  const result = await derivePolymarketFunders({
    signer,
    storedFunder: credsInfo?.funderAddress ?? null,
    includeMagicProxy,
    bypassCodeCache: refresh,
  });

  return {
    ok: true,
    payload: {
      ok: true,
      ...result,
    },
  };
}

export async function derivePolymarketFundersBatchRoute(input: {
  body: PolymarketFunderDeriveBatchBody;
  userId: string;
}): Promise<PolymarketRouteOperationResult> {
  const wallets = Array.from(new Set(input.body.wallets.map(normalizeAddress)));

  const userWallets = await AuthService.getUserWallets(input.userId);
  const allowedWallets = new Set(
    userWallets.map((wallet) => normalizeAddress(wallet.walletAddress)),
  );

  for (const wallet of wallets) {
    if (!allowedWallets.has(wallet)) {
      return {
        ok: false,
        statusCode: 403,
        payload: { error: "walletAddress does not belong to the current user" },
      };
    }
  }

  const includeMagicProxy = Boolean(input.body.includeMagicProxy);
  const refresh = input.body.refresh === true;

  const results: Record<string, unknown> = {};
  for (const wallet of wallets) {
    try {
      const credsInfo = await AuthService.getVenueCredentialsInfo(
        input.userId,
        "polymarket",
        wallet,
      );
      results[wallet] = await derivePolymarketFunders({
        signer: wallet,
        storedFunder: credsInfo?.funderAddress ?? null,
        includeMagicProxy,
        bypassCodeCache: refresh,
      });
    } catch {
      results[wallet] = {
        error: "Funder derive failed",
      };
    }
  }

  return {
    ok: true,
    payload: {
      ok: true,
      results,
    },
  };
}

export async function buildPolymarketRedemptionPlanRoute(input: {
  log?: PolymarketRouteLogger | null;
  pool: ApiTradingApplicationServiceInput["pool"];
  query: PolymarketRedemptionPlanQuery;
  signer: string;
  userId: string;
}): Promise<PolymarketRouteOperationResult> {
  if (
    !(await venueLifecycleAllowsTradingAction(
      input.pool,
      "polymarket",
      "REDEEM",
    ))
  ) {
    return {
      ok: false,
      statusCode: 409,
      payload: { error: "Polymarket redemption is temporarily disabled" },
    };
  }
  if (!input.signer.startsWith("0x")) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Polymarket redemption requires an EVM wallet address",
      },
    };
  }

  try {
    const credsInfo = await AuthService.getVenueCredentialsInfo(
      input.userId,
      "polymarket",
      input.signer,
    );
    const funder =
      input.query.funderAddress ?? credsInfo?.funderAddress ?? input.signer;
    // Compatibility clients without a ledger retain the CTF path. V2 must
    // select its ledger explicitly; only durable/canonical backend bindings
    // may supply its Router condition and outcome, never client market hints.
    const assetContext =
      input.query.positionContract &&
      input.query.positionContract.toLowerCase() !==
        POLYMARKET_PROTOCOL_CONTRACTS.conditionalTokens.toLowerCase()
        ? await resolvePolymarketAssetContext(
            input.pool,
            input.query.tokenId,
            await fetchPolymarketMarketInfo(input.pool, {
              tokenId: input.query.tokenId,
            }),
            undefined,
            input.query.positionContract,
          )
        : null;
    const plan = await buildPolymarketRedemptionPlan({
      assetContext,
      positionSize: input.query.positionSize,
      rpcUrl: env.polygonRpcUrl,
      timeoutMs: env.polygonRpcTimeoutMs,
      funder,
      conditionalTokensAddress: env.polymarketConditionalTokensAddress,
      collateralTokenAddress: env.polymarketUsdcAddress,
      legacyCollateralTokenAddress: env.polymarketUsdceAddress,
      negRiskAdapterAddress: env.polymarketNegRiskAdapterAddress ?? null,
      ctfCollateralAdapterAddress:
        env.polymarketCtfCollateralAdapterAddress ?? null,
      negRiskCollateralAdapterAddress:
        env.polymarketNegRiskCollateralAdapterAddress ?? null,
      executionKind: "external_adapter",
      outcome: input.query.outcome,
      positionTokenId: input.query.tokenId,
      conditionId: input.query.conditionId ?? null,
      questionId: input.query.questionId ?? null,
      negRiskParentConditionId: input.query.negRiskParentConditionId ?? null,
      negRiskRequestId: input.query.negRiskRequestId ?? null,
      isNegRisk: input.query.negRisk === true,
    });

    return {
      ok: true,
      payload: plan,
    };
  } catch (error) {
    input.log?.error?.(
      {
        error,
        userId: input.userId,
        signer: input.signer,
        tokenId: input.query.tokenId,
        outcome: input.query.outcome,
      },
      "Failed to build Polymarket redemption plan",
    );
    return {
      ok: false,
      statusCode: 502,
      payload: { error: "Failed to prepare Polymarket redemption" },
    };
  }
}

export async function prepareEmbeddedPolymarketOrderSignatureRoute(input: {
  body: PolymarketEmbeddedSignOrderPrepareBody;
  signer: string;
  user: User;
}): Promise<PolymarketRouteOperationResult> {
  try {
    const market = await fetchPolymarketMarketInfo(pool, {
      tokenId: String(input.body.order.tokenId),
    });
    const assetContext = await resolvePolymarketOrderAssetContext(
      pool,
      String(input.body.order.tokenId),
      market,
      input.body,
    );
    const context = await resolveEmbeddedPolymarketWalletContext({
      user: input.user,
      signer: input.signer,
    });
    const authorizationRequest = buildEmbeddedPolymarketOrderRequest({
      context,
      payload: input.body.order,
      exchangeAddress: input.body.exchangeAddress,
      orderDomainVersion: assetContext?.orderDomainVersion,
    });
    return {
      ok: true,
      payload: { ok: true, request: authorizationRequest },
    };
  } catch (error) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error:
          error instanceof Error
            ? error.message
            : "Failed to prepare order signature",
      },
    };
  }
}

export async function executeEmbeddedPolymarketOrderSignatureRoute(input: {
  body: PolymarketEmbeddedSignOrderBody;
  signer: string;
  user: User;
}): Promise<PolymarketRouteOperationResult> {
  try {
    const market = await fetchPolymarketMarketInfo(pool, {
      tokenId: String(input.body.order.tokenId),
    });
    const assetContext = await resolvePolymarketOrderAssetContext(
      pool,
      String(input.body.order.tokenId),
      market,
      input.body,
    );
    const context = await resolveEmbeddedPolymarketWalletContext({
      user: input.user,
      signer: input.signer,
    });
    const authorizationRequest = buildEmbeddedPolymarketOrderRequest({
      context,
      payload: input.body.order,
      exchangeAddress: input.body.exchangeAddress,
      orderDomainVersion: assetContext?.orderDomainVersion,
    });
    const signature = await executeEmbeddedPolymarketOrderRequest({
      request: authorizationRequest,
      authorizationSignature: input.body.authorizationSignature,
    });
    return {
      ok: true,
      payload: { ok: true, signature },
    };
  } catch (error) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: error instanceof Error ? error.message : "Failed to sign order",
      },
    };
  }
}

export async function prepareEmbeddedPolymarketTypedDataSignatureRoute(input: {
  body: PolymarketEmbeddedSignTypedDataPrepareBody;
  signer: string;
  user: User;
}): Promise<PolymarketRouteOperationResult> {
  try {
    const context = await resolveEmbeddedPolymarketWalletContext({
      user: input.user,
      signer: input.signer,
    });
    const authorizationRequest = buildEmbeddedPolymarketTypedDataRequest({
      context,
      typedData: input.body.typedData,
      id: input.body.id,
      label: input.body.label,
      depositWalletBatchPurpose: input.body.depositWalletBatchPurpose,
    });
    return {
      ok: true,
      payload: { ok: true, request: authorizationRequest },
    };
  } catch (error) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error:
          error instanceof Error
            ? error.message
            : "Failed to prepare typed-data signature",
      },
    };
  }
}

export async function executeEmbeddedPolymarketTypedDataSignatureRoute(input: {
  body: PolymarketEmbeddedSignTypedDataBody;
  signer: string;
  user: User;
}): Promise<PolymarketRouteOperationResult> {
  try {
    const context = await resolveEmbeddedPolymarketWalletContext({
      user: input.user,
      signer: input.signer,
    });
    const authorizationRequest = buildEmbeddedPolymarketTypedDataRequest({
      context,
      typedData: input.body.typedData,
      id: input.body.id,
      label: input.body.label,
      depositWalletBatchPurpose: input.body.depositWalletBatchPurpose,
    });
    const signature = await executeEmbeddedPolymarketTypedDataRequest({
      request: authorizationRequest,
      authorizationSignature: input.body.authorizationSignature,
    });
    return {
      ok: true,
      payload: { ok: true, signature },
    };
  } catch (error) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error:
          error instanceof Error ? error.message : "Failed to sign typed data",
      },
    };
  }
}

export async function computePolymarketOrderHashRoute(input: {
  body: PolymarketOrderHashBody;
  log?: PolymarketRouteLogger | null;
  signer: string;
  userId: string;
}): Promise<PolymarketRouteOperationResult> {
  const signer = input.signer;
  if (!signer.startsWith("0x")) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Polymarket order hash requires an EVM wallet address",
      },
    };
  }

  const body = input.body;
  const order = body.order;
  const orderTokenId = typeof order.tokenId === "string" ? order.tokenId : "";
  if (orderTokenId) {
    void markHotTokens({ tokenIds: [orderTokenId], venue: "polymarket" });
    void requestPriceRefreshForTokens({
      tokenIds: [orderTokenId],
      venue: "polymarket",
    });
  }
  const credsInfo = await AuthService.getVenueCredentialsInfo(
    input.userId,
    "polymarket",
    signer,
  );
  const funder = credsInfo?.funderAddress ?? signer;
  const walletValidation = validatePolymarketOrderWallets({
    order,
    selectedSigner: signer,
    configuredFunder: funder,
  });
  if (!walletValidation.ok) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: walletValidation.error },
    };
  }

  const side = normalizeOrderSide(order.side);
  if (!side) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: "Order side must be BUY/SELL (or 0/1)" },
    };
  }

  const normalizedForHash = normalizeOrderForHash(order, side);
  if (!normalizedForHash) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: "Order payload is missing required hash fields" },
    };
  }

  try {
    const market = await fetchPolymarketMarketInfo(pool, {
      tokenId: normalizedForHash.tokenId,
    });
    const assetContext = await resolvePolymarketOrderAssetContext(
      pool,
      normalizedForHash.tokenId,
      market,
      body,
    );
    const exchangeAddress =
      assetContext?.exchangeAddress ??
      body.exchangeAddress ??
      exchangeAddressForNegRisk(body.negRisk ?? null) ??
      env.polymarketExchangeAddress;
    const orderHash = computePolymarketOrderHashV2({
      exchangeAddress,
      order: normalizedForHash,
      orderDomainVersion: assetContext?.orderDomainVersion,
    });

    return {
      ok: true,
      payload: {
        ok: true,
        orderHash,
        exchangeAddress,
        ...(assetContext ? { assetContext } : {}),
      },
    };
  } catch (error) {
    if (error instanceof PolymarketAssetContextError)
      return {
        ok: false,
        statusCode: 409,
        payload: {
          error:
            "Polymarket asset identity changed or is unavailable. Refresh before signing.",
          code: error.code,
        },
      };
    input.log?.error?.(
      { err: error, userId: input.userId, signer },
      "Failed to compute Polymarket order hash",
    );
    return {
      ok: false,
      statusCode: 502,
      payload: { error: "Polymarket order hash failed" },
    };
  }
}

async function emptyPolymarketFokFunds(
  pool: Pool,
  tokenId: string,
  funder: string,
  requested?: PolymarketAssetContext,
) {
  // Collateral is fungible, but a fresh Review still belongs to the original
  // position ledger. Zero needs no venue book or further on-chain reads.
  const assetContext = requested
    ? await resolvePolymarketAssetContext(
        pool,
        tokenId,
        await fetchPolymarketMarketInfo(pool, { tokenId }),
        requested,
      )
    : null;
  return {
    ...polymarketMaxSpendUnavailable(
      "no_executable_funds",
      "No executable Polymarket funds are available.",
    ),
    funderAddress: funder,
    ...(assetContext ? { assetContext } : {}),
  };
}

export async function computePolymarketMaxSpendRoute(input: {
  body: PolymarketMaxSpendBody;
  log?: PolymarketRouteLogger | null;
  pool: ApiTradingApplicationServiceInput["pool"];
  signer: string;
  userId: string;
}): Promise<PolymarketRouteOperationResult> {
  if (
    !(await venueLifecycleAllowsTradingAction(input.pool, "polymarket", "BUY"))
  ) {
    return {
      ok: false,
      statusCode: 409,
      payload: { error: "Polymarket buys are temporarily disabled" },
    };
  }
  const signer = input.signer;
  if (!signer.startsWith("0x")) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: "Polymarket max spend requires an EVM wallet address" },
    };
  }

  const body = input.body;
  const tokenId = body.tokenId.trim();
  void markHotTokens({ tokenIds: [tokenId], venue: "polymarket" });
  void requestPriceRefreshForTokens({
    tokenIds: [tokenId],
    venue: "polymarket",
  });
  const orderType = body.orderType ?? "FOK";
  const amountType = body.amountType ?? "usd";
  const limitOrderType =
    orderType === "GTC" || orderType === "GTD" ? orderType : undefined;
  const supportedLimit =
    limitOrderType != null &&
    amountType === "shares" &&
    body.fundingScope === "account" &&
    body.limitPrice != null &&
    Number.isFinite(body.limitPrice) &&
    body.limitPrice > 0 &&
    body.limitPrice < 1;
  if (!supportedLimit && (orderType !== "FOK" || amountType !== "usd")) {
    return {
      ok: true,
      payload: polymarketMaxSpendUnavailable(
        "unsupported_order_type",
        "Max spend requires a market BUY or an account-scoped limit BUY with a valid limit price.",
      ),
    };
  }

  const creds = await AuthService.getVenueCredentials(
    input.userId,
    "polymarket",
    signer,
  );
  if (!creds?.apiKey || !creds.apiSecret || !creds.apiPassphrase) {
    return {
      ok: true,
      payload: polymarketMaxSpendUnavailable(
        "missing_credentials",
        "Polymarket credentials not found.",
      ),
    };
  }

  const requestedFunder = body.funderAddress ?? creds.funderAddress ?? null;
  const funder = toChecksumAddress(requestedFunder);
  if (!funder || funder === toChecksumAddress(signer)) {
    return {
      ok: true,
      payload: polymarketMaxSpendUnavailable(
        "unsupported_wallet",
        "Polymarket max spend requires a configured executable funder.",
      ),
    };
  }

  let funderExecutionKind: PolymarketFunderExecutionKind = null;
  try {
    const funderDerivation = await derivePolymarketFunders({
      signer,
      storedFunder: funder,
      includeMagicProxy: true,
      bypassCodeCache: false,
    });
    const candidate = findPolymarketFunderCandidateByAddress(
      funderDerivation.candidates,
      funder,
    );
    funderExecutionKind =
      resolvePolymarketFunderExecutionKindForMaxSpend(candidate);
    if (
      !candidate ||
      candidate.deployed !== true ||
      (funderExecutionKind !== "deposit_wallet" &&
        funderExecutionKind !== "safe")
    ) {
      return {
        ok: true,
        payload: polymarketMaxSpendUnavailable(
          "unsupported_wallet",
          "Configured Polymarket funder cannot execute backend-supported orders.",
        ),
      };
    }
  } catch (error) {
    input.log?.warn?.(
      { error, userId: input.userId, signer, funder },
      "Failed to resolve Polymarket max-spend funder",
    );
    return {
      ok: true,
      payload: polymarketMaxSpendUnavailable(
        "unsupported_wallet",
        "Configured Polymarket funder could not be validated.",
      ),
    };
  }

  let funds: Awaited<ReturnType<typeof resolvePolymarketMaxSpendFunds>>;
  try {
    funds = await resolvePolymarketMaxSpendFunds({
      userId: input.userId,
      signer,
      funder,
      funderExecutionKind,
      pool: input.pool,
      creds: {
        apiKey: creds.apiKey,
        apiSecret: creds.apiSecret,
        apiPassphrase: creds.apiPassphrase,
      },
    });
  } catch (error) {
    if (
      error instanceof PolymarketMaxSpendLiveOrderLocksError &&
      (await invalidatePolymarketCredentialsForInvalidApiKey({
        userId: input.userId,
        signer,
        endpoint: "max-spend/open-orders",
        upstream: error.upstream,
        log: input.log,
      }))
    ) {
      return {
        ok: false,
        statusCode: 401,
        payload: polymarketCredentialsInvalidPayload(error.upstream),
      };
    }
    input.log?.warn?.(
      { error, userId: input.userId, signer, funder },
      "Failed to resolve Polymarket max-spend balances",
    );
    return {
      ok: true,
      payload: polymarketMaxSpendUnavailable(
        "balance_unavailable",
        "Polymarket balances are unavailable.",
      ),
    };
  }

  if (body.fundingScope === "account") {
    return {
      ok: true,
      payload: await computePolymarketAccountMaxSpend({
        // Market Max must pass the same funding check as a subsequent Buy.
        // Keep the existing fast estimate for iterative limit-price editing.
        amountEstimateOnly: supportedLimit && body.verifyFunding !== true,
        ...(supportedLimit
          ? { orderType: limitOrderType, limitPrice: body.limitPrice }
          : {}),
        connectedExternalWalletRefs: body.connectedExternalWalletRefs,
        funder,
        funds,
        log: input.log,
        pool: input.pool,
        signer,
        slippageBps: body.slippageBps ?? null,
        tokenId,
        userId: input.userId,
      }),
    };
  }

  try {
    if (funds.executableFundsRaw <= 0n) {
      return {
        ok: true,
        payload: await emptyPolymarketFokFunds(
          input.pool,
          tokenId,
          funder,
          body.assetContext,
        ),
      };
    }
    const maxSpend = await findMaxPolymarketMarketBuyUsdForFunds(input.pool, {
      tokenId,
      assetContext: body.assetContext,
      executableFundsRaw: funds.executableFundsRaw,
      slippageBps: body.slippageBps ?? undefined,
      logWarn: ({ error, tokenId: warningTokenId, conditionId }) =>
        input.log?.warn?.(
          { error, tokenId: warningTokenId, conditionId },
          "Failed to fetch Polymarket CLOB fee curve; using local fee fallback",
        ),
    });

    if (!maxSpend.ok) {
      return {
        ok: true,
        payload: polymarketMaxSpendUnavailable(
          maxSpend.reason,
          maxSpend.reason === "no_liquidity"
            ? "No executable Polymarket liquidity is available for the max spend amount."
            : "Executable funds are below the minimum Polymarket order amount.",
        ),
      };
    }

    const quote = maxSpend.quote;
    return {
      ok: true,
      payload: {
        ok: true,
        reason: "ok",
        tokenId,
        side: "BUY",
        orderType: "FOK",
        amountType: "usd",
        maxAmountUsd: Number(maxSpend.maxAmountUsdRaw) / 1_000_000,
        funderAddress: funder,
        ...(quote.assetContext ? { assetContext: quote.assetContext } : {}),
        maxAmountUsdRaw: maxSpend.maxAmountUsdRaw,
        totalRequiredUsdcRaw: quote.totalRequiredUsdcRaw ?? "0",
        totalFeeEstimateRaw: quote.totalFeeEstimateRaw,
        platformFeeEstimateRaw: quote.platformFeeEstimateRaw,
        builderFeeEstimateRaw: quote.builderFeeEstimateRaw,
        makerAmount: quote.makerAmount,
        takerAmount: quote.takerAmount,
        price: quote.price,
        size: quote.size,
        amountUsdUsed: quote.amountUsdUsed,
        bestBid: quote.bestBid,
        bestAsk: quote.bestAsk,
        slippageBps: quote.slippageBps,
        executableFundsRaw: funds.executableFundsRaw.toString(),
        funderPusdRaw: funds.funderPusdRaw.toString(),
        funderPusdAvailableRaw: funds.funderPusdAvailableRaw.toString(),
        funderLockedRaw: funds.funderLockedRaw.toString(),
        signerLockedRaw: funds.signerLockedRaw.toString(),
        signerPusdTopUpRaw: funds.signerPusdTopUpRaw.toString(),
        signerUsdceTopUpRaw: funds.signerUsdceTopUpRaw.toString(),
        usesSignerTopUp: funds.usesSignerTopUp,
      },
    };
  } catch (error) {
    if (error instanceof PolymarketAssetContextError) {
      return {
        ok: false,
        statusCode: 409,
        payload: { error: error.message, code: error.code },
      };
    }
    if (error instanceof PolymarketQuoteError) {
      if (error.statusCode === 409 && body.assetContext) {
        return {
          ok: false,
          statusCode: 409,
          payload: { error: error.publicMessage, code: error.reason },
        };
      }
      if (error.reason === "missing_top_of_book") {
        return {
          ok: true,
          payload: polymarketMaxSpendUnavailable(
            "no_liquidity",
            "No executable Polymarket liquidity is available.",
          ),
        };
      }
      if (error.reason === "amount_too_small") {
        return {
          ok: true,
          payload: polymarketMaxSpendUnavailable(
            "below_min_order",
            "Executable funds are below the minimum Polymarket order amount.",
          ),
        };
      }
      return {
        ok: true,
        payload: polymarketMaxSpendUnavailable(
          "quote_unavailable",
          error.publicMessage,
        ),
      };
    }
    input.log?.error?.(
      { error, userId: input.userId, signer, body },
      "Failed to compute Polymarket max spend",
    );
    return {
      ok: true,
      payload: polymarketMaxSpendUnavailable(
        "quote_unavailable",
        "Polymarket max spend quote is unavailable.",
      ),
    };
  }
}

export async function fetchPolymarketAccountRoute(input: {
  credentialsInfo?: VenueCredentials | VenueCredentialsInfo | null;
  log?: PolymarketRouteLogger | null;
  query: PolymarketAccountQuery;
  signer: string;
  userId: string;
}): Promise<PolymarketRouteOperationResult> {
  const signer = input.signer;
  if (!signer.startsWith("0x")) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Polymarket account snapshot requires an EVM wallet address",
      },
    };
  }

  const credsInfo =
    input.credentialsInfo === undefined
      ? await AuthService.getVenueCredentialsInfo(
          input.userId,
          "polymarket",
          signer,
        )
      : input.credentialsInfo;
  const requestedFunder = input.query.funderAddress;
  const funder = requestedFunder ?? credsInfo?.funderAddress ?? signer;
  const funderSource = requestedFunder
    ? "query"
    : credsInfo?.funderAddress
      ? "credentials"
      : "signer";
  const credentialsUpdatedAtValue =
    credsInfo?.updatedAt instanceof Date
      ? credsInfo.updatedAt.toISOString()
      : (credsInfo?.updatedAt ?? null);
  const credentialsKey = credsInfo
    ? `${credsInfo.id}|${credentialsUpdatedAtValue ?? "none"}`
    : "none";
  const funderUpdatedAtValue =
    credsInfo?.funderUpdatedAt instanceof Date
      ? credsInfo.funderUpdatedAt.toISOString()
      : (credsInfo?.funderUpdatedAt ?? null);
  const refresh = input.query.refresh === true;
  const cacheEnabled = !refresh && env.polymarketAccountCacheTtlMs > 0;
  const cacheKey = buildPolymarketAccountCacheKey({
    userId: input.userId,
    signer,
    funder,
    credentialsKey,
    funderUpdatedAt: funderUpdatedAtValue,
  });

  try {
    if (cacheEnabled) {
      const cached = readPolymarketAccountCache(cacheKey);
      if (cached) {
        return { ok: true, payload: cached };
      }
      const inflight = polymarketAccountInflight.get(cacheKey);
      if (inflight) {
        return { ok: true, payload: await inflight };
      }
    }

    const negRiskAdapterAddress =
      env.polymarketNegRiskAdapterAddress?.trim() || "";
    const ctfCollateralAdapterAddress =
      env.polymarketCtfCollateralAdapterAddress?.trim() || "";
    const negRiskCollateralAdapterAddress =
      env.polymarketNegRiskCollateralAdapterAddress?.trim() || "";
    const funderDistinctFromSigner =
      toChecksumAddress(funder) !== toChecksumAddress(signer);
    const computePromise = (async (): Promise<PolymarketAccountPayload> => {
      const [code, snapshot] = await Promise.all([
        fetchEvmCode({
          rpcUrl: env.polygonRpcUrl,
          timeoutMs: env.polygonRpcTimeoutMs,
          address: funder,
          bypassCache: refresh,
        }),
        fetchPolymarketOnchainSnapshot({
          rpcUrl: env.polygonRpcUrl,
          timeoutMs: env.polygonRpcTimeoutMs,
          signer,
          funder,
          includeSignerUsdc: funderDistinctFromSigner,
          includeFeeCollectorNonce: false,
          negRiskAdapterAddress,
          ctfCollateralAdapterAddress,
          negRiskCollateralAdapterAddress,
          feeCollectorAddress: null,
          fundingRouterAddress: env.polymarketFundingRouterAddress || null,
          forceFresh: refresh,
          includeProtocolV2: true,
        }),
      ]);

      const pusdBalance = snapshot.pusdBalance;
      const usdceBalance = snapshot.usdceBalance;
      const nativeUsdcBalance = snapshot.nativeUsdcBalance;
      const signerPusdBalance =
        snapshot.signerPusdBalance ?? snapshot.pusdBalance;
      const signerUsdceBalance =
        snapshot.signerUsdceBalance ?? snapshot.usdceBalance;
      const signerNativeUsdcBalance =
        snapshot.signerNativeUsdcBalance ?? snapshot.nativeUsdcBalance;
      const allowanceExchange = snapshot.allowanceExchange;
      const allowanceNegRisk = snapshot.allowanceNegRisk;
      const okExchange = snapshot.okExchange;
      const okNegRisk = snapshot.okNegRisk;
      const okNegRiskAdapter = snapshot.okNegRiskAdapter;
      const okCtfCollateralAdapter = snapshot.okCtfCollateralAdapter;
      const okNegRiskCollateralAdapter = snapshot.okNegRiskCollateralAdapter;
      const allowanceNegRiskAdapter = snapshot.allowanceNegRiskAdapter;

      const isContract = typeof code === "string" && code.length > 2;
      const pusdStatus = {
        tokenAddress: env.polymarketUsdcAddress,
        decimals: 6,
        balance: ethers.formatUnits(pusdBalance, 6),
        balanceRaw: pusdBalance.toString(),
        allowance: {
          exchange: {
            spender: env.polymarketExchangeAddress,
            allowance: ethers.formatUnits(allowanceExchange, 6),
            allowanceRaw: allowanceExchange.toString(),
          },
          negRiskExchange: {
            spender: env.polymarketNegRiskExchangeAddress,
            allowance: ethers.formatUnits(allowanceNegRisk, 6),
            allowanceRaw: allowanceNegRisk.toString(),
          },
          ...(negRiskAdapterAddress
            ? {
                negRiskAdapter: {
                  spender: negRiskAdapterAddress,
                  allowance: ethers.formatUnits(
                    allowanceNegRiskAdapter ?? 0n,
                    6,
                  ),
                  allowanceRaw: (allowanceNegRiskAdapter ?? 0n).toString(),
                },
              }
            : {}),
        },
      };

      return {
        ok: true,
        venue: "polymarket",
        chainId: 137,
        signer,
        funder,
        funderSource,
        funderUpdatedAt: credsInfo?.funderUpdatedAt ?? null,
        funderIsContract: isContract,
        protocolV2: snapshot.protocolV2
          ? {
              positionContract: POLYMARKET_PROTOCOL_CONTRACTS.positionManager,
              exchangeAddress: POLYMARKET_PROTOCOL_CONTRACTS.exchangeV3,
              routerAddress: POLYMARKET_PROTOCOL_CONTRACTS.router,
              allowanceRaw:
                snapshot.protocolV2.allowanceExchange?.toString() ?? null,
              exchangeApproved: snapshot.protocolV2.okExchange,
              routerApproved: snapshot.protocolV2.okRouter,
            }
          : null,
        negRiskAdapterAddress: negRiskAdapterAddress || null,
        ctfCollateralAdapterAddress: ctfCollateralAdapterAddress || null,
        negRiskCollateralAdapterAddress:
          negRiskCollateralAdapterAddress || null,
        pusd: pusdStatus,
        usdc: pusdStatus,
        nativeUsdc: {
          tokenAddress: POLYGON_NATIVE_USDC_ADDRESS,
          decimals: 6,
          balance: ethers.formatUnits(nativeUsdcBalance, 6),
          balanceRaw: nativeUsdcBalance.toString(),
        },
        usdce: {
          tokenAddress: env.polymarketUsdceAddress,
          decimals: 6,
          balance: ethers.formatUnits(usdceBalance, 6),
          balanceRaw: usdceBalance.toString(),
        },
        signerPusd: {
          tokenAddress: env.polymarketUsdcAddress,
          decimals: 6,
          balance: ethers.formatUnits(signerPusdBalance, 6),
          balanceRaw: signerPusdBalance.toString(),
        },
        signerUsdc: {
          tokenAddress: env.polymarketUsdcAddress,
          decimals: 6,
          balance: ethers.formatUnits(signerPusdBalance, 6),
          balanceRaw: signerPusdBalance.toString(),
        },
        signerUsdce: {
          tokenAddress: env.polymarketUsdceAddress,
          decimals: 6,
          balance: ethers.formatUnits(signerUsdceBalance, 6),
          balanceRaw: signerUsdceBalance.toString(),
        },
        signerNativeUsdc: {
          tokenAddress: POLYGON_NATIVE_USDC_ADDRESS,
          decimals: 6,
          balance: ethers.formatUnits(signerNativeUsdcBalance, 6),
          balanceRaw: signerNativeUsdcBalance.toString(),
        },
        fundingRouter: env.polymarketFundingRouterAddress
          ? {
              address: env.polymarketFundingRouterAddress,
              nonce: snapshot.fundingRouterNonce?.toString() ?? null,
              pUsdAllowanceRaw:
                snapshot.fundingRouterPusdAllowance?.toString() ?? null,
              usdceAllowanceRaw:
                snapshot.fundingRouterUsdceAllowance?.toString() ?? null,
            }
          : null,
        conditionalTokens: {
          contractAddress: env.polymarketConditionalTokensAddress,
          isApprovedForAll: {
            exchange: okExchange,
            negRiskExchange: okNegRisk,
            ...(negRiskAdapterAddress
              ? { negRiskAdapter: okNegRiskAdapter }
              : {}),
            ...(ctfCollateralAdapterAddress
              ? { ctfCollateralAdapter: okCtfCollateralAdapter }
              : {}),
            ...(negRiskCollateralAdapterAddress
              ? { negRiskCollateralAdapter: okNegRiskCollateralAdapter }
              : {}),
          },
          operatorApprovals: snapshot.operatorApprovals,
        },
        hasCredentials: Boolean(credsInfo),
      };
    })();

    if (cacheEnabled) {
      polymarketAccountInflight.set(cacheKey, computePromise);
    }
    try {
      const payload = await computePromise;
      if (cacheEnabled) {
        writePolymarketAccountCache(cacheKey, payload);
      }
      return { ok: true, payload };
    } finally {
      polymarketAccountInflight.delete(cacheKey);
    }
  } catch (error) {
    input.log?.error?.(
      { err: error, userId: input.userId, signer, funder },
      "Failed to fetch Polymarket account snapshot",
    );
    return {
      ok: false,
      statusCode: 502,
      payload: { error: "Failed to fetch Polymarket account snapshot" },
    };
  }
}

export async function syncPolymarketOrdersRoute(input: {
  authWalletAddress?: string | null;
  body: PolymarketOrdersSyncBody;
  log: PolymarketSyncLogger;
  userId: string;
}): Promise<PolymarketRouteOperationResult> {
  const body = input.body ?? {};
  const requestedOrderIds = normalizePolymarketOrdersSyncOrderIds(
    body.orderIds,
  );
  const targetWalletAddress = body.targetWalletAddress ?? null;
  const signerResolution = await resolvePolymarketOrdersSyncSignerCandidates({
    userId: input.userId,
    authWalletAddress: input.authWalletAddress,
    orderIds: requestedOrderIds,
    targetWalletAddress,
  });
  const signerCandidates = signerResolution.signers;

  if (
    signerCandidates.length === 0 &&
    signerResolution.authFallbackSigner == null
  ) {
    return {
      ok: true,
      payload: {
        ok: true,
        venue: "polymarket",
        walletAddress: input.authWalletAddress ?? targetWalletAddress,
        skipped: true,
        reason: "missing_credentials",
        targetedAuthFallback: false,
        ...emptyPolymarketOrdersSyncStats(),
      },
    };
  }

  let usedCredentials = false;
  let targetedAuthFallback = false;
  let aggregate = emptyPolymarketOrdersSyncStats();
  const syncedSigners: string[] = [];

  for (const signer of signerCandidates) {
    const creds = await AuthService.getVenueCredentials(
      input.userId,
      "polymarket",
      signer,
    );
    if (!creds?.apiKey || !creds.apiSecret || !creds.apiPassphrase) {
      continue;
    }
    usedCredentials = true;

    const result = await syncPolymarketOrdersForSigner({
      userId: input.userId,
      signer,
      creds: {
        apiKey: creds.apiKey,
        apiSecret: creds.apiSecret,
        apiPassphrase: creds.apiPassphrase,
        funderAddress: creds.funderAddress ?? null,
      },
      authWalletAddress: input.authWalletAddress,
      requestedOrderIds,
      targetWalletAddress,
      log: input.log,
    });
    if (!result.ok) {
      if (result.kind === "credentials_invalid") {
        return {
          ok: false,
          statusCode: 401,
          payload: polymarketCredentialsInvalidPayload({
            status: result.status,
            payload: result.payload,
          }),
        };
      }
      return {
        ok: false,
        statusCode: 502,
        payload: {
          error: "Polymarket orders sync failed",
          status: result.status,
          tried: result.tried,
          payload: result.payload,
        },
      };
    }

    syncedSigners.push(result.signer);
    aggregate = mergePolymarketOrdersSyncStats(aggregate, result.stats);
  }

  const fallbackSigner = signerResolution.authFallbackSigner;
  if (
    !usedCredentials &&
    fallbackSigner &&
    !signerCandidates.some(
      (signer) => signer.toLowerCase() === fallbackSigner.toLowerCase(),
    )
  ) {
    const creds = await AuthService.getVenueCredentials(
      input.userId,
      "polymarket",
      fallbackSigner,
    );
    if (creds?.apiKey && creds.apiSecret && creds.apiPassphrase) {
      usedCredentials = true;
      targetedAuthFallback = true;
      const result = await syncPolymarketOrdersForSigner({
        userId: input.userId,
        signer: fallbackSigner,
        creds: {
          apiKey: creds.apiKey,
          apiSecret: creds.apiSecret,
          apiPassphrase: creds.apiPassphrase,
          funderAddress: creds.funderAddress ?? null,
        },
        authWalletAddress: input.authWalletAddress,
        requestedOrderIds,
        targetWalletAddress,
        log: input.log,
      });
      if (!result.ok) {
        if (result.kind === "credentials_invalid") {
          return {
            ok: false,
            statusCode: 401,
            payload: polymarketCredentialsInvalidPayload({
              status: result.status,
              payload: result.payload,
            }),
          };
        }
        return {
          ok: false,
          statusCode: 502,
          payload: {
            error: "Polymarket orders sync failed",
            status: result.status,
            tried: result.tried,
            payload: result.payload,
          },
        };
      }
      syncedSigners.push(result.signer);
      aggregate = mergePolymarketOrdersSyncStats(aggregate, result.stats);
    }
  }

  if (!usedCredentials) {
    return {
      ok: true,
      payload: {
        ok: true,
        venue: "polymarket",
        walletAddress: input.authWalletAddress ?? targetWalletAddress,
        skipped: true,
        reason: "missing_credentials",
        targetedAuthFallback,
        ...emptyPolymarketOrdersSyncStats(),
      },
    };
  }

  return {
    ok: true,
    payload: {
      ok: true,
      venue: "polymarket",
      walletAddress: syncedSigners[0] ?? input.authWalletAddress,
      syncedSigners,
      targetedAuthFallback,
      ...aggregate,
    },
  };
}

export async function fetchPolymarketOpenOrdersRoute(input: {
  log?: PolymarketRouteLogger | null;
  query: PolymarketOpenOrdersQuery;
  signer: string;
  userId: string;
}): Promise<PolymarketRouteOperationResult> {
  const signer = input.signer;
  if (!signer.startsWith("0x")) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Polymarket open orders require an EVM wallet address",
      },
    };
  }

  const creds = await AuthService.getVenueCredentials(
    input.userId,
    "polymarket",
    signer,
  );
  if (!creds?.apiKey || !creds.apiSecret || !creds.apiPassphrase) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: "Polymarket credentials not found (connect first)" },
    };
  }

  const params = new URLSearchParams();
  const assetId = input.query.assetId ?? input.query.asset_id;
  if (assetId) params.set("asset_id", assetId);
  if (input.query.market) params.set("market", input.query.market);
  if (input.query.id) params.set("id", input.query.id);

  const requestPath = params.toString().length
    ? `/data/orders?${params.toString()}`
    : "/data/orders";

  const upstream = await polymarketL2Request({
    baseUrl: env.polymarketClobBase,
    timeoutMs: 10_000,
    address: signer,
    creds: {
      apiKey: creds.apiKey,
      apiSecret: creds.apiSecret,
      apiPassphrase: creds.apiPassphrase,
    },
    method: "GET",
    requestPath,
  });

  if (!upstream.ok) {
    if (
      await invalidatePolymarketCredentialsForInvalidApiKey({
        userId: input.userId,
        signer,
        endpoint: "orders/open",
        upstream,
        log: input.log,
      })
    ) {
      return {
        ok: false,
        statusCode: 401,
        payload: polymarketCredentialsInvalidPayload(upstream),
      };
    }

    return {
      ok: false,
      statusCode: 502,
      payload: {
        error: "Polymarket open orders failed",
        status: upstream.status,
        payload: upstream.payload,
      },
    };
  }

  const orders = extractOrderArray(upstream.payload);
  return {
    ok: true,
    payload: {
      ok: true,
      venue: "polymarket",
      count: orders.length,
      orders,
    },
  };
}

export async function syncPolymarketBalanceAllowanceRoute(input: {
  body: PolymarketBalanceAllowanceSyncBody;
  log?: PolymarketRouteLogger | null;
  signer: string;
  userId: string;
}): Promise<PolymarketRouteOperationResult> {
  const signer = input.signer;
  if (!signer.startsWith("0x")) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Polymarket balance sync requires an EVM wallet address",
      },
    };
  }

  if (input.body.assetType !== "COLLATERAL" && input.body.tokenId) {
    try {
      const market = await fetchPolymarketMarketInfo(pool, {
        tokenId: input.body.tokenId,
      });
      const assetContext = await resolvePolymarketOrderAssetContext(
        pool,
        input.body.tokenId,
        market,
        input.body,
      );
      if (
        input.body.assetType !==
        (assetContext?.conditionalAssetType ?? "CONDITIONAL")
      )
        throw new PolymarketAssetContextError(
          "Polymarket balance cache does not match the asset ledger. Refresh before signing.",
        );
    } catch (error) {
      if (error instanceof PolymarketAssetContextError)
        return {
          ok: false,
          statusCode: 409,
          payload: {
            error:
              "Polymarket asset identity changed or is unavailable. Refresh before signing.",
            code: error.code,
          },
        };
      throw error;
    }
  }
  const creds = await AuthService.getVenueCredentials(
    input.userId,
    "polymarket",
    signer,
  );
  if (!creds?.apiKey || !creds.apiSecret || !creds.apiPassphrase) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: "Polymarket credentials not found (connect first)" },
    };
  }

  const params = new URLSearchParams({
    asset_type: input.body.assetType,
  });
  if (input.body.signatureType != null) {
    params.set("signature_type", input.body.signatureType.toString());
  }
  if (input.body.tokenId) {
    params.set("token_id", input.body.tokenId);
  }

  const upstream = await polymarketL2Request({
    baseUrl: env.polymarketClobBase,
    timeoutMs: 10_000,
    address: signer,
    creds: {
      apiKey: creds.apiKey,
      apiSecret: creds.apiSecret,
      apiPassphrase: creds.apiPassphrase,
    },
    method: "GET",
    requestPath: `/balance-allowance/update?${params.toString()}`,
  });

  if (!upstream.ok) {
    if (
      await invalidatePolymarketCredentialsForInvalidApiKey({
        userId: input.userId,
        signer,
        endpoint: "balance-allowance/sync",
        upstream,
        log: input.log,
      })
    ) {
      return {
        ok: false,
        statusCode: 401,
        payload: polymarketCredentialsInvalidPayload(upstream),
      };
    }

    return {
      ok: false,
      statusCode:
        upstream.status >= 500
          ? 502
          : upstream.status >= 400
            ? upstream.status
            : 400,
      payload: {
        error: "Polymarket balance sync failed",
        status: upstream.status,
        payload: upstream.payload,
      },
    };
  }

  return {
    ok: true,
    payload: {
      ok: true,
      venue: "polymarket",
      assetType: input.body.assetType,
      signatureType: input.body.signatureType ?? null,
      tokenId: input.body.tokenId ?? null,
      payload: upstream.payload,
    },
  };
}

async function syncPolymarketCollateralAfterFunding(input: {
  log?: PolymarketRouteLogger | null;
  signer: string;
  userId: string;
}): Promise<void> {
  const balanceSync = await syncPolymarketBalanceAllowanceRoute({
    body: { assetType: "COLLATERAL", signatureType: 3 },
    log: input.log,
    signer: input.signer,
    userId: input.userId,
  });
  if (!balanceSync.ok) {
    throw tradingError({
      code: "funding_balance_sync_unavailable",
      message:
        "Polymarket collateral balance sync is temporarily unavailable after funding.",
      venue: "polymarket",
    });
  }
}

export async function cancelPolymarketOrderRoute(input: {
  body: PolymarketCancelOrderBody;
  log?: PolymarketRouteLogger | null;
  pool: ApiTradingApplicationServiceInput["pool"];
  requestedWalletAddress?: string | null;
  userId: string;
}): Promise<PolymarketRouteOperationResult> {
  if (
    !(await venueLifecycleAllowsTradingAction(
      input.pool,
      "polymarket",
      "CANCEL",
    ))
  ) {
    return {
      ok: false,
      statusCode: 409,
      payload: { error: "Polymarket cancellations are temporarily disabled" },
    };
  }
  const warnLog = requiredWarnLogger(input.log);
  const notificationLog = optionalWarnLogger(input.log);
  const storedOrderWalletContext = await fetchStoredOrderWalletContext(
    input.pool,
    {
      userId: input.userId,
      venue: "polymarket",
      venueOrderId: input.body.orderID,
    },
  );

  const signerCandidates = buildPolymarketCancelSignerCandidates({
    requestedWalletAddress: input.requestedWalletAddress,
    storedSignerAddress: storedOrderWalletContext?.signerAddress,
    storedWalletAddress: storedOrderWalletContext?.walletAddress,
  });

  if (signerCandidates.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Polymarket cancel requires an EVM signer wallet address",
      },
    };
  }

  let resolvedSigner: string | null = null;
  let resolvedPayload: unknown = null;
  let lastUpstreamFailure: { status: number; payload: unknown } | null = null;
  let lastInvalidCredentialsFailure: {
    status: number;
    payload: unknown;
  } | null = null;
  let lastCancelRejection: {
    creds: PolymarketL2Credentials;
    signer: string;
    reason: string;
    payload: unknown;
  } | null = null;
  let hasPolymarketCredentials = false;

  for (const signer of signerCandidates) {
    const creds = await AuthService.getVenueCredentials(
      input.userId,
      "polymarket",
      signer,
    );
    if (!creds?.apiKey || !creds.apiSecret || !creds.apiPassphrase) {
      continue;
    }
    hasPolymarketCredentials = true;

    const upstream = await polymarketL2Request({
      baseUrl: env.polymarketClobBase,
      timeoutMs: 10_000,
      address: signer,
      creds: {
        apiKey: creds.apiKey,
        apiSecret: creds.apiSecret,
        apiPassphrase: creds.apiPassphrase,
      },
      method: "DELETE",
      requestPath: "/order",
      body: { orderID: input.body.orderID },
    });

    if (!upstream.ok) {
      if (
        await invalidatePolymarketCredentialsForInvalidApiKey({
          userId: input.userId,
          signer,
          endpoint: "order/cancel",
          upstream,
          log: input.log,
        })
      ) {
        lastInvalidCredentialsFailure = {
          status: upstream.status,
          payload: upstream.payload,
        };
        continue;
      }

      lastUpstreamFailure = {
        status: upstream.status,
        payload: upstream.payload,
      };
      continue;
    }

    const cancelSummary = summarizePolymarketCancelPayload({
      payload: upstream.payload,
      orderId: input.body.orderID,
    });

    if (cancelSummary.isCanceled) {
      resolvedSigner = signer;
      resolvedPayload = upstream.payload;
      break;
    }

    if (cancelSummary.notCanceledReason) {
      lastCancelRejection = {
        creds: {
          apiKey: creds.apiKey,
          apiSecret: creds.apiSecret,
          apiPassphrase: creds.apiPassphrase,
        },
        signer,
        reason: cancelSummary.notCanceledReason,
        payload: upstream.payload,
      };
    }
  }

  if (!resolvedSigner) {
    if (!hasPolymarketCredentials) {
      return {
        ok: false,
        statusCode: 400,
        payload: {
          error: "Polymarket credentials not found (connect first)",
        },
      };
    }

    if (lastCancelRejection) {
      if (isPolymarketAlreadyClosedReason(lastCancelRejection.reason)) {
        const fallbackStatusHint = resolvePolymarketClosedReasonHint(
          lastCancelRejection.reason,
        );
        const clobOrderEvidence =
          await fetchPolymarketClobOrderExecutionEvidence({
            creds: lastCancelRejection.creds,
            log: warnLog,
            orderId: input.body.orderID,
            signer: lastCancelRejection.signer,
          });
        let tradeSync: Awaited<
          ReturnType<typeof syncPolymarketTradesForSigner>
        > | null = null;
        if (clobOrderEvidence.hasExecution) {
          try {
            tradeSync = await syncPolymarketTradesForSigner(input.pool, {
              userId: input.userId,
              signerAddress: lastCancelRejection.signer,
            });
          } catch (error) {
            input.log?.error?.(
              {
                error,
                userId: input.userId,
                signer: lastCancelRejection.signer,
                orderId: input.body.orderID,
              },
              "Polymarket trade sync before cancel reconcile failed",
            );
          }
          if (
            !(await hasPolymarketVenueOrderExecutionEvidence({
              userId: input.userId,
              venueOrderId: input.body.orderID,
            }))
          ) {
            const markedUnconfirmed =
              await markPolymarketDelayedOrderUnconfirmed({
                userId: input.userId,
                venueOrderId: input.body.orderID,
              });
            return {
              ok: true,
              payload: {
                ok: true,
                venue: "polymarket",
                orderId: input.body.orderID,
                signer: lastCancelRejection.signer,
                status: POLYMARKET_UNCONFIRMED_STATUS,
                reconciled: false,
                pendingReconcile: true,
                changed: markedUnconfirmed,
                reason: lastCancelRejection.reason,
                payload: lastCancelRejection.payload,
                orderStatusPayload: clobOrderEvidence.payload ?? undefined,
                tradeSync: tradeSync ?? undefined,
              },
            };
          }
        }

        const statusHint = clobOrderEvidence.statusHint ?? fallbackStatusHint;
        const allowMissingOrderNoFill =
          isPolymarketClobNoFillTerminalStatus(clobOrderEvidence.orderStatus) &&
          (await isPolymarketOrderNoFillGraceElapsed({
            userId: input.userId,
            venueOrderId: input.body.orderID,
          }));
        const terminalNoFillStatus = resolvePolymarketClobNoFillTerminalStatus(
          clobOrderEvidence.orderStatus,
        );
        let reconciled = await reconcilePolymarketTerminalOrder({
          userId: input.userId,
          venueOrderId: input.body.orderID,
          statusHint,
          externalFilledSize: clobOrderEvidence.externalFilledSize,
          externalFillPrice: clobOrderEvidence.externalFillPrice,
          externalHasExecution: clobOrderEvidence.hasExecution,
          skipOnchainExecutionCheck: true,
          allowAmbiguousNoFillReconcile: allowMissingOrderNoFill,
          allowExternalExecutionEvidence: false,
          terminalNoFillStatus,
        });
        if (!reconciled || reconciled.status === "matched") {
          try {
            tradeSync ??= await syncPolymarketTradesForSigner(input.pool, {
              userId: input.userId,
              signerAddress: lastCancelRejection.signer,
            });
            if (!reconciled && tradeSync.insertedFillCount > 0) {
              reconciled = await reconcilePolymarketTerminalOrder({
                userId: input.userId,
                venueOrderId: input.body.orderID,
                statusHint,
                externalFilledSize: clobOrderEvidence.externalFilledSize,
                externalFillPrice: clobOrderEvidence.externalFillPrice,
                externalHasExecution: clobOrderEvidence.hasExecution,
                skipOnchainExecutionCheck: true,
                allowAmbiguousNoFillReconcile: allowMissingOrderNoFill,
                allowExternalExecutionEvidence: false,
                terminalNoFillStatus,
              });
            }
          } catch (error) {
            input.log?.error?.(
              {
                error,
                userId: input.userId,
                signer: lastCancelRejection.signer,
                orderId: input.body.orderID,
              },
              "Polymarket trade sync after cancel reconcile failed",
            );
          }
        }

        if (!reconciled) {
          const markedUnconfirmed = await markPolymarketDelayedOrderUnconfirmed(
            {
              userId: input.userId,
              venueOrderId: input.body.orderID,
            },
          );
          return {
            ok: true,
            payload: {
              ok: true,
              venue: "polymarket",
              orderId: input.body.orderID,
              signer: lastCancelRejection.signer,
              status: POLYMARKET_UNCONFIRMED_STATUS,
              reconciled: false,
              pendingReconcile: true,
              changed: markedUnconfirmed,
              reason: lastCancelRejection.reason,
              payload: lastCancelRejection.payload,
              orderStatusPayload: clobOrderEvidence.payload ?? undefined,
              tradeSync: tradeSync ?? undefined,
            },
          };
        }

        const reconciledStatus = reconciled.status;
        if (reconciledStatus !== "matched") {
          void createNotificationSafe(
            input.pool,
            buildOrderNotification({
              userId: input.userId,
              venue: "polymarket",
              status: reconciledStatus,
              action: reconciled.side ?? null,
              size: reconciled.size ?? null,
              price: reconciled.price ?? null,
              orderId: input.body.orderID,
              tokenId: reconciled.tokenId ?? null,
              walletAddress:
                reconciled.walletAddress ?? lastCancelRejection.signer,
            }),
            notificationLog,
          );
        }
        return {
          ok: true,
          payload: {
            ok: true,
            venue: "polymarket",
            orderId: input.body.orderID,
            signer: lastCancelRejection.signer,
            status: reconciledStatus ?? "cancelled",
            reconciled: true,
            changed: true,
            payload: lastCancelRejection.payload,
            orderStatusPayload: clobOrderEvidence.payload ?? undefined,
            tradeSync: tradeSync ?? undefined,
          },
        };
      }

      return {
        ok: false,
        statusCode: 409,
        payload: {
          error: "Polymarket cancel rejected",
          signer: lastCancelRejection.signer,
          reason: lastCancelRejection.reason,
          payload: lastCancelRejection.payload,
        },
      };
    }

    if (lastInvalidCredentialsFailure) {
      return {
        ok: false,
        statusCode: 401,
        payload: polymarketCredentialsInvalidPayload(
          lastInvalidCredentialsFailure,
        ),
      };
    }

    if (lastUpstreamFailure) {
      return {
        ok: false,
        statusCode: 502,
        payload: {
          error: "Polymarket cancel failed",
          status: lastUpstreamFailure.status,
          payload: lastUpstreamFailure.payload,
        },
      };
    }

    return {
      ok: false,
      statusCode: 502,
      payload: { error: "Polymarket cancel failed" },
    };
  }

  const cancelUpdate = await input.pool.query(
    `
      update orders o
      set status = 'cancelled',
          cancelled_at = coalesce(cancelled_at, now()),
          last_update = now()
      where o.user_id = $1
        and o.venue = 'polymarket'
        and o.venue_order_id = $2
        and lower(coalesce(o.status, '')) in (
          'pending',
          'submitted',
          'live',
          'open',
          'delayed',
          'unconfirmed',
          'partially_filled'
        )
    `,
    [input.userId, input.body.orderID],
  );

  if ((cancelUpdate.rowCount ?? 0) > 0) {
    void createNotificationSafe(
      input.pool,
      buildOrderNotification({
        userId: input.userId,
        venue: "polymarket",
        status: "cancelled",
        orderId: input.body.orderID,
        walletAddress: resolvedSigner,
      }),
      notificationLog,
    );
  }

  return {
    ok: true,
    payload: {
      ok: true,
      venue: "polymarket",
      orderId: input.body.orderID,
      signer: resolvedSigner,
      status: "cancelled",
      changed: (cancelUpdate.rowCount ?? 0) > 0,
      payload: resolvedPayload,
    },
  };
}

function normalizeOrderSide(value: unknown): PolymarketSide | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const upper = trimmed.toUpperCase();
    if (upper === "BUY" || upper === "SELL") return upper;
    if (upper === "0") return "BUY";
    if (upper === "1") return "SELL";
    return null;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (value === 0) return "BUY";
    if (value === 1) return "SELL";
  }

  return null;
}

function normalizeNumberishString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.trunc(value).toString();
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  return null;
}

function parseInteger(value: unknown): bigint | null {
  const raw = normalizeNumberishString(value);
  if (!raw) return null;

  if (/^\d+$/.test(raw)) {
    try {
      return BigInt(raw);
    } catch {
      return null;
    }
  }

  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return null;
  return BigInt(Math.trunc(parsed));
}

function normalizeSignatureType(value: unknown): number | null {
  const raw = normalizeNumberishString(value);
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return null;
  return Math.trunc(parsed);
}

function validatePolymarketOrderWallets(inputs: {
  configuredFunder: string;
  order: Record<string, unknown>;
  selectedSigner: string;
}):
  | { depositWallet: boolean; maker: string; ok: true; orderSigner: string }
  | {
      error: string;
      ok: false;
    } {
  const orderSigner =
    typeof inputs.order.signer === "string" ? inputs.order.signer : "";
  const maker =
    typeof inputs.order.maker === "string" ? inputs.order.maker : "";
  const signatureType = normalizeSignatureType(inputs.order.signatureType);
  const depositWallet = signatureType === 3;
  const legacySafe = signatureType === 2;
  const selectedSigner = normalizeAddress(inputs.selectedSigner);
  const configuredFunder = normalizeAddress(inputs.configuredFunder);
  const normalizedOrderSigner = normalizeAddress(orderSigner);
  const normalizedMaker = normalizeAddress(maker);

  if (!normalizedOrderSigner || !normalizedMaker) {
    return { ok: false, error: "Order signer and maker are required" };
  }

  if (depositWallet) {
    if (!configuredFunder || configuredFunder === selectedSigner) {
      return {
        ok: false,
        error:
          "Polymarket deposit-wallet orders require a configured deposit wallet funder",
      };
    }
    if (
      normalizedOrderSigner !== configuredFunder ||
      normalizedMaker !== configuredFunder
    ) {
      return {
        ok: false,
        error:
          "Deposit-wallet orders must use the configured Polymarket funder as maker and signer",
      };
    }
    return { ok: true, orderSigner, maker, depositWallet };
  }

  if (!legacySafe) {
    return {
      ok: false,
      error:
        "Polymarket orders require a deposit wallet or deployed legacy Safe funder",
    };
  }

  if (!configuredFunder || configuredFunder === selectedSigner) {
    return {
      ok: false,
      error: "Polymarket legacy Safe orders require a configured Safe funder",
    };
  }

  if (normalizedOrderSigner !== selectedSigner) {
    return { ok: false, error: "Order signer must match the selected wallet" };
  }
  if (normalizedMaker !== configuredFunder) {
    return {
      ok: false,
      error:
        "Order maker does not match the configured Polymarket funder/vault",
    };
  }

  return { ok: true, orderSigner, maker, depositWallet };
}

function normalizeOrderType(value: unknown): PolymarketOrderType | null {
  if (typeof value !== "string") return null;
  const upper = value.trim().toUpperCase();
  if (
    upper === "GTC" ||
    upper === "GTD" ||
    upper === "FAK" ||
    upper === "FOK"
  ) {
    return upper;
  }
  return null;
}

function normalizeOrderTypeForClob(value: unknown): PolymarketClobOrderType {
  const normalized = normalizeOrderType(value);
  if (
    normalized === "GTC" ||
    normalized === "GTD" ||
    normalized === "FAK" ||
    normalized === "FOK"
  ) {
    return normalized;
  }
  return "GTC";
}

function parseNumberish(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isImmediateExecutionStatus(
  status: string | null | undefined,
): boolean {
  if (!status) return false;
  const normalized = status.trim().toLowerCase();
  return normalized === "matched" || normalized === "filled";
}

function parsePositiveNumber(value: unknown): number | null {
  const numeric = parseNumberish(value);
  if (numeric == null || !Number.isFinite(numeric) || numeric <= 0) return null;
  return numeric;
}

function isPolymarketServiceNotReadyResponse(inputs: {
  status: number;
  payload: unknown;
}): boolean {
  if (inputs.status !== POLYMARKET_SERVICE_NOT_READY_STATUS) return false;
  const message = extractPolymarketUpstreamMessage(inputs.payload);
  if (!message) return true;
  return message.toLowerCase().includes("service not ready");
}

async function submitPolymarketClobOrderWithRetry(input: {
  address: string;
  body: unknown;
  creds: PolymarketL2Credentials;
  log?: PolymarketRouteLogger | null;
  logContext?: Record<string, unknown>;
  singleAttempt?: boolean;
}): Promise<PolymarketL2RequestResult & { submissionAttempts: number }> {
  const submitOrder = () =>
    polymarketL2Request({
      baseUrl: env.polymarketClobBase,
      timeoutMs: 10_000,
      address: input.address,
      creds: input.creds,
      method: "POST",
      requestPath: "/order",
      body: input.body,
    });

  let submissionAttempts = 1;
  let upstream = await submitOrder();
  for (
    let attempt = 0;
    !input.singleAttempt &&
    !upstream.ok &&
    isPolymarketServiceNotReadyResponse(upstream) &&
    attempt < POLYMARKET_ORDER_RETRY_DELAYS_MS.length;
    attempt += 1
  ) {
    const delayMs = POLYMARKET_ORDER_RETRY_DELAYS_MS[attempt] ?? 0;
    input.log?.warn?.(
      {
        upstreamStatus: upstream.status,
        upstreamPayload: upstream.payload,
        ...(input.logContext ?? {}),
        retryAttempt: attempt + 1,
        retryDelayMs: delayMs,
      },
      "Polymarket order service not ready; retrying same signed order",
    );
    await sleep(delayMs);
    submissionAttempts++;
    upstream = await submitOrder();
  }
  return { ...upstream, submissionAttempts };
}

function exchangeAddressForNegRisk(negRisk: boolean | null): string | null {
  if (negRisk == null) return null;
  return negRisk
    ? env.polymarketNegRiskExchangeAddress
    : env.polymarketExchangeAddress;
}

function readPolymarketNegRiskFromMarket(
  market: Awaited<ReturnType<typeof loadMarketForVenue>>,
): boolean | null {
  if (!isRecord(market.metadata)) return null;
  if (typeof market.metadata.negRisk === "boolean") {
    return market.metadata.negRisk;
  }
  if (typeof market.metadata.neg_risk === "boolean") {
    return market.metadata.neg_risk;
  }
  return null;
}

function readPolymarketNegRisk(input: {
  market: Awaited<ReturnType<typeof loadMarketForVenue>>;
  quote?: unknown;
}): boolean | null {
  if (isRecord(input.quote) && typeof input.quote.negRisk === "boolean") {
    return input.quote.negRisk;
  }
  return readPolymarketNegRiskFromMarket(input.market);
}

function readPolymarketFeePolicySnapshot(
  value: unknown,
): PolymarketFeePolicySnapshot | null {
  if (
    !isRecord(value) ||
    value.venue !== "polymarket" ||
    typeof value.builderCode !== "string" ||
    typeof value.collectionMode !== "string" ||
    typeof value.builderTakerFeeBps !== "number" ||
    typeof value.builderMakerFeeBps !== "number"
  ) {
    return null;
  }
  return value as PolymarketFeePolicySnapshot;
}

function inspectPolymarketBotQuoteAssetContext(input: {
  action: PolymarketSide;
  marketId: string;
  outcomeIndex: 0 | 1;
  tokenId: string;
  rawQuote: unknown;
}): PolymarketAssetContext | null {
  if (
    !isRecord(input.rawQuote) ||
    (input.rawQuote.tokenId != null &&
      input.rawQuote.tokenId !== input.tokenId) ||
    (input.rawQuote.side != null && input.rawQuote.side !== input.action)
  ) {
    throw new PolymarketAssetContextError(
      "Polymarket quote targets a different asset; refresh before funding.",
    );
  }
  const context = readPolymarketStoredOrderContext({
    tokenId: input.tokenId,
    assetContext: input.rawQuote.assetContext,
  });
  if (
    context &&
    (context.marketId !== input.marketId ||
      context.outcomeIndex !== input.outcomeIndex)
  ) {
    throw new PolymarketAssetContextError(
      "Polymarket quote targets a different market or outcome; refresh before funding.",
    );
  }
  return context;
}

function parseBigIntValue(
  value: string | number | bigint | null | undefined,
): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      return BigInt(trimmed);
    } catch {
      return null;
    }
  }
  return null;
}

type PolymarketMaxSpendUnavailableReason =
  | "missing_credentials"
  | "unsupported_wallet"
  | "unsupported_order_type"
  | "quote_unavailable"
  | "balance_unavailable"
  | "no_executable_funds"
  | "no_liquidity"
  | "below_min_order";

function polymarketMaxSpendUnavailable(
  reason: PolymarketMaxSpendUnavailableReason,
  message: string,
) {
  return { ok: false, reason, message };
}

export function resolvePolymarketFunderExecutionKindForMaxSpend(
  candidate: PolymarketFunderCandidate | null | undefined,
): PolymarketFunderExecutionKind {
  if (!candidate) return null;
  if (candidate.source === "magic_proxy") return "magic";
  if (candidate.source === "safe_proxy") return "safe";
  if (candidate.source === "stored") {
    if (candidate.signatureType === 3) return "deposit_wallet";
    if (
      candidate.signatureType === 2 &&
      candidate.contractKind === "SAFE_LIKE"
    ) {
      return "safe";
    }
    if (candidate.signatureType === 1) return "magic";
  }
  return null;
}

type PolymarketFunderReadinessInspection =
  | {
      funderCandidate: PolymarketFunderCandidate;
      funderExecutionKind: Exclude<PolymarketFunderExecutionKind, null>;
      funders: Awaited<ReturnType<typeof derivePolymarketFunders>>;
      readiness: null;
    }
  | {
      funderCandidate: null;
      funderExecutionKind: null;
      funders: null;
      readiness: TradingReadiness;
    };

async function inspectPolymarketFunderReadiness(input: {
  deriveFunders: () => Promise<
    Awaited<ReturnType<typeof derivePolymarketFunders>>
  >;
  onError?: (error: unknown) => void;
  setupApprovalsReady: boolean;
  storedFunder: string | null;
}): Promise<PolymarketFunderReadinessInspection> {
  let funders: Awaited<ReturnType<typeof derivePolymarketFunders>>;
  try {
    funders = await input.deriveFunders();
  } catch (error) {
    input.onError?.(error);
    return {
      funderCandidate: null,
      funderExecutionKind: null,
      funders: null,
      readiness: readiness("polymarket", capabilities, {
        ok: false,
        code: "polymarket_funder_status_unavailable",
        message: "Polymarket deposit wallet status is temporarily unavailable.",
      }),
    };
  }
  const normalizedStoredFunder = normalizeEvmAddress(input.storedFunder);
  const storedFunderInspectionUnknown = Boolean(
    normalizedStoredFunder &&
    funders.candidates.some(
      (candidate) =>
        normalizeEvmAddress(candidate.funder) === normalizedStoredFunder &&
        candidate.contractKind === "UNKNOWN",
    ),
  );
  if (storedFunderInspectionUnknown) {
    return {
      funderCandidate: null,
      funderExecutionKind: null,
      funders: null,
      readiness: readiness("polymarket", capabilities, {
        ok: false,
        code: "polymarket_funder_status_unavailable",
        message: "Polymarket deposit wallet status is temporarily unavailable.",
      }),
    };
  }
  if (!funders.recommended) {
    const code = "polymarket_funder_not_ready";
    const message =
      "Deploy or select a Polymarket deposit wallet before bot trading.";
    return {
      funderCandidate: null,
      funderExecutionKind: null,
      funders: null,
      readiness: readiness("polymarket", capabilities, {
        ok: false,
        code,
        message,
        repair: { kind: "app_required", code, message },
        setupRequired: true,
      }),
    };
  }
  const funderExecutionKind = resolvePolymarketFunderExecutionKindForMaxSpend(
    funders.recommended,
  );
  if (!funderExecutionKind) {
    const code = "polymarket_funder_not_ready";
    const message = "Polymarket funder is not executable for bot trading.";
    return {
      funderCandidate: null,
      funderExecutionKind: null,
      funders: null,
      readiness: readiness("polymarket", capabilities, {
        ok: false,
        code,
        message,
        repair: { kind: "app_required", code, message },
        setupRequired: true,
      }),
    };
  }
  if (!input.setupApprovalsReady) {
    const code = "polymarket_approvals_missing";
    const message = "Polymarket setup approvals are missing.";
    return {
      funderCandidate: null,
      funderExecutionKind: null,
      funders: null,
      readiness: readiness("polymarket", capabilities, {
        ok: false,
        code,
        message,
        repair: {
          kind: "app_required",
          code,
          message,
          sideEffect: "approval",
        },
        setupRequired: true,
      }),
    };
  }
  return {
    funderCandidate: funders.recommended,
    funderExecutionKind,
    funders,
    readiness: null,
  };
}

function evaluatePolymarketCredentialReadiness(input: {
  canAutoRepair: boolean;
  credentialsReady: boolean;
}): TradingReadiness | null {
  if (input.credentialsReady) return null;
  return polymarketCredentialMissingReadiness(input.canAutoRepair);
}

function polymarketCredentialMissingReadiness(
  canAutoRepair: boolean,
): TradingReadiness {
  const code = "polymarket_clob_credentials_missing";
  const message = "Connect Polymarket CLOB credentials before bot trading.";
  return readiness("polymarket", capabilities, {
    ok: false,
    code,
    message,
    repair: {
      kind: canAutoRepair ? "auto" : "app_required",
      code,
      message,
      sideEffect: "credential",
    },
    setupRequired: true,
  });
}

function evaluatePolymarketFundsReadiness(input: {
  buyApprovalOk: boolean;
  controlledFundsRaw?: bigint;
  executableFundsRaw: bigint;
}): TradingReadiness {
  const raw = {
    kind: "polymarket_funds_v1",
    controlledFundsRaw: (
      input.controlledFundsRaw ?? input.executableFundsRaw
    ).toString(),
    executableFundsRaw: input.executableFundsRaw.toString(),
  };
  if (!input.buyApprovalOk) {
    const code = "polymarket_approvals_missing";
    const message = "Polymarket setup approvals are missing.";
    return readiness("polymarket", capabilities, {
      ok: false,
      code,
      message,
      repair: {
        kind: "app_required",
        code,
        message,
        sideEffect: "approval",
      },
      raw,
      setupRequired: true,
    });
  }
  if (input.executableFundsRaw <= 0n) {
    return readiness("polymarket", capabilities, {
      ok: false,
      code: "polymarket_no_executable_funds",
      maxExecutableBuyUsd: 0,
      message: "No executable Polymarket funds are available.",
      raw,
      setupRequired: true,
    });
  }
  return readiness("polymarket", capabilities, {
    ok: true,
    maxExecutableBuyUsd: Number(input.executableFundsRaw) / USDC_SCALE,
    raw,
  });
}

function inspectPolymarketPreparedQuote(input: {
  candidate: PolymarketFunderCandidate;
  rawQuote: unknown;
}): {
  feePolicySnapshot: PolymarketFeePolicySnapshot;
  funderExecutionKind: Exclude<PolymarketFunderExecutionKind, null>;
  makerAmountRaw: bigint;
  rawQuote: PolymarketBotQuoteRaw;
  requiredSpendRaw: bigint;
} {
  if (
    !isRecord(input.rawQuote) ||
    input.rawQuote.totalRequiredUsdcRaw == null
  ) {
    throw tradingError({
      code: "quote_unavailable",
      message: "Polymarket fee-inclusive quote is unavailable.",
      venue: "polymarket",
    });
  }
  const feePolicySnapshot = readPolymarketFeePolicySnapshot(
    input.rawQuote.feePolicySnapshot,
  );
  if (!feePolicySnapshot) {
    throw tradingError({
      code: "quote_unavailable",
      message: "Polymarket quote fee policy is unavailable.",
      venue: "polymarket",
    });
  }
  const rawMakerAmount = input.rawQuote.makerAmount;
  const makerAmountRaw =
    rawMakerAmount == null ||
    typeof rawMakerAmount === "string" ||
    typeof rawMakerAmount === "number" ||
    typeof rawMakerAmount === "bigint"
      ? parseBigIntValue(rawMakerAmount)
      : null;
  const requiredSpendRaw = parseBigIntValue(
    input.rawQuote.totalRequiredUsdcRaw as string | number | bigint,
  );
  const funderExecutionKind = resolvePolymarketFunderExecutionKindForMaxSpend(
    input.candidate,
  );
  if (
    !makerAmountRaw ||
    makerAmountRaw <= 0n ||
    !requiredSpendRaw ||
    requiredSpendRaw <= 0n ||
    !funderExecutionKind
  ) {
    throw tradingError({
      code: "invalid_trade_request",
      message: "Polymarket order spend is invalid.",
      venue: "polymarket",
    });
  }
  return {
    feePolicySnapshot,
    funderExecutionKind,
    makerAmountRaw,
    rawQuote: input.rawQuote as PolymarketBotQuoteRaw,
    requiredSpendRaw,
  };
}

function assertPolymarketPreparedFunds(input: {
  buyApprovalOk: boolean;
  executableFundsRaw: bigint;
  requiredSpendRaw: bigint;
}): void {
  if (!input.buyApprovalOk) {
    throw tradingError({
      code: "insufficient_readiness",
      message: "Polymarket buy approvals are missing.",
      venue: "polymarket",
    });
  }
  if (input.executableFundsRaw < input.requiredSpendRaw) {
    throw tradingError({
      code: "insufficient_readiness",
      message: "Insufficient executable Polymarket funds for this bot buy.",
      venue: "polymarket",
    });
  }
}

function readPolymarketSharesAmountRaw(intent: TradeIntent): bigint {
  if (intent.amount.type !== "shares") {
    throw tradingError({
      code: "invalid_trade_request",
      message: "Polymarket sells require an exact share amount.",
      venue: "polymarket",
    });
  }
  let amountRaw: bigint;
  try {
    amountRaw = ethers.parseUnits(intent.amount.value.trim(), POLY_DECIMALS);
  } catch {
    throw tradingError({
      code: "invalid_trade_request",
      message: "Polymarket sell shares must use at most six decimals.",
      venue: "polymarket",
    });
  }
  if (amountRaw <= 0n) {
    throw tradingError({
      code: "invalid_trade_request",
      message: "Polymarket sell shares must be positive.",
      venue: "polymarket",
    });
  }
  const pinnedRaw =
    isRecord(intent.raw) && intent.raw.sharesRaw != null
      ? parseBigIntValue(intent.raw.sharesRaw as string | number | bigint)
      : null;
  if (pinnedRaw != null && pinnedRaw !== amountRaw) {
    throw tradingError({
      code: "invalid_trade_request",
      message: "Pinned Polymarket sell shares do not match the intent amount.",
      venue: "polymarket",
    });
  }
  return pinnedRaw ?? amountRaw;
}

export const polymarketTradingExecutionTestHooks = {
  emptyPolymarketFokFunds,
  resolveOrderExchangeAddress: resolvePolymarketOrderExchangeAddress,
  resolveReadinessAssetContext,
  resolveReadinessOutcome,
  assertPreparedFunds: assertPolymarketPreparedFunds,
  buildSignedOrderPayloads: buildPolymarketSignedOrderPayloads,
  evaluateCredentialReadiness: evaluatePolymarketCredentialReadiness,
  evaluateFundsReadiness: evaluatePolymarketFundsReadiness,
  embeddedPreparationFailure: embeddedPolymarketPreparationFailure,
  isCanonicalDistinctFunder: isCanonicalPolymarketFunderCandidate,
  shouldPersistFunderBinding: shouldPersistEmbeddedPolymarketFunderBinding,
  inspectPreparedQuote: inspectPolymarketPreparedQuote,
  inspectBotQuoteAssetContext: inspectPolymarketBotQuoteAssetContext,
  inspectFunderReadiness: inspectPolymarketFunderReadiness,
  normalizeOrderForPayload,
  normalizeOrderForPrivyPolicy: normalizePolymarketOrderForPrivyPolicy,
  repairCredentials: repairPolymarketCredentials,
  sharesAmountRaw: readPolymarketSharesAmountRaw,
};

function findPolymarketFunderCandidateByAddress(
  candidates: PolymarketFunderCandidate[],
  address: string,
): PolymarketFunderCandidate | null {
  const normalized = toChecksumAddress(address);
  if (!normalized) return null;
  return (
    candidates.find(
      (candidate) => toChecksumAddress(candidate.funder) === normalized,
    ) ?? null
  );
}

class PolymarketMaxSpendLiveOrderLocksError extends Error {
  constructor(readonly upstream: { status: number; payload: unknown }) {
    super("Failed to fetch live Polymarket open-order locks");
    this.name = "PolymarketMaxSpendLiveOrderLocksError";
  }
}

export async function fetchPolymarketMaxSpendLiveOpenOrderLocks(inputs: {
  creds: PolymarketL2Credentials;
  signer: string;
  wallets: string[];
}): Promise<Map<string, bigint>> {
  const upstream = await polymarketL2Request({
    baseUrl: env.polymarketClobBase,
    timeoutMs: 10_000,
    address: inputs.signer,
    creds: inputs.creds,
    method: "GET",
    requestPath: "/data/orders",
  });

  if (!upstream.ok) {
    throw new PolymarketMaxSpendLiveOrderLocksError(upstream);
  }

  return computePolymarketClobOpenOrderLocks({
    orders: extractOrderArray(upstream.payload),
    wallets: inputs.wallets,
  });
}

export async function resolvePolymarketAvailablePositionRaw(inputs: {
  pool: DbQuery;
  signer: string;
  tokenId: string;
  userId: string;
  assetContext?: PolymarketAssetContext | null;
  requireCompleteQuoteEvidence?: boolean;
}): Promise<{
  availableRaw: bigint;
  balanceRaw: bigint;
  funder: string;
  lockedRaw: bigint;
}> {
  const signer = toChecksumAddress(inputs.signer);
  if (!signer || !inputs.tokenId.trim()) {
    throw tradingError({
      code: "invalid_trade_request",
      message: "A valid Polymarket wallet and token are required.",
      venue: "polymarket",
    });
  }
  const marketInfo = await fetchPolymarketMarketInfo(inputs.pool as Pool, {
    tokenId: inputs.tokenId,
  });
  const assetContext = await resolvePolymarketAssetContext(
    inputs.pool as Pool,
    inputs.tokenId,
    marketInfo,
    inputs.assetContext ??
      polymarketContextFromMarketInfo(marketInfo, inputs.tokenId),
  );
  const creds = await AuthService.getVenueCredentials(
    inputs.userId,
    "polymarket",
    signer,
  );
  if (!creds?.apiKey || !creds.apiSecret || !creds.apiPassphrase) {
    throw tradingError({
      code: "insufficient_readiness",
      message: "Polymarket CLOB credentials are missing.",
      venue: "polymarket",
    });
  }
  const funders = await derivePolymarketFunders({
    signer,
    storedFunder: creds.funderAddress ?? null,
    includeMagicProxy: true,
    bypassCodeCache: true,
  });
  const funder = funders.recommended?.funder;
  if (!funder) {
    throw tradingError({
      code: "insufficient_readiness",
      message: "Polymarket deposit wallet is not ready.",
      venue: "polymarket",
    });
  }
  if (
    inputs.requireCompleteQuoteEvidence &&
    funder.toLowerCase() !== (creds.funderAddress ?? signer).toLowerCase()
  )
    throw tradingError({
      code: "quote_unavailable",
      message: "Polymarket sell funder could not be verified.",
      venue: "polymarket",
    });
  const l2Creds: PolymarketL2Credentials = {
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    apiPassphrase: creds.apiPassphrase,
  };
  const [balances, localLocks, upstream] = await Promise.all([
    fetchErc1155BalancesByOwner({
      rpcUrl: env.polygonRpcUrl,
      timeoutMs: env.polygonRpcTimeoutMs,
      contractAddress:
        assetContext?.positionContract ??
        env.polymarketConditionalTokensAddress,
      owner: funder,
      tokenIds: [inputs.tokenId],
    }),
    fetchPolymarketOpenOrderPositionLocks(inputs.pool, {
      userId: inputs.userId,
      wallet: funder,
      positionContract:
        assetContext?.assetKind === "position_manager"
          ? assetContext.positionContract.toLowerCase()
          : "",
    }),
    polymarketL2Request({
      baseUrl: env.polymarketClobBase,
      timeoutMs: 10_000,
      address: signer,
      creds: l2Creds,
      method: "GET",
      requestPath: "/data/orders",
    }),
  ]);
  if (!upstream.ok) {
    throw tradingError({
      code: "quote_unavailable",
      message: "Polymarket open position locks are unavailable.",
      venue: "polymarket",
    });
  }
  const observedBalance = balances.get(inputs.tokenId);
  const orders = inputs.requireCompleteQuoteEvidence
    ? readCompletePolymarketOpenOrderPage(upstream.payload)
    : extractOrderArray(upstream.payload);
  if (
    !orders ||
    (inputs.requireCompleteQuoteEvidence && observedBalance === undefined)
  )
    throw tradingError({
      code: "quote_unavailable",
      message: "Polymarket sell availability could not be verified.",
      venue: "polymarket",
    });
  const key = polymarketPositionLockKey(funder, inputs.tokenId);
  const liveLocks = computePolymarketClobOpenPositionLocks({
    orders,
    wallet: funder,
    conditionId: assetContext?.conditionId,
  });
  const lockedRaw = maxRaw(localLocks.get(key), liveLocks.get(key));
  if (
    inputs.requireCompleteQuoteEvidence &&
    (localLocks.get(key) ?? 0n) > 0n &&
    (liveLocks.get(key) ?? 0n) > 0n
  )
    throw tradingError({
      code: "quote_unavailable",
      message: "Local and venue sell reservations could not be matched.",
      venue: "polymarket",
    });
  const balanceRaw = observedBalance ?? 0n;
  return {
    availableRaw: balanceRaw > lockedRaw ? balanceRaw - lockedRaw : 0n,
    balanceRaw,
    funder,
    lockedRaw,
  };
}

function maxRaw(a: bigint | null | undefined, b: bigint | null | undefined) {
  const left = a != null && a > 0n ? a : 0n;
  const right = b != null && b > 0n ? b : 0n;
  return left > right ? left : right;
}

export type PolymarketMaxSpendOnchainSnapshot = Readonly<{
  pusdBalance: bigint;
  usdceBalance: bigint;
  signerPusdBalance: bigint | null;
  signerUsdceBalance: bigint | null;
  allowanceExchange: bigint;
  allowanceNegRisk: bigint;
  allowanceNegRiskAdapter: bigint | null;
  fundingRouterNonce: bigint | null;
  fundingRouterPusdAllowance: bigint | null;
  fundingRouterUsdceAllowance: bigint | null;
  protocolV2?: Readonly<{ allowanceExchange: bigint | null }> | null;
}>;

export async function resolvePolymarketMaxSpendFunds(inputs: {
  /**
   * True only when the current verified Privy policy includes the exact
   * controller pUSD -> FundingRouter approval rule. This lets readiness
   * include pUSD that the execution path can prepare before `fund()`.
   */
  allowMissingRouterPusdApproval?: boolean;
  creds: PolymarketL2Credentials;
  funder: string;
  funderExecutionKind: PolymarketFunderExecutionKind;
  fundingCapRaw?: bigint | null;
  liveCollateralLocks?: ReadonlyMap<string, bigint>;
  negRisk?: boolean | null;
  protocolVersion?: "v1" | "v2";
  onchainSnapshot?: PolymarketMaxSpendOnchainSnapshot;
  pool: ApiTradingApplicationServiceInput["pool"];
  signer: string;
  userId: string;
}): Promise<{
  executableFundsRaw: bigint;
  funderPusdRaw: bigint;
  funderUsdceRaw: bigint;
  funderPusdAvailableRaw: bigint;
  funderLockedRaw: bigint;
  signerLockedRaw: bigint;
  signerPusdTopUpRaw: bigint;
  signerUsdceTopUpRaw: bigint;
  usesSignerTopUp: boolean;
  buyApproval: { missing: string[]; ok: boolean };
  fundingCapRaw: bigint;
  fundingRouterNonce: bigint | null;
  fundingRouterPusdAllowance: bigint | null;
  fundingRouterUsdceAllowance: bigint | null;
}> {
  const signerNormalized = toChecksumAddress(inputs.signer);
  const funderNormalized = toChecksumAddress(inputs.funder);
  if (!signerNormalized || !funderNormalized) {
    throw new Error("Invalid Polymarket signer or funder address.");
  }

  const includeSignerUsdc =
    inputs.funderExecutionKind === "deposit_wallet" &&
    signerNormalized !== funderNormalized;
  const lockWallets = includeSignerUsdc
    ? [funderNormalized, signerNormalized]
    : [funderNormalized];
  const negRiskAdapterAddress =
    env.polymarketNegRiskAdapterAddress?.trim() || "";
  const [snapshot, localCollateralLocks, liveCollateralLocks] =
    await Promise.all([
      inputs.onchainSnapshot ??
        fetchPolymarketOnchainSnapshot({
          rpcUrl: env.polygonRpcUrl,
          timeoutMs: env.polygonRpcTimeoutMs,
          signer: signerNormalized,
          funder: funderNormalized,
          includeSignerUsdc,
          includeFeeCollectorNonce: false,
          includeProtocolV2: inputs.protocolVersion === "v2",
          negRiskAdapterAddress,
          feeCollectorAddress: null,
          fundingRouterAddress:
            includeSignerUsdc && env.polymarketFundingRouterAddress
              ? env.polymarketFundingRouterAddress
              : null,
        }),
      fetchOpenOrderCollateralLocks(inputs.pool, {
        userId: inputs.userId,
        polymarketWallets: lockWallets,
        limitlessWallets: [],
      }),
      inputs.liveCollateralLocks ??
        fetchPolymarketMaxSpendLiveOpenOrderLocks({
          signer: signerNormalized,
          creds: inputs.creds,
          wallets: lockWallets,
        }),
    ]);
  const funderLockKey = funderNormalized.toLowerCase();
  const signerLockKey = signerNormalized.toLowerCase();
  const funderLockedRaw = maxRaw(
    localCollateralLocks.polymarket.get(funderLockKey),
    liveCollateralLocks.get(funderLockKey),
  );
  const signerLockedRaw = maxRaw(
    localCollateralLocks.polymarket.get(signerLockKey),
    liveCollateralLocks.get(signerLockKey),
  );

  const funds = computePolymarketExecutableFunds({
    signer: signerNormalized,
    funder: funderNormalized,
    funderExecutionKind: inputs.funderExecutionKind,
    funderPusdRaw: snapshot.pusdBalance,
    funderLockedRaw,
    signerPusdRaw: snapshot.signerPusdBalance,
    signerLockedRaw,
    signerUsdceRaw: snapshot.signerUsdceBalance,
  });
  const routerPusdAvailableRaw = computePolymarketFundingRouterPusdAvailableRaw(
    {
      controllerPusdAvailableRaw: funds.signerPusdTopUpRaw,
      controllerRouterAllowanceRaw: snapshot.fundingRouterPusdAllowance,
      controllerRouterApprovalCanBePrepared:
        inputs.allowMissingRouterPusdApproval,
    },
  );
  const routerUsdceAvailableRaw =
    snapshot.fundingRouterUsdceAllowance == null
      ? 0n
      : funds.signerUsdceTopUpRaw < snapshot.fundingRouterUsdceAllowance
        ? funds.signerUsdceTopUpRaw
        : snapshot.fundingRouterUsdceAllowance;
  const routerTopUpAvailableRaw =
    routerPusdAvailableRaw + routerUsdceAvailableRaw;
  const fundingCapRaw =
    inputs.fundingCapRaw == null
      ? routerTopUpAvailableRaw
      : inputs.fundingCapRaw > 0n
        ? inputs.fundingCapRaw
        : 0n;
  const cappedRouterTopUpRaw =
    routerTopUpAvailableRaw < fundingCapRaw
      ? routerTopUpAvailableRaw
      : fundingCapRaw;
  return {
    ...funds,
    // Deposit Wallet USDC.e is observable owned cash, but it is not directly
    // executable by the Router. Client planning may first move an exact amount
    // back to the controller through the Polymarket relayer; unattended server
    // funding must continue to exclude it from executableFundsRaw below.
    funderUsdceRaw: snapshot.usdceBalance,
    executableFundsRaw:
      funds.funderPusdAvailableRaw +
      (funds.usesSignerTopUp ? cappedRouterTopUpRaw : 0n),
    buyApproval:
      inputs.protocolVersion === "v2"
        ? {
            ok: polymarketAllowanceSatisfiesBuyApproval(
              snapshot.protocolV2?.allowanceExchange,
            ),
            missing: polymarketAllowanceSatisfiesBuyApproval(
              snapshot.protocolV2?.allowanceExchange,
            )
              ? []
              : ["exchangeV3"],
          }
        : evaluatePolymarketBuyApprovalReadiness({
            allowanceExchange: snapshot.allowanceExchange,
            allowanceNegRisk: snapshot.allowanceNegRisk,
            allowanceNegRiskAdapter: snapshot.allowanceNegRiskAdapter,
            negRisk: inputs.negRisk,
            negRiskAdapterConfigured: Boolean(negRiskAdapterAddress),
          }),
    fundingRouterNonce: snapshot.fundingRouterNonce,
    fundingCapRaw,
    fundingRouterPusdAllowance: snapshot.fundingRouterPusdAllowance,
    fundingRouterUsdceAllowance: snapshot.fundingRouterUsdceAllowance,
  };
}

type PreparedPolymarketFundingRouterFunds = Awaited<
  ReturnType<typeof resolvePolymarketMaxSpendFunds>
> &
  Readonly<{
    fundingRouterNonce: bigint;
    fundingRouterPusdAllowance: bigint;
    fundingRouterUsdceAllowance: bigint;
  }>;

function buildPolymarketFundingPlanFromPreparedFunds(input: {
  funder: string;
  funderExecutionKind: PolymarketFunderExecutionKind;
  funds: PreparedPolymarketFundingRouterFunds;
  requiredSpendRaw: bigint;
  routerPusdAllowanceRaw: bigint;
  signer: string;
}): PolymarketFundingPlan | null {
  return buildPolymarketFundingPlan({
    signer: input.signer,
    depositWallet: input.funder,
    routerAddress: env.polymarketFundingRouterAddress,
    routerNonce: input.funds.fundingRouterNonce,
    requiredRaw: input.requiredSpendRaw,
    depositPusdRaw: input.funds.funderPusdRaw,
    depositLockedRaw: input.funds.funderLockedRaw,
    signerPusdRaw: input.funds.signerPusdTopUpRaw,
    signerLockedRaw: 0n,
    signerUsdceRaw: input.funds.signerUsdceTopUpRaw,
    routerPusdAllowanceRaw: input.routerPusdAllowanceRaw,
    routerUsdceAllowanceRaw: input.funds.fundingRouterUsdceAllowance,
    fundingCapRaw: input.funds.fundingCapRaw,
  });
}

export function buildPreparedPolymarketFundingPlan(input: {
  funder: string;
  funderExecutionKind: PolymarketFunderExecutionKind;
  funds: Awaited<ReturnType<typeof resolvePolymarketMaxSpendFunds>>;
  requiredSpendRaw: bigint;
  signer: string;
}): PolymarketFundingPlan | null {
  if (input.requiredSpendRaw <= input.funds.funderPusdAvailableRaw) return null;
  if (input.funderExecutionKind !== "deposit_wallet") {
    throw tradingError({
      code: "insufficient_readiness",
      message: "Polymarket funder has insufficient available pUSD.",
      venue: "polymarket",
    });
  }
  if (
    !env.polymarketFundingRouterAddress ||
    input.funds.fundingRouterNonce == null ||
    input.funds.fundingRouterPusdAllowance == null ||
    input.funds.fundingRouterUsdceAllowance == null
  ) {
    throw tradingError({
      code: "insufficient_readiness",
      message: "Polymarket funding router is not configured or approved.",
      venue: "polymarket",
    });
  }
  try {
    return buildPolymarketFundingPlanFromPreparedFunds({
      ...input,
      funds: input.funds as PreparedPolymarketFundingRouterFunds,
      routerPusdAllowanceRaw: input.funds.fundingRouterPusdAllowance,
    });
  } catch (error) {
    if (!(error instanceof PolymarketFundingPlanError)) throw error;
    throw tradingError({
      code: "insufficient_readiness",
      message: error.message,
      venue: "polymarket",
    });
  }
}

/**
 * The controller's pUSD approval is a preparation prerequisite, never a
 * funding instruction.  Build the exact existing router plan with the
 * maximum approval only to determine whether that prerequisite is needed;
 * the real plan is rebuilt from the observed allowance afterwards.
 */
function requiresPolymarketFundingRouterControllerPusdApproval(input: {
  funder: string;
  funderExecutionKind: PolymarketFunderExecutionKind;
  funds: Awaited<ReturnType<typeof resolvePolymarketMaxSpendFunds>>;
  requiredSpendRaw: bigint;
  signer: string;
}): boolean {
  if (
    input.funderExecutionKind !== "deposit_wallet" ||
    input.requiredSpendRaw <= input.funds.funderPusdAvailableRaw ||
    input.funds.fundingRouterNonce == null ||
    input.funds.fundingRouterPusdAllowance == null ||
    input.funds.fundingRouterUsdceAllowance == null ||
    !env.polymarketFundingRouterAddress
  ) {
    return false;
  }
  try {
    const potentialPlan = buildPolymarketFundingPlanFromPreparedFunds({
      ...input,
      funds: input.funds as PreparedPolymarketFundingRouterFunds,
      routerPusdAllowanceRaw: POLYMARKET_FUNDING_ROUTER_MAX_APPROVAL_RAW,
    });
    return (
      potentialPlan != null &&
      BigInt(potentialPlan.pUsdAmountRaw) >
        input.funds.fundingRouterPusdAllowance
    );
  } catch (error) {
    if (error instanceof PolymarketFundingPlanError) return false;
    throw error;
  }
}

async function executePolymarketSetupTransaction(input: {
  kind: "approval" | "funding_router";
  onBeforeBroadcast?: () => Promise<void> | void;
  onSubmitted?: PrepareTradeInput["onSetupTransactionSubmitted"];
  referenceId: string;
  signer: string;
  transaction: Omit<EmbeddedEthereumTransactionSpec, "referenceId">;
  walletId: string;
}): Promise<void> {
  const recordedAt = new Date().toISOString();
  let acceptedTransactionId: string | null = null;
  await input.onBeforeBroadcast?.();
  await input.onSubmitted?.({
    kind: input.kind,
    recordedAt,
    referenceId: input.referenceId,
    transactionId: null,
    txHash: null,
  });
  await executeServerEmbeddedEthereumTransaction({
    chainId: POLYGON_CHAIN_ID,
    signer: input.signer,
    walletId: input.walletId,
    walletClient: createServerWalletClient(),
    transaction: { ...input.transaction, referenceId: input.referenceId },
    onAccepted: async (reference) => {
      acceptedTransactionId = reference.transactionId;
      await input.onSubmitted?.({
        kind: input.kind,
        recordedAt,
        referenceId: reference.referenceId ?? input.referenceId,
        transactionId: reference.transactionId,
        txHash: reference.txHash,
      });
    },
    onSubmitted: (txHash) =>
      input.onSubmitted?.({
        kind: input.kind,
        recordedAt,
        referenceId: input.referenceId,
        transactionId: acceptedTransactionId,
        txHash,
      }),
  });
}

function readMakerAmountFromOrderPayload(orderPayload: unknown): bigint | null {
  if (!isRecord(orderPayload)) return null;
  const makerAmount = orderPayload.makerAmount;
  if (
    makerAmount == null ||
    typeof makerAmount === "string" ||
    typeof makerAmount === "number" ||
    typeof makerAmount === "bigint"
  ) {
    return parseBigIntValue(makerAmount);
  }
  return null;
}

function isPolymarketOrderPayloadV2(orderPayload: unknown): boolean {
  return (
    isRecord(orderPayload) &&
    "timestamp" in orderPayload &&
    "metadata" in orderPayload &&
    "builder" in orderPayload
  );
}

function resolvePolymarketOrderPayloadVersion(orderPayload: unknown): string {
  return isPolymarketOrderPayloadV2(orderPayload)
    ? "polymarket_clob_v2"
    : "polymarket_clob_v1";
}

async function resolvePolymarketOrderExchangeAddress(
  inputs: {
    explicitExchangeAddress?: string | null;
    tokenId?: string | null;
    orderPayload?: unknown;
  },
  db: Pool = pool,
): Promise<string> {
  const storedContext = readPolymarketStoredOrderContext(inputs.orderPayload);
  if (storedContext) {
    if (
      (inputs.tokenId &&
        normalizePolymarketAssetId(inputs.tokenId) !== storedContext.assetId) ||
      (inputs.explicitExchangeAddress &&
        inputs.explicitExchangeAddress.toLowerCase() !==
          storedContext.exchangeAddress.toLowerCase())
    )
      throw new PolymarketAssetContextError(
        "Stored Polymarket order does not match its recovery scope.",
      );
    return storedContext.exchangeAddress;
  }
  const explicit = inputs.explicitExchangeAddress?.trim();
  if (explicit) return explicit;

  const tokenId = inputs.tokenId?.trim();
  if (tokenId) {
    // Contextless historical orders predate PositionManager. Their CTF binding
    // survives replacement of the current token maps; a numeric ID alone must
    // never select a colliding PositionManager binding or its V3 exchange.
    const assetId = normalizePolymarketAssetId(tokenId);
    if (assetId) {
      const [binding] = await fetchPolymarketAssetBindings(
        db,
        assetId,
        POLYMARKET_PROTOCOL_CONTRACTS.conditionalTokens,
      );
      if (binding) {
        const context = polymarketContextFromBinding(binding);
        if (!context)
          throw new PolymarketAssetContextError(
            "Stored legacy Polymarket asset binding is inconsistent.",
          );
        return context.exchangeAddress;
      }
    }
    const marketInfo = await fetchPolymarketMarketInfo(db, { tokenId });
    const marketExchangeAddress = exchangeAddressForNegRisk(
      marketInfo?.neg_risk ?? null,
    );
    if (marketExchangeAddress) return marketExchangeAddress;
  }

  return env.polymarketExchangeAddress;
}

async function fetchPolymarketExecutionSummary(inputs: {
  exchangeAddress: string;
  makerAmount: bigint;
  orderHash: string;
  orderPayloadVersion?: string | null;
}) {
  if (inputs.orderPayloadVersion === "polymarket_clob_v2") {
    const onchainStatus = await fetchPolymarketOrderStatusV2({
      rpcUrl: env.polygonRpcUrl,
      timeoutMs: env.polygonRpcTimeoutMs,
      exchangeAddress: inputs.exchangeAddress,
      orderHash: inputs.orderHash,
    });
    return summarizePolymarketV2OnchainOrderExecution({
      makerAmount: inputs.makerAmount,
      filled: onchainStatus.filled,
      remaining: onchainStatus.remaining,
    });
  }

  const onchainStatus = await fetchPolymarketOrderStatus({
    rpcUrl: env.polygonRpcUrl,
    timeoutMs: env.polygonRpcTimeoutMs,
    exchangeAddress: inputs.exchangeAddress,
    orderHash: inputs.orderHash,
  });
  return summarizePolymarketOnchainOrderExecution({
    makerAmount: inputs.makerAmount,
    remaining: onchainStatus.remaining,
    isFilledOrCancelled: onchainStatus.isFilledOrCancelled,
  });
}

async function waitForPolymarketExecutionConfirmation(inputs: {
  exchangeAddress: string;
  makerAmount: bigint;
  orderHash: string;
  orderPayloadVersion?: string | null;
}) {
  for (
    let attempt = 0;
    attempt < POLYMARKET_SUBMIT_SETTLEMENT_ATTEMPTS;
    attempt += 1
  ) {
    const summary = await fetchPolymarketExecutionSummary(inputs);
    if (summary.hasExecution) return summary;
    if (attempt < POLYMARKET_SUBMIT_SETTLEMENT_ATTEMPTS - 1) {
      await sleep(POLYMARKET_SUBMIT_SETTLEMENT_DELAY_MS);
    }
  }
  return null;
}

function normalizeOrderForPayload(
  order: Record<string, unknown>,
  side: PolymarketSide,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...order };

  normalized.side = side;

  const signatureType = normalizeSignatureType(order.signatureType);
  if (signatureType !== null) {
    normalized.signatureType = signatureType;
  }

  const saltRaw = normalizeNumberishString(order.salt);
  if (saltRaw !== null) {
    const saltNumber = Number(saltRaw);
    normalized.salt = Number.isSafeInteger(saltNumber) ? saltNumber : saltRaw;
  }

  for (const key of [
    "tokenId",
    "makerAmount",
    "takerAmount",
    "timestamp",
    "expiration",
  ]) {
    const value = normalizeNumberishString(order[key]);
    if (value !== null) normalized[key] = value;
  }

  return normalized;
}

type NormalizedPolymarketOrderV2 = {
  salt: string;
  maker: string;
  signer: string;
  tokenId: string;
  makerAmount: string;
  takerAmount: string;
  side: number;
  signatureType: number;
  timestamp: string;
  metadata: string;
  builder: string;
  signature: string;
};

function normalizeOrderForHash(
  order: Record<string, unknown>,
  side: PolymarketSide,
): NormalizedPolymarketOrderV2 | null {
  const signatureType = normalizeSignatureType(order.signatureType);
  if (signatureType == null) return null;

  const maker = typeof order.maker === "string" ? order.maker.trim() : "";
  const signer = typeof order.signer === "string" ? order.signer.trim() : "";
  if (!maker || !signer) return null;

  const salt = normalizeNumberishString(order.salt);
  const tokenId = normalizeNumberishString(order.tokenId);
  const makerAmount = normalizeNumberishString(order.makerAmount);
  const takerAmount = normalizeNumberishString(order.takerAmount);
  const timestamp = normalizeNumberishString(order.timestamp);
  const metadata =
    typeof order.metadata === "string" ? order.metadata.trim() : "";
  const builder = typeof order.builder === "string" ? order.builder.trim() : "";
  if (
    !salt ||
    !tokenId ||
    !makerAmount ||
    !takerAmount ||
    !timestamp ||
    !metadata ||
    !builder
  ) {
    return null;
  }

  const signature =
    typeof order.signature === "string" ? order.signature.trim() : "";
  if (!signature) return null;

  return {
    salt,
    maker,
    signer,
    tokenId,
    makerAmount,
    takerAmount,
    side: side === "BUY" ? 0 : 1,
    signatureType,
    timestamp,
    metadata,
    builder,
    signature,
  };
}

function buildPolymarketSignedOrderPayloads(input: {
  order: Record<string, unknown>;
  side: PolymarketSide;
  signature: string;
}): {
  clobOrder: Record<string, unknown>;
  hashOrder: NormalizedPolymarketOrderV2;
} {
  const signedOrder = { ...input.order, signature: input.signature };
  const hashOrder = normalizeOrderForHash(signedOrder, input.side);
  if (!hashOrder) {
    throw tradingError({
      code: "invalid_trade_request",
      message: "Signed Polymarket order is missing required hash fields.",
      venue: "polymarket",
    });
  }
  return {
    clobOrder: normalizeOrderForPayload(signedOrder, input.side),
    hashOrder,
  };
}

function derivePriceAndSize(
  order: Record<string, unknown>,
  side: PolymarketSide,
): { price: number | null; size: number | null } {
  const makerAmount = parseInteger(order.makerAmount);
  const takerAmount = parseInteger(order.takerAmount);
  if (!makerAmount || !takerAmount) return { price: null, size: null };
  if (makerAmount === 0n || takerAmount === 0n) {
    return { price: null, size: null };
  }

  const price =
    side === "BUY"
      ? Number(makerAmount) / Number(takerAmount)
      : Number(takerAmount) / Number(makerAmount);

  const sizeMicro = side === "BUY" ? takerAmount : makerAmount;
  const size = Number(sizeMicro) / 10 ** POLY_DECIMALS;

  if (!Number.isFinite(price) || !Number.isFinite(size)) {
    return { price: null, size: null };
  }

  return { price, size };
}

function normalizePolymarketOrderForPrivyPolicy(
  order: Record<string, unknown>,
): Record<string, unknown> {
  const normalized = { ...order };
  for (const field of ["side", "signatureType"] as const) {
    const value = normalizeNumberishString(order[field]);
    if (value !== null) normalized[field] = value;
  }
  return normalized;
}

function randomPolymarketOrderSalt(): string {
  return crypto.randomInt(1, Date.now()).toString();
}

async function signPolymarketOrder(input: {
  action: PolymarketSide;
  candidate: PolymarketFunderCandidate;
  exchangeAddress: string;
  orderDomainVersion?: PolymarketOrderDomainVersion;
  order: Record<string, unknown>;
  signer: string;
  walletId: string;
}): Promise<string> {
  const appDomain = buildPolymarketOrderDomain(
    input.exchangeAddress,
    input.orderDomainVersion,
  );
  const signingOrder = normalizePolymarketOrderForPrivyPolicy(input.order);
  const walletClient = createServerWalletClient();

  if (input.candidate.signatureType === 3) {
    const typedData = {
      domain: appDomain,
      types: POLYMARKET_TYPED_DATA_SIGN_TYPES,
      primaryType: "TypedDataSign",
      message: {
        contents: signingOrder,
        name: "DepositWallet",
        version: "1",
        chainId: POLYGON_CHAIN_ID,
        verifyingContract: input.candidate.funder,
        salt: ZERO_BYTES32,
      },
    };
    const innerSignature = await signEvmTypedData({
      action: input.action,
      walletClient,
      walletId: input.walletId,
      signer: input.signer,
      typedData,
    });
    return wrapDepositWalletOrderSignature({
      appDomain,
      innerSignature,
      message: signingOrder,
    });
  }

  if (input.candidate.signatureType !== 2) {
    throw tradingError({
      code: "insufficient_readiness",
      message: "Unsupported Polymarket funder signature mode.",
      venue: "polymarket",
    });
  }

  return signEvmTypedData({
    action: input.action,
    walletClient,
    walletId: input.walletId,
    signer: input.signer,
    typedData: {
      domain: appDomain,
      types: POLYMARKET_ORDER_TYPES,
      primaryType: "Order",
      message: signingOrder,
    },
  });
}

export async function submitPolymarketClientSignedOrder(input: {
  onIdentified?: (orderHash: string, exchangeAddress: string) => Promise<void>;
  onAccepted?: (orderId: string) => Promise<void>;
  /** Internal callers can durably claim the exact hash at the send boundary. */
  beforeSubmit?: (orderHash: string) => Promise<void>;
  onDefinitiveRejection?: () => Promise<void>;
  assertTelegramAppHandoffV2Scope?: TelegramAppHandoffV2ScopeAssertion;
  body: PolymarketClientOrderBody;
  log?: PolymarketRouteLogger | null;
  pool: ApiTradingApplicationServiceInput["pool"];
  signer: string;
  userId: string;
}): Promise<PolymarketClientSignedOrderResult> {
  const signer = input.signer;
  if (!signer.startsWith("0x")) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Polymarket order placement requires an EVM wallet address",
      },
    };
  }

  const side = normalizeOrderSide(input.body.order.side);
  if (!side) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Order side must be BUY/SELL (or 0/1)",
      },
    };
  }
  const fundingReservation =
    input.body.fundingOperationId && input.body.fundingReservationId
      ? {
          operationId: input.body.fundingOperationId,
          reservationId: input.body.fundingReservationId,
        }
      : null;
  const directHandoffBinding =
    input.body.telegramAppHandoffId &&
    input.body.telegramAppHandoffPlanFingerprint
      ? {
          handoffId: input.body.telegramAppHandoffId,
          planFingerprint: input.body.telegramAppHandoffPlanFingerprint,
        }
      : null;
  if (
    Boolean(input.body.fundingOperationId) !==
    Boolean(input.body.fundingReservationId)
  ) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error:
          "fundingOperationId and fundingReservationId must be provided together",
      },
    };
  }
  if (
    Boolean(input.body.telegramAppHandoffId) !==
    Boolean(input.body.telegramAppHandoffPlanFingerprint)
  ) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error:
          "telegramAppHandoffId and telegramAppHandoffPlanFingerprint must be provided together",
      },
    };
  }
  if (fundingReservation && side !== "BUY") {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: "Funding reservations can only be linked to buys" },
    };
  }
  if (
    !(await venueLifecycleAllowsTradingAction(input.pool, "polymarket", side))
  ) {
    input.log?.warn?.(
      { side, reason: "venue_trading_disabled" },
      "Polymarket order rejected before submission",
    );
    return {
      ok: false,
      statusCode: 409,
      payload: { error: "Polymarket trading action is temporarily disabled" },
    };
  }

  const creds = await AuthService.getVenueCredentials(
    input.userId,
    "polymarket",
    signer,
  );
  if (!creds?.apiKey || !creds.apiSecret || !creds.apiPassphrase) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Polymarket credentials not found (connect first)",
      },
    };
  }

  const order = input.body.order;
  const funder = creds.funderAddress ?? signer;
  const walletValidation = validatePolymarketOrderWallets({
    order,
    selectedSigner: signer,
    configuredFunder: funder,
  });
  if (!walletValidation.ok) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: walletValidation.error },
    };
  }

  const positionWalletAddress =
    typeof input.body.positionWalletAddress === "string" &&
    input.body.positionWalletAddress.trim()
      ? input.body.positionWalletAddress.trim()
      : null;
  if (positionWalletAddress && side === "SELL") {
    const normalizedPositionWallet = positionWalletAddress.toLowerCase();
    if (
      normalizedPositionWallet !== signer.toLowerCase() &&
      normalizedPositionWallet !== funder.toLowerCase()
    ) {
      return {
        ok: false,
        statusCode: 400,
        payload: {
          error:
            "positionWalletAddress must match the signer or Polymarket funder",
        },
      };
    }
  }

  const orderType = normalizeOrderTypeForClob(input.body.orderType);
  if (
    input.body.postOnly === true &&
    (orderType === "FOK" || orderType === "FAK")
  ) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: "postOnly is only supported for GTC/GTD orders" },
    };
  }
  const orderTokenId = extractTokenId(order);
  if (!isPolymarketOrderPayloadV2(order)) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error:
          "Polymarket CLOB V1 order payloads are no longer supported. Build and sign a CLOB V2 order with timestamp, metadata, and builder fields.",
      },
    };
  }

  const feePolicySnapshot = await resolvePolymarketFeePolicySnapshot(
    input.pool,
  );
  const builderValidation = validatePolymarketOrderBuilderCodeForConfig(
    typeof order.builder === "string" ? order.builder : null,
    {
      active: feePolicySnapshot.collectionMode === "builder",
      builderCode: feePolicySnapshot.builderCode,
      takerFeeBps: feePolicySnapshot.builderTakerFeeBps,
      makerFeeBps: feePolicySnapshot.builderMakerFeeBps,
    },
  );
  if (!builderValidation.ok) {
    return {
      ok: false,
      statusCode: 400,
      payload: { error: builderValidation.error },
    };
  }

  const marketInfo = orderTokenId
    ? await fetchPolymarketMarketInfo(input.pool, { tokenId: orderTokenId })
    : null;
  let assetContext: PolymarketAssetContext | null;
  try {
    assetContext = await resolvePolymarketOrderAssetContext(
      input.pool,
      orderTokenId ?? "",
      marketInfo,
      input.body,
    );
  } catch (error) {
    if (error instanceof PolymarketAssetContextError) {
      input.log?.warn?.(
        { side, reason: error.code },
        "Polymarket order rejected before submission",
      );
      return {
        ok: false,
        statusCode: 409,
        payload: {
          error:
            "Polymarket asset identity changed or is unavailable. Refresh before signing.",
          code: error.code,
        },
      };
    }
    throw error;
  }
  const normalizedOrder = normalizeOrderForPayload(order, side);
  const normalizedForHash = normalizeOrderForHash(order, side);
  if (normalizedOrder.expiration == null) {
    normalizedOrder.expiration = "0";
  }
  const orderPayload = normalizedForHash ?? normalizedOrder;

  const exchangeAddress =
    (assetContext?.exchangeAddress ??
      (typeof input.body.exchangeAddress === "string" &&
        input.body.exchangeAddress.trim())) ||
    exchangeAddressForNegRisk(
      input.body.negRisk ?? marketInfo?.neg_risk ?? null,
    ) ||
    env.polymarketExchangeAddress;

  if (!normalizedForHash) {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Order payload is missing required hash fields",
      },
    };
  }
  const fundingMarketId =
    assetContext?.marketId ?? marketInfo?.unified_market_id ?? null;
  // Persist this canonical lookup key before a direct provider call. A
  // transport loss is then reconcilable instead of becoming an unbound intent.
  const orderHash = computePolymarketOrderHashV2({
    exchangeAddress,
    orderDomainVersion: assetContext?.orderDomainVersion,
    order: normalizedForHash,
  });
  await input.onIdentified?.(orderHash, exchangeAddress);
  if (directHandoffBinding && orderType !== "FOK") {
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "A Telegram Mini App direct trade must use FOK order type",
      },
    };
  }
  const { price, size } = derivePriceAndSize(order, side);
  if (side === "SELL") {
    const requestedSharesRaw = parseBigIntValue(normalizedForHash.makerAmount);
    const sellTokenId = normalizedForHash.tokenId;
    if (!requestedSharesRaw || requestedSharesRaw <= 0n || !sellTokenId) {
      return {
        ok: false,
        statusCode: 400,
        payload: { error: "Polymarket sell order quantity is invalid." },
      };
    }
    if (!directHandoffBinding) {
      const availability = await resolvePolymarketAvailablePositionRaw({
        pool: input.pool,
        signer,
        tokenId: sellTokenId,
        userId: input.userId,
        assetContext,
      });
      if (availability.availableRaw < requestedSharesRaw) {
        input.log?.warn?.(
          {
            side,
            reason: POLYMARKET_SELL_BALANCE_CHANGED_CODE,
            requestedSharesRaw: requestedSharesRaw.toString(),
            availableSharesRaw: availability.availableRaw.toString(),
            balanceSharesRaw: availability.balanceRaw.toString(),
            lockedSharesRaw: availability.lockedRaw.toString(),
          },
          "Polymarket order rejected before submission",
        );
        return {
          ok: false,
          statusCode: 409,
          payload: {
            error: "Polymarket position balance changed",
            code: POLYMARKET_SELL_BALANCE_CHANGED_CODE,
            tokenId: sellTokenId,
            owner: availability.funder,
            availableSharesRaw: availability.availableRaw.toString(),
            requestedSharesRaw: requestedSharesRaw.toString(),
            availableShares: ethers.formatUnits(availability.availableRaw, 6),
            requestedShares: ethers.formatUnits(requestedSharesRaw, 6),
          },
        };
      }
    }
  }
  let limitValidationContext:
    | Awaited<ReturnType<typeof loadPolymarketQuoteContext>>
    | undefined;
  if (side === "BUY" && (orderType === "GTC" || orderType === "GTD")) {
    try {
      limitValidationContext = await loadPolymarketQuoteContext(input.pool, {
        tokenId: normalizedForHash.tokenId,
        assetContext: assetContext ?? undefined,
      });
      const validation = validatePolymarketLimitBuy({
        orderType,
        side,
        postOnly: input.body.postOnly === true,
        makerAmountRaw: BigInt(normalizedForHash.makerAmount),
        takerAmountRaw: BigInt(normalizedForHash.takerAmount),
        context: limitValidationContext,
      });
      if (validation && !validation.valid) {
        return {
          ok: false,
          statusCode: 400,
          payload: {
            code: "polymarket_limit_validation_rejected",
            error:
              validation.code === "below_marketable_buy_notional"
                ? "This immediately executable limit Buy requires at least $1 before fees. Increase the shares or change the limit price."
                : "This limit Buy is below the market minimum shares.",
            limitOrderValidation: validation,
          },
        };
      }
    } catch {
      return {
        ok: false,
        statusCode: 503,
        payload: {
          code: "polymarket_limit_validation_unavailable",
          error:
            "Could not verify the limit order minimum. No order was submitted. Try again.",
        },
      };
    }
  }
  const payload = {
    order: normalizedOrder,
    owner: creds.apiKey,
    orderType,
    ...(input.body.postOnly === true ? { postOnly: true } : {}),
    ...(input.body.deferExec !== undefined
      ? { deferExec: input.body.deferExec }
      : {}),
  };
  const clobCreds = {
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    apiPassphrase: creds.apiPassphrase,
  };
  let directHandoffSubmission: TelegramAppHandoffV2DirectTradeSubmission | null =
    null;
  if (directHandoffBinding) {
    if (!fundingMarketId || !normalizedForHash) {
      return {
        ok: false,
        statusCode: 409,
        payload: { error: "Telegram handoff market binding is unavailable" },
      };
    }
    directHandoffSubmission = {
      ...(assetContext ? { assetContext } : {}),
      action: side === "SELL" ? "sell" : "buy",
      executionKind: "clob",
      marketId: fundingMarketId,
      outcomeTokenId: normalizedForHash.tokenId,
      receiveRaw: normalizedForHash.takerAmount,
      signer,
      spendRaw: normalizedForHash.makerAmount,
      venue: "polymarket",
    };
    try {
      if (!fundingReservation) {
        if (!input.assertTelegramAppHandoffV2Scope) {
          throw new Error("sealed handoff scope cannot be verified");
        }
        await claimTelegramAppHandoffV2DirectTradeSubmission(input.pool, {
          assertCurrentScope: input.assertTelegramAppHandoffV2Scope,
          binding: directHandoffBinding,
          reconcileKeys: { orderHash, tradeType: "clob" },
          recoveryPayload: {
            assetContext,
            action: side,
            exchangeAddress,
            feePolicySnapshot,
            kind: "polymarket",
            orderHash,
            // Recovery persists a proven provider order; it never resubmits
            // this payload, so a marker avoids retaining a client signature.
            orderPayload: { recovered: true },
            orderType: "FOK",
            positionWalletAddress: funder,
            price,
            requiredSpendRaw: normalizedForHash.makerAmount,
            size,
            tokenId: normalizedForHash.tokenId,
          },
          ...(side === "SELL"
            ? {
                readSellPositionAvailableRaw: async () =>
                  (
                    await resolvePolymarketAvailablePositionRaw({
                      pool: input.pool,
                      signer,
                      tokenId: normalizedForHash.tokenId,
                      userId: input.userId,
                      assetContext,
                    })
                  ).availableRaw.toString(),
              }
            : {}),
          submission: directHandoffSubmission,
          userId: input.userId,
        });
      }
    } catch (error) {
      return {
        ok: false,
        statusCode: 409,
        payload: {
          error:
            error instanceof Error
              ? "Telegram handoff is no longer valid for this trade"
              : "Telegram handoff is no longer valid for this trade",
        },
      };
    }
  }
  let fundingConsumerIntent: ReturnType<
    typeof buildFundingTradeConsumerIntent
  > | null = null;
  if (fundingReservation) {
    if (!fundingMarketId) {
      return {
        ok: false,
        statusCode: 409,
        payload: { error: "Funding reservation market binding is unavailable" },
      };
    }
    try {
      const makerAmountRaw = parseBigIntValue(normalizedForHash.makerAmount);
      const takerAmountRaw = parseBigIntValue(normalizedForHash.takerAmount);
      const fundingQuoteContext =
        limitValidationContext ??
        (await loadPolymarketQuoteContext(input.pool, {
          tokenId: normalizedForHash.tokenId,
          assetContext: assetContext ?? undefined,
          logWarn: (details) =>
            input.log?.warn?.(
              details,
              "Failed to load Polymarket platform fee curve for funded order",
            ),
        }));
      const currentBuilderValidation =
        validatePolymarketOrderBuilderCodeForConfig(normalizedForHash.builder, {
          active:
            fundingQuoteContext.feePolicySnapshot.collectionMode === "builder",
          builderCode: fundingQuoteContext.feePolicySnapshot.builderCode,
          takerFeeBps: fundingQuoteContext.feePolicySnapshot.builderTakerFeeBps,
          makerFeeBps: fundingQuoteContext.feePolicySnapshot.builderMakerFeeBps,
        });
      const requiredSpendRaw =
        makerAmountRaw && takerAmountRaw && currentBuilderValidation.ok
          ? calculatePolymarketSignedBuyRequiredSpendRaw({
              context: fundingQuoteContext,
              makerAmountRaw,
              orderType,
              postOnly: input.body.postOnly === true,
              takerAmountRaw,
            })
          : null;
      if (!requiredSpendRaw) {
        throw new FundingPersistenceError(
          "invalid_state_transition",
          "funded Polymarket order fee-inclusive spend is unavailable",
        );
      }
      const submittedFundingConsumerIntent = buildFundingTradeConsumerIntent({
        venueId: "polymarket",
        marketId: fundingMarketId,
        marketContextId: normalizedForHash.tokenId,
        spend: {
          asset: {
            networkId: "evm:137",
            assetId: env.polymarketUsdcAddress,
            decimals: POLY_DECIMALS,
          },
          raw: requiredSpendRaw.toString(),
        },
      });
      const reservation = await fetchFundingConsumerReservationForUser(
        input.pool,
        {
          userId: input.userId,
          operationId: fundingReservation.operationId,
          expectedVenueAccountRef: normalizedForHash.maker,
        },
      );
      if (
        !reservation ||
        reservation.reservationId !== fundingReservation.reservationId ||
        compareFundingTradeConsumerIntentToConfirmedBound(
          reservation.consumerIntent,
          submittedFundingConsumerIntent,
        ) !== "matched"
      ) {
        throw new FundingPersistenceError(
          "invalid_state_transition",
          "funding reservation does not cover submitted spend",
        );
      }
      // Claim the immutable fee-inclusive consumer identity that created the
      // reservation. The signed FOK order is separately constrained to the
      // same market/outcome and may spend less than that confirmed maximum.
      fundingConsumerIntent = reservation.consumerIntent;
      if (!directHandoffBinding || !directHandoffSubmission) {
        await assertFundingReservationReadyForTrade(input.pool, {
          userId: input.userId,
          link: fundingReservation,
          intent: fundingConsumerIntent,
        });
      } else if (!input.assertTelegramAppHandoffV2Scope) {
        throw new Error("sealed handoff scope cannot be verified");
      }
    } catch (error) {
      return {
        ok: false,
        statusCode: 409,
        payload: toPublicFundingTradeError(error),
      };
    }
  }

  let fundingTradeAttemptId: string | null = null;
  let fundingTradeClaimToken: string | null = null;
  if (fundingReservation) {
    if (!fundingConsumerIntent) {
      return {
        ok: false,
        statusCode: 409,
        payload: { error: "Funding reservation market binding is unavailable" },
      };
    }
    const marketId = fundingMarketId;
    if (!marketId) {
      return {
        ok: false,
        statusCode: 409,
        payload: { error: "Funding reservation market binding is unavailable" },
      };
    }
    const canonicalFingerprint = canonicalJsonHash({
      ...(assetContext?.protocolVersion === "v2" ? { assetContext } : {}),
      exchangeAddress: exchangeAddress.toLowerCase(),
      executionPath: "polymarket_clob",
      marketId,
      order: normalizedForHash,
      orderHash,
      orderType,
      postOnly: input.body.postOnly === true,
      signer: signer.toLowerCase(),
    });
    try {
      const claim = await claimFundingTradeAttemptForVenueConsumer(input.pool, {
        canonicalFingerprint,
        consumerIntent: fundingConsumerIntent,
        executionPath: "polymarket_clob",
        externalReference: orderHash,
        venueAccountRef: normalizedForHash.maker,
        handoff:
          directHandoffBinding &&
          directHandoffSubmission &&
          input.assertTelegramAppHandoffV2Scope
            ? {
                assertCurrentScope: input.assertTelegramAppHandoffV2Scope,
                binding: directHandoffBinding,
                submission: directHandoffSubmission,
              }
            : null,
        idempotencyKey: `polymarket-clob:${orderHash}`,
        marketId,
        operationId: fundingReservation.operationId,
        reservationId: fundingReservation.reservationId,
        userId: input.userId,
        venueId: "polymarket",
      });
      if (!claim.claimed) {
        return {
          ok: false,
          statusCode: 409,
          payload: {
            error:
              "This funding reservation already has a trade attempt that must reconcile.",
          },
        };
      }
      fundingTradeAttemptId = claim.attempt.id;
      fundingTradeClaimToken = claim.attempt.claimToken;
    } catch (error) {
      return {
        ok: false,
        statusCode: 409,
        payload: toPublicFundingTradeError(error),
      };
    }
  }

  if (fundingReservation && fundingTradeAttemptId && fundingTradeClaimToken) {
    try {
      await markFundingTradeAttemptSubmissionStarted(input.pool, {
        userId: input.userId,
        operationId: fundingReservation.operationId,
        reservationId: fundingReservation.reservationId,
        attemptId: fundingTradeAttemptId,
        claimToken: fundingTradeClaimToken,
      });
    } catch (error) {
      return {
        ok: false,
        statusCode: 409,
        payload: toPublicFundingTradeError(error),
      };
    }
  }

  let upstream: Awaited<ReturnType<typeof submitPolymarketClobOrderWithRetry>>;
  let copyKey: string | null = null;
  let copyAttempt: RetainedCopyAttempt | null = null;
  if (input.body.sourceRef) {
    if (!assetContext || !fundingMarketId || !normalizedForHash)
      return {
        ok: false,
        statusCode: 409,
        payload: {
          error: "Copy instrument identity is unavailable",
          code: "source_instrument_unavailable",
        },
      };
    try {
      copyKey = await retainClientCopyBeforeSubmission(input.pool, {
        sourceRef: input.body.sourceRef,
        userId: input.userId,
        walletAddress: signer,
        venue: "polymarket",
        marketId: fundingMarketId,
        tokenId: assetContext.assetId,
        outcome: assetContext.outcomeIndex === 0 ? "YES" : "NO",
        action: side,
        amount: rawDecimal(BigInt(normalizedForHash.makerAmount), 6),
        idempotencyKey: input.body.copyIdempotencyKey,
        providerReference: `polymarket:137:${exchangeAddress.toLowerCase()}:${orderHash.toLowerCase()}`,
        preparedFingerprint: orderHash.toLowerCase(),
        assetContext,
        orderType,
        positionOwner: funder,
        onRetained: (attempt) => {
          copyAttempt = attempt;
        },
      });
    } catch (error) {
      if (fundingReservation && fundingTradeAttemptId)
        await releaseFundingReservationForDefinitiveTradeFailure(input.pool, {
          userId: input.userId,
          link: fundingReservation,
          tradeAttemptId: fundingTradeAttemptId,
          outcomeReason: "copy_pre_submit_rejected",
          errorCode: "copy_authorization_failed",
          broadcastMayHaveOccurred: false,
        });
      return {
        ok: false,
        statusCode: 409,
        payload: {
          error: "Copy could not be authorized",
          code:
            error instanceof Error && "code" in error
              ? String(error.code)
              : "copy_authorization_failed",
        },
      };
    }
  }
  await input.beforeSubmit?.(orderHash);
  try {
    upstream = await submitPolymarketClobOrderWithRetry({
      address: signer,
      body: payload,
      creds: clobCreds,
      singleAttempt: Boolean(input.beforeSubmit),
      log: input.log,
      logContext: {
        signer,
        funder,
        tokenId: orderTokenId,
        orderType,
        orderHash,
      },
    });
  } catch (error) {
    if (fundingTradeAttemptId) {
      await recordFundingTradeAttemptOutcome(input.pool, {
        userId: input.userId,
        attemptId: fundingTradeAttemptId,
        outcome: "ambiguous",
        externalReference: orderHash,
        errorCode: "polymarket_submit_state_unknown",
        broadcastMayHaveOccurred: true,
      });
    }
    throw error;
  }

  await notifyPolymarketDefinitiveRejection(upstream, async () => {
    await input.onDefinitiveRejection?.();
    if (copyAttempt)
      await markCopyDefinitiveProviderRejection(
        input.pool,
        input.userId,
        copyAttempt,
      );
  });
  if (!upstream.ok) {
    if (
      await invalidatePolymarketCredentialsForInvalidApiKey({
        userId: input.userId,
        signer,
        endpoint: "order",
        upstream,
        log: input.log,
      })
    ) {
      if (
        directHandoffBinding &&
        directHandoffSubmission &&
        !fundingReservation
      ) {
        await failTelegramAppHandoffV2DirectTradeSubmission(input.pool, {
          binding: directHandoffBinding,
          reason: {
            code: POLYMARKET_CREDENTIALS_INVALID_CODE,
            message: "Polymarket trading credentials were rejected.",
          },
          submission: directHandoffSubmission,
          userId: input.userId,
        });
      }
      if (fundingReservation && fundingTradeAttemptId) {
        await releaseFundingReservationForDefinitiveTradeFailure(input.pool, {
          userId: input.userId,
          link: fundingReservation,
          tradeAttemptId: fundingTradeAttemptId,
          outcomeReason: "trade_rejected",
          errorCode: POLYMARKET_CREDENTIALS_INVALID_CODE,
          externalReference: orderHash,
          broadcastMayHaveOccurred: true,
        });
      }
      return {
        ok: false,
        statusCode: 401,
        payload: {
          error: "Reconnect Polymarket to refresh trading credentials.",
          code: POLYMARKET_CREDENTIALS_INVALID_CODE,
          reconnectRequired: true,
          status: upstream.status,
          payload: upstream.payload,
        },
      };
    }

    const upstreamMessage = extractPolymarketUpstreamMessage(upstream.payload);
    const tradingPaused = isPolymarketTradingPausedResponse({
      message: upstreamMessage,
      status: upstream.status,
    });
    input.log?.warn?.(
      {
        upstreamStatus: upstream.status,
        reason: tradingPaused
          ? "trading_paused"
          : isPolymarketDepositWalletRequiredMessage(upstreamMessage)
            ? "deposit_wallet_required"
            : /FOK_ORDER_NOT_FILLED_ERROR|(?:cannot|can't|couldn't|could not) be fully filled|no orders found to match/i.test(
                  upstreamMessage ?? "",
                )
              ? "fok_no_fill"
              : /INVALID_ORDER_NOT_ENOUGH_BALANCE|(?:not enough|insufficient) (?:balance|allowance)/i.test(
                    upstreamMessage ?? "",
                  )
                ? "insufficient_balance_or_allowance"
                : "upstream_rejected",
        side,
        orderType,
      },
      "Polymarket order placement upstream failed",
    );
    const responseStatus = tradingPaused
      ? 503
      : upstream.status >= 500
        ? 502
        : upstream.status >= 400
          ? upstream.status
          : 400;
    const definitiveRejection = tradingPaused || upstream.status < 500;
    if (fundingReservation && fundingTradeAttemptId) {
      if (!definitiveRejection) {
        await recordFundingTradeAttemptOutcome(input.pool, {
          userId: input.userId,
          attemptId: fundingTradeAttemptId,
          outcome: "ambiguous",
          externalReference: orderHash,
          errorCode: "polymarket_submit_state_unknown",
          broadcastMayHaveOccurred: true,
        });
      } else {
        await releaseFundingReservationForDefinitiveTradeFailure(input.pool, {
          userId: input.userId,
          link: fundingReservation,
          tradeAttemptId: fundingTradeAttemptId,
          outcomeReason: "trade_rejected",
          errorCode: tradingPaused
            ? POLYMARKET_TRADING_PAUSED_CODE
            : "polymarket_trade_rejected",
          externalReference: orderHash,
          broadcastMayHaveOccurred: !tradingPaused,
          ...(tradingPaused
            ? {
                handoffFailure: {
                  code: POLYMARKET_TRADING_PAUSED_CODE,
                  message: POLYMARKET_TRADING_PAUSED_MESSAGE,
                },
              }
            : {}),
        });
      }
    }
    if (
      directHandoffBinding &&
      directHandoffSubmission &&
      !fundingReservation &&
      definitiveRejection
    ) {
      await failTelegramAppHandoffV2DirectTradeSubmission(input.pool, {
        binding: directHandoffBinding,
        reason: {
          code: tradingPaused
            ? POLYMARKET_TRADING_PAUSED_CODE
            : "polymarket_trade_rejected",
          message: tradingPaused
            ? POLYMARKET_TRADING_PAUSED_MESSAGE
            : `Polymarket rejected the sealed ${side === "SELL" ? "Sell" : "Buy"} before accepting it.`,
        },
        submission: directHandoffSubmission,
        userId: input.userId,
      });
    }
    return {
      ok: false,
      statusCode: responseStatus,
      payload: {
        error: tradingPaused
          ? POLYMARKET_TRADING_PAUSED_MESSAGE
          : /invalid amount for a marketable BUY order/i.test(
                upstreamMessage ?? "",
              )
            ? "Order not placed. An immediately executable Buy requires at least $1 before fees."
            : "Polymarket order placement failed",
        ...(definitiveRejection ? { code: "polymarket_trade_rejected" } : {}),
        ...(tradingPaused
          ? {
              code: POLYMARKET_TRADING_PAUSED_CODE,
              message: POLYMARKET_TRADING_PAUSED_MESSAGE,
              retryable: true,
            }
          : isPolymarketDepositWalletRequiredMessage(upstreamMessage)
            ? {
                code: "polymarket_deposit_wallet_required",
                message:
                  "This Polymarket wallet must trade through its deposit wallet. Configure the deposit wallet funder and retry.",
              }
            : {}),
        status: upstream.status,
        payload: upstream.payload,
      },
    };
  }

  if (isRecord(upstream.payload) && upstream.payload.success === false) {
    if (
      directHandoffBinding &&
      directHandoffSubmission &&
      !fundingReservation
    ) {
      await failTelegramAppHandoffV2DirectTradeSubmission(input.pool, {
        binding: directHandoffBinding,
        reason: {
          code: "polymarket_trade_rejected",
          message: `Polymarket rejected the sealed ${side === "SELL" ? "Sell" : "Buy"} before accepting it.`,
        },
        submission: directHandoffSubmission,
        userId: input.userId,
      });
    }
    if (fundingReservation && fundingTradeAttemptId) {
      await releaseFundingReservationForDefinitiveTradeFailure(input.pool, {
        userId: input.userId,
        link: fundingReservation,
        tradeAttemptId: fundingTradeAttemptId,
        outcomeReason: "trade_rejected",
        errorCode: "polymarket_trade_rejected",
        externalReference: orderHash,
        broadcastMayHaveOccurred: true,
      });
    }
    return {
      ok: false,
      statusCode: 400,
      payload: {
        error: "Polymarket order rejected",
        code: "polymarket_trade_rejected",
        payload: upstream.payload,
      },
    };
  }

  const venueOrderId = extractOrderId(upstream.payload);
  if (!venueOrderId) {
    if (fundingTradeAttemptId) {
      await recordFundingTradeAttemptOutcome(input.pool, {
        userId: input.userId,
        attemptId: fundingTradeAttemptId,
        outcome: "ambiguous",
        externalReference: orderHash,
        errorCode: "polymarket_order_id_missing",
        broadcastMayHaveOccurred: true,
      });
    }
    return {
      ok: false,
      statusCode: 502,
      payload: {
        error: "Polymarket order placed but no orderId returned",
        payload: upstream.payload,
      },
    };
  }

  const tokenId = extractTokenId(order);
  const statusRaw =
    extractPolymarketOrderStatus(upstream.payload) ?? "submitted";
  await input.onAccepted?.(venueOrderId);
  const immediateFill = extractPolymarketImmediateFill({
    payload: upstream.payload,
    side,
    status: statusRaw,
    fallbackPrice: price,
    fallbackSize: size,
  });
  const shouldConfirmImmediateExecution =
    (orderType === "FOK" || orderType === "FAK") &&
    (isImmediateExecutionStatus(statusRaw) ||
      immediateFill?.fromPayload === true);

  let status = statusRaw;
  if (shouldConfirmImmediateExecution) {
    const makerAmount = parseBigIntValue(normalizedForHash.makerAmount);
    if (makerAmount != null && makerAmount > 0n) {
      try {
        const execution = await waitForPolymarketExecutionConfirmation({
          exchangeAddress,
          orderHash,
          makerAmount,
          orderPayloadVersion:
            resolvePolymarketOrderPayloadVersion(orderPayload),
        });
        status = execution?.hasExecution
          ? "matched"
          : POLYMARKET_UNCONFIRMED_STATUS;
      } catch (error) {
        input.log?.warn?.(
          {
            error,
            userId: input.userId,
            signer,
            funder,
            tokenId,
            orderHash,
          },
          "Polymarket submit-time on-chain confirmation failed",
        );
        status = POLYMARKET_UNCONFIRMED_STATUS;
      }
    } else {
      status = POLYMARKET_UNCONFIRMED_STATUS;
    }
  }

  if (
    fundingReservation &&
    fundingTradeAttemptId &&
    isPolymarketClobNoFillTerminalStatus(status)
  ) {
    await releaseFundingReservationForDefinitiveTradeFailure(input.pool, {
      userId: input.userId,
      link: fundingReservation,
      tradeAttemptId: fundingTradeAttemptId,
      outcomeReason: "trade_no_fill",
      errorCode: "trade_no_fill",
      externalReference: orderHash,
      broadcastMayHaveOccurred: true,
    });
  }

  const stored = await storeOrder(input.pool, {
    userId: input.userId,
    walletAddress: funder,
    signerAddress: signer,
    venue: "polymarket",
    venueOrderId,
    tokenId,
    side,
    orderType,
    price,
    size,
    status,
    errorMessage: null,
    rawError: null,
    orderPayload: assetContext
      ? { ...orderPayload, assetContext }
      : orderPayload,
    orderPayloadVersion: resolvePolymarketOrderPayloadVersion(orderPayload),
    orderHash,
    feeBps: null,
    feeAuth: null,
    feeAuthSig: null,
    feeCollectorAddress: null,
    feeDeadline: null,
    feePolicySnapshot,
    fundingReservation: isPolymarketClobNoFillTerminalStatus(status)
      ? null
      : fundingReservation,
    fundingTradeAttemptId: isPolymarketClobNoFillTerminalStatus(status)
      ? null
      : fundingTradeAttemptId,
    telegramAppHandoffV2DirectTrade:
      directHandoffBinding && directHandoffSubmission && !fundingReservation
        ? { ...directHandoffBinding, ...directHandoffSubmission }
        : null,
  }).catch(async (error) => {
    if (
      fundingTradeAttemptId &&
      !isPolymarketClobNoFillTerminalStatus(status)
    ) {
      await recordFundingTradeAttemptOutcome(input.pool, {
        userId: input.userId,
        attemptId: fundingTradeAttemptId,
        outcome: "ambiguous",
        externalReference: orderHash,
        errorCode: "polymarket_local_persistence_failed",
        broadcastMayHaveOccurred: true,
      }).catch(() => {});
    }
    throw error;
  });
  const referralFirstTrade =
    stored.kind === "stored" && status === "matched"
      ? await tryRecordReferralFirstTradeConversion(input.pool, {
          userId: input.userId,
          venue: "polymarket",
          status,
          sourceType: "order",
          sourceId: venueOrderId,
          txHash: orderHash,
          logger: input.log,
        })
      : null;

  if (copyKey && stored.kind === "stored") {
    await linkPersistedCopy(input.pool, {
      userId: input.userId,
      idempotencyKey: copyKey,
      persisted: {
        venue: "polymarket",
        orderId: stored.order.id,
        executionId: null,
        venueOrderId,
        status,
      },
    }).catch(() =>
      input.log?.warn?.(
        { userId: input.userId, code: "copy_link_pending" },
        "Copy linkage requires reconciliation",
      ),
    );
  }

  if (
    stored.kind === "stored" &&
    status === "matched" &&
    tokenId &&
    immediateFill
  ) {
    const optimisticPositionWalletAddress =
      side === "SELL" && positionWalletAddress ? positionWalletAddress : funder;
    try {
      await applyOptimisticPositionTrade(input.pool, {
        userId: input.userId,
        walletAddress: optimisticPositionWalletAddress,
        venue: "polymarket",
        tokenId,
        side,
        shares: immediateFill.shares,
        notionalUsd: immediateFill.notionalUsd,
        assetContext: assetContext ?? undefined,
      });
    } catch (error) {
      input.log?.warn?.(
        {
          error,
          userId: input.userId,
          walletAddress: optimisticPositionWalletAddress,
          funder,
          tokenId,
          side,
        },
        "Polymarket optimistic position update failed",
      );
    }
  }

  void createNotificationSafe(
    input.pool,
    buildOrderNotification({
      userId: input.userId,
      venue: "polymarket",
      status,
      action: side,
      size,
      price,
      orderId: venueOrderId,
      tokenId,
      walletAddress: funder,
      assetContext: assetContext ?? undefined,
    }),
    input.log as never,
  );

  return {
    ok: true,
    payload: {
      ok: true,
      venue: "polymarket",
      orderId: venueOrderId,
      orderHash,
      status,
      stored: stored.kind,
      referralFirstTrade: referralFirstTrade ?? undefined,
      payload: upstream.payload,
    },
  };
}

// Only the ordinary HTTP FOK path needs this journal. Funded, Copy, house
// trader and sealed handoffs have their own execution fences.
export async function submitPolymarketHttpOrder(
  input: Parameters<typeof submitPolymarketClientSignedOrder>[0],
  submit = submitPolymarketClientSignedOrder,
): Promise<PolymarketClientSignedOrderResult> {
  const { body, pool: db, signer, userId } = input;
  if (
    body.orderType !== "FOK" ||
    body.fundingReservationId ||
    body.sourceRef ||
    body.telegramAppHandoffId
  )
    return submit(input);
  let hash = "";
  let claimed = false;
  let rejected = false;
  const side = normalizeOrderSide(body.order.side);
  const normalized = side ? normalizeOrderForHash(body.order, side) : null;
  const binding: DirectFokKey["binding"] =
    normalized && side
      ? {
          maker: normalized.maker.toLowerCase(),
          tokenId: normalized.tokenId,
          side,
          makerAmount: normalized.makerAmount,
        }
      : undefined;
  // For clients which supplied the signing domain, even an early config or
  // wallet validation failure can be correlated with the actual signed hash.
  const suppliedDomain =
    body.assetContext?.exchangeAddress ?? body.exchangeAddress;
  if (normalized && suppliedDomain) {
    try {
      hash = computePolymarketOrderHashV2({
        order: normalized,
        exchangeAddress: suppliedDomain,
        orderDomainVersion: body.assetContext?.orderDomainVersion,
      });
    } catch {
      /* The original validator supplies the public invalid-order error. */
    }
  }
  const key = (): DirectFokKey => ({
    userId,
    signer,
    orderHash: hash,
    binding,
  });
  const existing = new Error("direct FOK already recorded");
  const readView = async () =>
    directFokView(
      hash,
      (await readDirectFok(db, key())) ?? { state: "unknown", orderId: null },
    );
  const fromView = (
    view: Awaited<ReturnType<typeof readView>>,
  ): PolymarketClientSignedOrderResult => {
    if ((view.state === "accepted" || view.state === "filled") && view.orderId)
      return {
        ok: true,
        payload: {
          ...view,
          ok: true,
          venue: "polymarket",
          orderId: view.orderId,
          status: view.state === "filled" ? "matched" : "submitted",
          stored: "existing",
          payload: null,
        },
      };
    return {
      ok: false,
      statusCode: 409,
      payload: {
        ...view,
        code:
          view.nextAction === "new_review"
            ? "polymarket_previous_order_closed"
            : "polymarket_submit_state_unknown",
        error:
          view.nextAction === "new_review"
            ? "The previous attempt is closed. Review a new order."
            : "Check the original order before placing another.",
      },
    };
  };
  const replay = async () => fromView(await readView());
  try {
    const result = await submit({
      ...input,
      onIdentified: async (identified, exchange) => {
        hash = identified;
        if (binding) binding.exchangeAddress = exchange;
        if (await readDirectFok(db, key())) throw existing;
      },
      beforeSubmit: async () => {
        claimed = await claimDirectFok(db, key(), "unknown");
        if (!claimed) throw existing;
      },
      onDefinitiveRejection: async () => {
        await advanceDirectFok(db, key(), { state: "no_fill", orderId: null });
        rejected = true;
      },
      onAccepted: async (orderId) => {
        if (orderId.toLowerCase() !== hash.toLowerCase())
          throw new Error("unexpected Polymarket order ID");
        await advanceDirectFok(db, key(), { state: "accepted", orderId });
      },
    });
    if (!hash) return result;
    if (!result.ok) {
      if (!claimed) {
        if (!(await claimDirectFok(db, key(), "not_submitted")))
          return replay();
      } else if (
        !rejected &&
        result.payload.code === POLYMARKET_TRADING_PAUSED_CODE &&
        isSimplePolymarketPause(result.payload.payload)
      ) {
        await advanceDirectFok(db, key(), { state: "no_fill", orderId: null });
        rejected = true;
      } else if (!rejected) {
        return replay();
      }
      const view = await readView();
      if (view.state !== (claimed ? "no_fill" : "not_submitted"))
        return fromView(view);
      return {
        ...result,
        payload: { ...result.payload, ...view },
      };
    }
    // A closed label alone does not say how much executed. An exact lookup
    // distinguishes a closed order with missing size from a proven zero fill.
    const state = result.payload.status === "matched" ? "filled" : "accepted";
    if (state !== "accepted")
      await advanceDirectFok(db, key(), {
        state,
        orderId: result.payload.orderId,
      });
    const view = await readView();
    if (view.state !== state || view.orderId !== result.payload.orderId)
      return fromView(view);
    return {
      ...result,
      payload: {
        ...result.payload,
        ...view,
        orderId: result.payload.orderId,
      },
    };
  } catch (error) {
    if (error === existing || claimed) return replay();
    throw error;
  }
}

function isSimplePolymarketPause(payload: unknown) {
  // Do not discard an order ID, positive fill or duplicate/acceptance signal
  // just because one of the provider's fields mentions a maintenance pause.
  const message =
    typeof payload === "string"
      ? payload
      : isRecord(payload) && Object.keys(payload).length === 1
        ? (payload.error ?? payload.message)
        : null;
  return (
    typeof message === "string" &&
    isPolymarketTradingPausedResponse({ status: 503, message })
  );
}

export async function getPolymarketDirectFokStatus(
  db: DbQuery,
  k: DirectFokKey,
  readers = {
    credentials: AuthService.getVenueCredentials.bind(AuthService),
    venue: fetchPolymarketOrderByHash,
    chain: fetchPolymarketOrderStatusV2,
  },
) {
  const prior = await readDirectFok(db, k);
  if (prior && prior.state !== "unknown" && prior.state !== "accepted")
    return directFokView(k.orderHash, prior);
  const orderId = prior?.orderId ?? k.orderHash;
  const credentials = await readers.credentials(
    k.userId,
    "polymarket",
    k.signer,
  );
  let result = prior ?? { state: "unknown" as const, orderId: null };
  if (
    credentials?.apiKey &&
    credentials.apiSecret &&
    credentials.apiPassphrase
  ) {
    const { apiKey, apiSecret, apiPassphrase } = credentials;
    const upstream = await readers
      .venue({
        baseUrl: env.polymarketClobBase,
        timeoutMs: 5000,
        address: k.signer,
        creds: { apiKey, apiSecret, apiPassphrase },
        orderHash: orderId,
      })
      .catch(() => null);
    if (upstream?.ok)
      result = observeDirectFok(
        prior,
        upstream.order,
        orderId,
        prior?.binding?.maker ?? credentials.funderAddress ?? k.signer,
      );
  }
  if (result.state === "filled" || prior?.binding?.exchangeAddress) {
    // Match POST semantics: a venue match alone does not prove settlement.
    // A legacy exact owned match may predate the journal; its exchange was
    // not retained, so only check the known Polygon exchange deployments.
    const { exchangeV2, negRiskExchangeV2, exchangeV3 } =
      POLYMARKET_PROTOCOL_CONTRACTS;
    const contracts = [exchangeV2, negRiskExchangeV2, exchangeV3].filter(
      (addr) =>
        !prior?.binding?.exchangeAddress ||
        addr.toLowerCase() === prior.binding.exchangeAddress.toLowerCase(),
    );
    const confirmed = await Promise.all(
      contracts.map(async (exchangeAddress) => {
        const chain = await readers
          .chain({
            exchangeAddress,
            orderHash: k.orderHash,
            rpcUrl: env.polygonRpcUrl,
            timeoutMs: env.polygonRpcTimeoutMs,
          })
          .catch(() => null);
        if (!chain) return false;
        if (result.state !== "filled")
          return chain.filled && chain.remaining === 0n;
        return prior?.binding?.makerAmount
          ? summarizePolymarketV2OnchainOrderExecution({
              ...chain,
              makerAmount: BigInt(prior.binding.makerAmount),
            }).hasExecution
          : chain.filled && chain.remaining === 0n;
      }),
    );
    if (confirmed.includes(true)) result = { state: "filled", orderId };
    else if (result.state === "filled") result = { state: "accepted", orderId };
  }
  if (
    result !== prior &&
    result.state !== "unknown" &&
    result.state !== prior?.state
  ) {
    // Remember affirmative venue evidence even for a legacy lookup. A late
    // original HTTP POST then encounters this fence instead of dispatching.
    if (!prior) await claimDirectFok(db, k, "unknown");
    await advanceDirectFok(db, k, result);
    result = (await readDirectFok(db, k)) ?? {
      state: "unknown",
      orderId: null,
    };
  }
  return directFokView(k.orderHash, result);
}

async function resolveReadinessAssetContext(
  db: DbQuery,
  requested: unknown,
  targetRequested?: unknown,
) {
  const direct = parsePolymarketAssetContext(requested);
  const target = parsePolymarketAssetContext(targetRequested);
  if (
    (requested != null && !direct) ||
    (targetRequested != null && !target) ||
    (direct && target && !canonicalJsonEqual(direct, target))
  )
    throw new PolymarketAssetContextError(
      "Invalid or inconsistent reviewed asset context.",
    );
  const context = direct ?? target;
  if (!context) return null;
  return resolvePolymarketAssetContext(
    db as Pool,
    context.assetId,
    await fetchPolymarketMarketInfo(db as Pool, { tokenId: context.assetId }),
    context,
  );
}

function resolveReadinessOutcome(
  target: NonNullable<TradingReadinessInput["target"]>,
  assetContext?: PolymarketAssetContext | null,
) {
  const context =
    parsePolymarketAssetContext(target.assetContext) ?? assetContext;
  return normalizeSide(
    target.outcome ?? (context?.outcomeIndex === 1 ? "NO" : "YES"),
  );
}

async function getReadiness(
  ctx: ApiTradingApplicationServiceInput,
  input: TradingReadinessInput,
): Promise<TradingReadiness> {
  const walletId =
    input.executionAuthorization?.privyWalletId?.trim() ??
    input.privyWalletId?.trim() ??
    "";
  if (!walletId) {
    return readiness("polymarket", capabilities, {
      ok: false,
      code: "insufficient_readiness",
      message: "Selected wallet is missing a Privy wallet id.",
      setupRequired: true,
    });
  }
  if (!hasServerWalletClientConfig()) {
    return readiness("polymarket", capabilities, {
      ok: false,
      code: "insufficient_readiness",
      message: "Server-side Privy wallet authorization is not configured.",
      setupRequired: true,
    });
  }
  if (input.walletChain !== "ethereum" || !input.walletAddress) {
    return readiness("polymarket", capabilities, {
      ok: false,
      code: "insufficient_readiness",
      message: "Polymarket bot trading requires a verified EVM Trading Wallet.",
      setupRequired: true,
    });
  }
  if (
    !(await verifyLinkedWallet({
      pool: ctx.pool,
      userId: input.actor.userId,
      walletAddress: input.walletAddress,
      walletChain: input.walletChain,
    }))
  ) {
    return readiness("polymarket", capabilities, {
      ok: false,
      code: "insufficient_readiness",
      message: "Selected wallet is no longer linked and verified.",
      setupRequired: true,
    });
  }
  let targetMarket: Awaited<ReturnType<typeof loadMarketForVenue>> | null =
    null;
  let targetAssetContext: PolymarketAssetContext | null = null;
  if (input.assetContext != null) {
    try {
      targetAssetContext = await resolveReadinessAssetContext(
        ctx.pool,
        input.assetContext,
        input.target?.assetContext,
      );
    } catch {
      return readiness("polymarket", capabilities, {
        ok: false,
        code: "polymarket_protocol_setup_required",
        message: "Refresh the reviewed trade or position before wallet setup.",
        setupRequired: true,
      });
    }
  }
  if (input.target?.marketId) {
    targetMarket = await loadMarketForVenue(
      ctx.pool,
      input.target.marketId,
      "polymarket",
    );
    if (!isOrderable(targetMarket)) {
      return readiness("polymarket", capabilities, {
        ok: false,
        code: "market_not_orderable",
        message: "Market is not currently open for orders.",
      });
    }
    try {
      const outcome = resolveReadinessOutcome(input.target, targetAssetContext);
      const selected = selectPolymarketTradeAsset({
        action: input.action ?? "BUY",
        assetContext: input.target.assetContext ?? targetAssetContext,
        currentTokenId: tokenForSide(targetMarket, outcome),
        marketId: targetMarket.id,
        outcomeIndex: outcome === "YES" ? 0 : 1,
        targetTokenId: input.target.tokenId,
      });
      const targetTokenId = selected.tokenId;
      const marketInfo = await fetchPolymarketMarketInfo(ctx.pool, {
        tokenId: targetTokenId,
      });
      targetAssetContext = await resolvePolymarketAssetContext(
        ctx.pool,
        targetTokenId,
        marketInfo,
        selected.assetContext ??
          polymarketContextFromMarketInfo(marketInfo, targetTokenId),
      );
      if (targetAssetContext?.protocolVersion === "v2") {
        await resolvePolymarketBotPolicyFundingCapability("v2");
      }
    } catch {
      return readiness("polymarket", capabilities, {
        ok: false,
        code: "polymarket_protocol_setup_required",
        message:
          "Refresh this market or complete its protocol-specific wallet setup in the app.",
        setupRequired: true,
      });
    }
  }

  const signer = toChecksumAddress(input.walletAddress);
  if (!signer) {
    return readiness("polymarket", capabilities, {
      ok: false,
      code: "invalid_trade_request",
      message: "Polymarket bot trading requires a valid EVM address.",
    });
  }
  let setupState: Awaited<
    ReturnType<typeof resolveEmbeddedPolymarketEnsureReadyState>
  >;
  try {
    setupState = await resolveEmbeddedPolymarketEnsureReadyState({
      signer,
      protocolVersion: targetAssetContext?.protocolVersion,
      action: input.action ?? "BUY",
      userId: input.actor.userId,
      walletId,
    });
  } catch (error) {
    ctx.logger?.warn?.(
      { error, userId: input.actor.userId, walletAddress: signer },
      "Polymarket bot setup readiness check failed",
    );
    return readiness("polymarket", capabilities, {
      ok: false,
      code: "insufficient_readiness",
      message: "Polymarket setup status is unavailable.",
      setupRequired: true,
    });
  }
  const canAutoRepair = Boolean(
    input.executionAuthorization?.privyUserId?.trim(),
  );
  const storedFunder =
    setupState.effectiveDistinctFunder ??
    setupState.credsInfo?.funderAddress ??
    null;
  const funderInspection = await inspectPolymarketFunderReadiness({
    deriveFunders: () =>
      derivePolymarketFunders({
        signer,
        storedFunder,
        includeMagicProxy: true,
      }),
    onError: (error) =>
      ctx.logger?.warn?.(
        { error, userId: input.actor.userId, walletAddress: signer },
        "Polymarket bot funder readiness check failed",
      ),
    // Legacy approvals are not authority for PM/V3. The selected generation's
    // exact allowance/operator checks run below before readiness is granted.
    setupApprovalsReady: setupState.setupApprovalsReady,
    storedFunder,
  });
  if (funderInspection.readiness) return funderInspection.readiness;
  const { funderCandidate, funderExecutionKind } = funderInspection;
  const creds = await AuthService.getVenueCredentials(
    input.actor.userId,
    "polymarket",
    signer,
  );
  if (!creds?.apiKey || !creds.apiSecret || !creds.apiPassphrase) {
    return polymarketCredentialMissingReadiness(canAutoRepair);
  }
  const l2Creds: PolymarketL2Credentials = {
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    apiPassphrase: creds.apiPassphrase,
  };
  if (input.action === "SELL") {
    if (
      !env.privyPolymarketBotSellPolicyId &&
      !env.privyPolymarketBotBuySellPolicyId
    ) {
      return readiness("polymarket", capabilities, {
        ok: false,
        code: "privy_sell_policy_not_configured",
        message: "Polymarket SELL policy is not configured.",
        setupRequired: true,
      });
    }
    if (funderCandidate.signatureType !== 3) {
      return readiness("polymarket", capabilities, {
        ok: false,
        code: "polymarket_deposit_wallet_required",
        message: "Telegram sells require a canonical DepositWallet.",
        setupRequired: true,
      });
    }
    if (!targetMarket || !input.target) {
      return readiness("polymarket", capabilities, { ok: true });
    }
    try {
      const tokenId =
        targetAssetContext?.assetId ??
        tokenForSide(targetMarket, normalizeSide(input.target.outcome));
      const [availability, approvalSnapshot] = await Promise.all([
        resolvePolymarketAvailablePositionRaw({
          pool: ctx.pool,
          signer,
          tokenId,
          userId: input.actor.userId,
          assetContext: targetAssetContext,
        }),
        fetchPolymarketOnchainSnapshot({
          rpcUrl: env.polygonRpcUrl,
          timeoutMs: env.polygonRpcTimeoutMs,
          signer,
          funder: funderCandidate.funder,
          includeSignerUsdc: false,
          includeFeeCollectorNonce: false,
          includeProtocolV2: targetAssetContext?.protocolVersion === "v2",
        }),
      ]);
      const negRisk =
        (targetAssetContext?.negRisk ??
          readPolymarketNegRiskFromMarket(targetMarket)) === true;
      if (
        targetAssetContext?.protocolVersion === "v2"
          ? !approvalSnapshot.protocolV2?.okExchange
          : negRisk
            ? !approvalSnapshot.okNegRisk
            : !approvalSnapshot.okExchange
      ) {
        return readiness("polymarket", capabilities, {
          ok: false,
          code: "polymarket_sell_approval_missing",
          message:
            "DepositWallet position approval is missing for this exchange.",
          setupRequired: true,
        });
      }
      if (availability.availableRaw > 0n) {
        return readiness("polymarket", capabilities, { ok: true });
      }
      return readiness("polymarket", capabilities, {
        ok: false,
        code: "polymarket_no_sellable_position",
        message: "No unlocked shares are available to sell.",
      });
    } catch (error) {
      ctx.logger?.warn?.(
        { error, userId: input.actor.userId, walletAddress: signer },
        "Polymarket bot sell readiness check failed",
      );
      return readiness("polymarket", capabilities, {
        ok: false,
        code: "insufficient_readiness",
        message: "Polymarket position balance is unavailable.",
      });
    }
  }
  try {
    const fundingRouterPolicy =
      await resolvePolymarketBotPolicyFundingCapability(
        targetAssetContext?.protocolVersion,
      );
    const funds = await resolvePolymarketMaxSpendFunds({
      allowMissingRouterPusdApproval:
        input.actor.kind === "telegram_bot" &&
        fundingRouterPolicy.controllerPusdApprovalEnabled,
      creds: l2Creds,
      funder: funderCandidate.funder,
      funderExecutionKind,
      fundingCapRaw: fundingRouterPolicy.fundingMaxRaw,
      protocolVersion: targetAssetContext?.protocolVersion,
      negRisk:
        targetAssetContext?.negRisk ??
        (targetMarket ? readPolymarketNegRiskFromMarket(targetMarket) : null),
      pool: ctx.pool,
      signer,
      userId: input.actor.userId,
    });
    return evaluatePolymarketFundsReadiness({
      buyApprovalOk: funds.buyApproval.ok,
      controlledFundsRaw:
        funds.funderPusdAvailableRaw +
        funds.funderUsdceRaw +
        funds.signerPusdTopUpRaw +
        funds.signerUsdceTopUpRaw,
      executableFundsRaw: funds.executableFundsRaw,
    });
  } catch (error) {
    ctx.logger?.warn?.(
      {
        error: error instanceof Error ? error.message : String(error),
        errorName: error instanceof Error ? error.name : null,
        userId: input.actor.userId,
        walletAddress: signer,
      },
      "Polymarket bot executable funds check failed",
    );
    return readiness("polymarket", capabilities, {
      ok: false,
      code: "insufficient_readiness",
      message: "Polymarket balances are unavailable.",
      setupRequired: true,
    });
  }
}

type PolymarketCredentialRepairDependencies = {
  createCredentials: typeof AuthService.createOrUpdateVenueCredentials;
  createWalletClient: typeof createServerWalletClient;
  deriveFunders: typeof derivePolymarketFunders;
  getCredentials: typeof AuthService.getVenueCredentials;
  nonce: () => number;
  nowMs: () => number;
  requestCredentials: typeof requestPolymarketCredentials;
  resolveState: typeof resolveEmbeddedPolymarketEnsureReadyState;
  signTypedData: typeof signEvmTypedData;
};

const polymarketCredentialRepairDependencies: PolymarketCredentialRepairDependencies =
  {
    createCredentials: AuthService.createOrUpdateVenueCredentials,
    createWalletClient: createServerWalletClient,
    deriveFunders: derivePolymarketFunders,
    getCredentials: AuthService.getVenueCredentials,
    nonce: () => crypto.randomInt(1_000_000_000),
    nowMs: () => Date.now(),
    requestCredentials: requestPolymarketCredentials,
    resolveState: resolveEmbeddedPolymarketEnsureReadyState,
    signTypedData: signEvmTypedData,
  };

async function repairPolymarketCredentials(
  input: {
    signer: string;
    userId: string;
    walletId: string;
    protocolVersion?: PolymarketProtocolVersion;
    action?: TradeSide;
  },
  dependencies: PolymarketCredentialRepairDependencies = polymarketCredentialRepairDependencies,
): Promise<{ sideEffects: EnsureReadinessResult["sideEffects"] }> {
  const state = await dependencies.resolveState({
    signer: input.signer,
    userId: input.userId,
    walletId: input.walletId,
    protocolVersion: input.protocolVersion,
    action: input.action,
  });
  const funders = await dependencies.deriveFunders({
    signer: input.signer,
    storedFunder:
      state.effectiveDistinctFunder ?? state.credsInfo?.funderAddress ?? null,
    includeMagicProxy: true,
  });
  if (!funders.recommended || !state.setupApprovalsReady) {
    throw tradingError({
      code: "insufficient_readiness",
      message:
        "Polymarket deposit wallet and approvals must be completed in Hunch.",
      venue: "polymarket",
    });
  }
  const existingCreds = await dependencies.getCredentials(
    input.userId,
    "polymarket",
    input.signer,
  );
  if (
    existingCreds?.apiKey &&
    existingCreds.apiSecret &&
    existingCreds.apiPassphrase
  ) {
    return { sideEffects: [] };
  }
  const timestamp = Math.floor(dependencies.nowMs() / 1_000).toString();
  const nonce = dependencies.nonce();
  const signature = await dependencies.signTypedData({
    walletClient: dependencies.createWalletClient(),
    walletId: input.walletId,
    signer: input.signer,
    typedData: buildEmbeddedPolymarketConnectPayload({
      signer: input.signer,
      timestamp,
      nonce,
    }),
  });
  const { apiKey, apiSecret, passphrase } =
    await dependencies.requestCredentials({
      walletAddress: input.signer,
      signature,
      timestamp,
      nonce,
    });
  await dependencies.createCredentials(
    input.userId,
    input.signer,
    "polymarket",
    apiKey,
    apiSecret,
    {
      passphrase,
      ...(state.effectiveDistinctFunder
        ? { funderAddress: state.effectiveDistinctFunder }
        : {}),
    },
  );
  return { sideEffects: ["credential"] };
}

async function ensureReadiness(
  ctx: ApiTradingApplicationServiceInput,
  input: EnsureReadinessInput,
): Promise<EnsureReadinessResult> {
  const initial = input.existingReadiness ?? (await getReadiness(ctx, input));
  if (initial.executable || initial.repair?.kind !== "auto") {
    return { readiness: initial, changed: false, sideEffects: [] };
  }

  const signer = toChecksumAddress(input.walletAddress);
  const walletId =
    input.executionAuthorization?.privyWalletId?.trim() ??
    input.privyWalletId?.trim() ??
    "";
  if (!signer || !walletId) {
    return { readiness: initial, changed: false, sideEffects: [] };
  }

  const sideEffects: EnsureReadinessResult["sideEffects"] = [];
  let repairError: unknown = null;
  try {
    let protocolVersion: PolymarketProtocolVersion | undefined = (
      await resolveReadinessAssetContext(
        ctx.pool,
        input.assetContext,
        input.target?.assetContext,
      )
    )?.protocolVersion;
    if (input.target?.marketId) {
      const market = await loadMarketForVenue(
        ctx.pool,
        input.target.marketId,
        "polymarket",
      );
      const outcome = resolveReadinessOutcome(input.target, input.assetContext);
      const selected = selectPolymarketTradeAsset({
        action: input.action ?? "BUY",
        assetContext: input.target.assetContext ?? input.assetContext,
        currentTokenId: tokenForSide(market, outcome),
        marketId: market.id,
        outcomeIndex: outcome === "YES" ? 0 : 1,
        targetTokenId: input.target.tokenId,
      });
      const tokenId = selected.tokenId;
      const marketInfo = await fetchPolymarketMarketInfo(ctx.pool, { tokenId });
      protocolVersion = (
        await resolvePolymarketAssetContext(
          ctx.pool,
          tokenId,
          marketInfo,
          selected.assetContext ??
            polymarketContextFromMarketInfo(marketInfo, tokenId),
        )
      )?.protocolVersion;
      if (!protocolVersion)
        throw new Error("Polymarket protocol context is unavailable.");
    }
    await assertServerEvmWalletAuthorization({
      action: input.action ?? "BUY",
      protocolVersion,
      privyUserId: input.executionAuthorization?.privyUserId,
      signer,
      venue: "polymarket",
      walletId,
    });
    const execution = await runEmbeddedExecutionSingleFlight({
      key: buildEmbeddedExecutionSingleFlightKey(
        "polymarket-private",
        "embedded-ensure-ready",
        signer.toLowerCase(),
      ),
      run: () =>
        repairPolymarketCredentials({
          signer,
          protocolVersion,
          action: input.action ?? "BUY",
          userId: input.actor.userId,
          walletId,
        }),
    });
    for (const effect of execution.sideEffects) {
      if (!sideEffects.includes(effect)) sideEffects.push(effect);
    }
  } catch (error) {
    repairError = error;
  }

  const finalReadiness = await getReadiness(ctx, input).catch(() => initial);
  return {
    readiness: finalReadiness,
    changed: sideEffects.length > 0,
    sideEffects,
    raw: {
      ...(repairError
        ? {
            error:
              repairError instanceof Error
                ? repairError.message
                : "Readiness repair failed",
          }
        : {}),
    },
  };
}

async function quote(
  ctx: ApiTradingApplicationServiceInput,
  input: TradeQuoteInput,
): Promise<TradeQuote> {
  const intent = input.intent;
  const market = await loadMarketForVenue(
    ctx.pool,
    intent.target.marketId,
    "polymarket",
  );
  const side = normalizeSide(intent.outcome ?? intent.target.outcome);
  const selected = selectPolymarketTradeAsset({
    action: intent.action,
    assetContext: intent.target.assetContext,
    currentTokenId: tokenForSide(market, side),
    marketId: market.id,
    outcomeIndex: side === "YES" ? 0 : 1,
    targetTokenId: intent.target.tokenId,
  });
  const tokenId = selected.tokenId;
  if (!isOrderable(market)) {
    throw tradingError({
      code: "invalid_trade_request",
      message: "Market is not open for orders.",
      venue: "polymarket",
    });
  }
  const quoteContext = await loadPolymarketQuoteContext(ctx.pool, {
    tokenId,
    assetContext: selected.assetContext,
    logWarn: (args) =>
      ctx.logger?.warn?.(args, "Polymarket bot quote context warning"),
  });
  const action = intent.action;
  const hintedAvailableSharesRaw =
    action === "SELL" && isRecord(intent.raw)
      ? parseBigIntValue(
          readString(intent.raw.availableSharesRaw) ??
            (typeof intent.raw.availableSharesRaw === "number"
              ? intent.raw.availableSharesRaw
              : null),
        )
      : null;
  const sellAvailability =
    action === "SELL"
      ? hintedAvailableSharesRaw != null
        ? {
            availableRaw: hintedAvailableSharesRaw,
            balanceRaw: hintedAvailableSharesRaw,
            funder: intent.walletAddress,
            lockedRaw: 0n,
          }
        : await resolvePolymarketAvailablePositionRaw({
            pool: ctx.pool,
            signer: intent.walletAddress,
            tokenId,
            userId: intent.actor.userId,
            assetContext: quoteContext.assetContext,
          })
      : null;
  const requestedSharesRaw =
    action === "SELL" ? readPolymarketSharesAmountRaw(intent) : null;
  if (
    requestedSharesRaw != null &&
    sellAvailability &&
    requestedSharesRaw > sellAvailability.availableRaw
  ) {
    throw tradingError({
      code: "invalid_trade_request",
      message: "Requested shares exceed the available Polymarket position.",
      venue: "polymarket",
    });
  }
  const quoteOptions = isRecord(intent.raw) ? intent.raw : {};
  const budgetUsd =
    intent.actor.kind === "telegram_bot" &&
    action === "BUY" &&
    quoteOptions.strictSlippage === true &&
    typeof quoteOptions.telegramBudgetUsd === "number"
      ? quoteOptions.telegramBudgetUsd
      : null;
  const orderQuote =
    budgetUsd != null
      ? quotePolymarketMarketBuyWithinBudget({
          tokenId,
          context: quoteContext,
          budgetRaw: ethers.parseUnits(budgetUsd.toFixed(6), 6),
          executableFundsRaw:
            typeof quoteOptions.telegramExecutableFundsUsd === "number" &&
            Number.isFinite(quoteOptions.telegramExecutableFundsUsd) &&
            quoteOptions.telegramExecutableFundsUsd >= 0
              ? BigInt(
                  Math.floor(
                    quoteOptions.telegramExecutableFundsUsd * 1_000_000,
                  ),
                )
              : undefined,
          // Keep a $1 nominal floor; do not assume a locally sized sub-dollar
          // FOK is accepted. The book's resting share minimum is unrelated.
          minimumNominalRaw: 1_000_000n,
          slippageBps: intent.slippageBps ?? 100,
        })
      : calculatePolymarketQuote({
          tokenId,
          side: action,
          orderType: "FOK",
          amountType: action === "SELL" ? "shares" : "usd",
          amountUsdInput: action === "BUY" ? amountUsd(intent) : null,
          amountSharesRawInput: requestedSharesRaw,
          slippageBps: intent.slippageBps ?? 100,
          strictSlippage: quoteOptions.strictSlippage === true,
          context: quoteContext,
        });
  const raw: PolymarketBotQuoteRaw = {
    ...orderQuote,
    feePolicySnapshot: quoteContext.feePolicySnapshot,
  };
  return {
    venue: "polymarket",
    target: {
      ...intent.target,
      tokenId,
      ...(quoteContext.assetContext
        ? { assetContext: quoteContext.assetContext }
        : {}),
      raw: { market },
    },
    action,
    amount:
      budgetUsd == null
        ? intent.amount
        : { type: "usd", value: String(orderQuote.amountUsdUsed) },
    currentPrice: action === "BUY" ? orderQuote.bestAsk : orderQuote.bestBid,
    price: orderQuote.price,
    estimatedShares: orderQuote.size,
    estimatedNotionalUsd: orderQuote.amountUsdUsed,
    availableShares:
      sellAvailability == null
        ? null
        : Number(sellAvailability.availableRaw) / USDC_SCALE,
    maxSpendUsd:
      action === "BUY"
        ? orderQuote.totalRequiredUsdcRaw != null
          ? Number(orderQuote.totalRequiredUsdcRaw) / USDC_SCALE
          : orderQuote.amountUsdUsed
        : null,
    minimumReceiveUsd: action === "SELL" ? orderQuote.amountUsdUsed : null,
    minReceiveShares: action === "BUY" ? orderQuote.size : null,
    minimumOrderSizeShares: orderQuote.orderMinSize,
    meetsVenueMinimum: orderQuote.violatesMinOrderSize !== true,
    fees: {
      platformFeeEstimateRaw: orderQuote.platformFeeEstimateRaw,
      builderFeeEstimateRaw: orderQuote.builderFeeEstimateRaw,
      totalFeeEstimateRaw: orderQuote.totalFeeEstimateRaw,
    },
    expiresAt: new Date(Date.now() + 30_000),
    raw,
  };
}

async function prepareTrade(
  ctx: ApiTradingApplicationServiceInput,
  input: PrepareTradeInput,
): Promise<PreparedTrade> {
  const intent = input.intent;
  const market = await loadMarketForVenue(
    ctx.pool,
    intent.target.marketId,
    "polymarket",
  );
  const side = normalizeSide(intent.outcome ?? intent.target.outcome);
  const signer = toChecksumAddress(intent.walletAddress);
  if (!signer) {
    throw tradingError({
      code: "invalid_trade_request",
      message: "Polymarket bot trading requires a valid EVM wallet.",
      venue: "polymarket",
    });
  }

  const creds = await AuthService.getVenueCredentials(
    intent.actor.userId,
    "polymarket",
    signer,
  );
  if (!creds?.apiKey || !creds.apiSecret || !creds.apiPassphrase) {
    throw tradingError({
      code: "insufficient_readiness",
      message: "Polymarket CLOB credentials are missing.",
      venue: "polymarket",
    });
  }
  const l2Creds: PolymarketL2Credentials = {
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    apiPassphrase: creds.apiPassphrase,
  };

  const funders = await derivePolymarketFunders({
    signer,
    storedFunder: creds.funderAddress ?? null,
    includeMagicProxy: true,
    bypassCodeCache: true,
  });
  const candidate = funders.recommended;
  if (!candidate) {
    throw tradingError({
      code: "insufficient_readiness",
      message: "Polymarket deposit wallet or Safe funder is not ready.",
      venue: "polymarket",
    });
  }

  let rawQuote =
    extractQuoteRaw<PolymarketBotQuoteRaw>(input.quote) ??
    ((await quote(ctx, { intent })).raw as PolymarketBotQuoteRaw);
  if (!isRecord(rawQuote)) {
    throw tradingError({
      code: "quote_unavailable",
      message: "Polymarket quote is unavailable.",
      venue: "polymarket",
    });
  }
  const action = intent.action;
  let feePolicySnapshot = readPolymarketFeePolicySnapshot(
    rawQuote.feePolicySnapshot,
  );
  if (
    rawQuote.makerAmount == null ||
    rawQuote.takerAmount == null ||
    !feePolicySnapshot
  ) {
    rawQuote = (await quote(ctx, { intent })).raw as PolymarketBotQuoteRaw;
    feePolicySnapshot = readPolymarketFeePolicySnapshot(
      isRecord(rawQuote) ? rawQuote.feePolicySnapshot : null,
    );
  }
  if (!feePolicySnapshot) {
    throw tradingError({
      code: "quote_unavailable",
      message: "Polymarket quote fee policy is unavailable.",
      venue: "polymarket",
    });
  }
  const selected = selectPolymarketTradeAsset({
    action,
    assetContext: intent.target.assetContext ?? rawQuote.assetContext,
    currentTokenId: tokenForSide(market, side),
    marketId: market.id,
    outcomeIndex: side === "YES" ? 0 : 1,
    targetTokenId: intent.target.tokenId ?? readString(rawQuote.tokenId),
  });
  const tokenId = selected.tokenId;
  const quoteAssetContext = inspectPolymarketBotQuoteAssetContext({
    action,
    marketId: market.id,
    tokenId,
    outcomeIndex: side === "YES" ? 0 : 1,
    rawQuote,
  });
  const assetContext = await resolvePolymarketOrderAssetContext(
    ctx.pool,
    tokenId,
    await fetchPolymarketMarketInfo(ctx.pool, { tokenId }),
    {
      assetContext:
        quoteAssetContext ??
        (selected.assetContext?.protocolVersion === "v1"
          ? selected.assetContext
          : undefined),
      exchangeAddress: readString(rawQuote.exchangeAddress),
      negRisk: readPolymarketNegRisk({ market, quote: rawQuote }),
    },
  );
  const exchangeAddress =
    assetContext?.exchangeAddress ??
    (readPolymarketNegRisk({ market, quote: rawQuote }) === true
      ? env.polymarketNegRiskExchangeAddress
      : env.polymarketExchangeAddress);
  if (
    selected.assetContext &&
    !canonicalJsonEqual(selected.assetContext, assetContext)
  )
    throw tradingError({
      code: "invalid_trade_request",
      message: "Polymarket quote changed its selected position ledger.",
      venue: "polymarket",
    });
  // Check V3 SELL signing coverage before signing; legacy SELL keeps its
  // existing independent path and does not acquire new funding requirements.
  if (action === "SELL" && assetContext?.protocolVersion === "v2") {
    await resolvePolymarketBotPolicyFundingCapability("v2");
  }
  const builderValidation = validatePolymarketOrderBuilderCodeForConfig(
    feePolicySnapshot.builderCode,
    {
      active: feePolicySnapshot.collectionMode === "builder",
      builderCode: feePolicySnapshot.builderCode,
      takerFeeBps: feePolicySnapshot.builderTakerFeeBps,
      makerFeeBps: feePolicySnapshot.builderMakerFeeBps,
    },
  );
  if (!builderValidation.ok) {
    throw tradingError({
      code: "invalid_trade_request",
      message: builderValidation.error,
      venue: "polymarket",
    });
  }
  let requiredSpendRawForFunding: bigint | null = null;
  if (action === "BUY") {
    const preparedQuote = inspectPolymarketPreparedQuote({
      candidate,
      rawQuote,
    });
    rawQuote = preparedQuote.rawQuote;
    feePolicySnapshot = preparedQuote.feePolicySnapshot;
    const { funderExecutionKind, requiredSpendRaw } = preparedQuote;
    requiredSpendRawForFunding = requiredSpendRaw;
    const fundingRouterPolicy =
      await resolvePolymarketBotPolicyFundingCapability(
        assetContext?.protocolVersion,
      );
    const canPrepareControllerPusdApproval =
      intent.actor.kind === "telegram_bot" && !intent.fundingReservation;
    // A durable Telegram FundingOperation proves the exact on-chain Deposit
    // Wallet credit, but Polymarket's CLOB balance may not reflect it yet.
    // Synchronize before the first executable-funds read; otherwise a just-ready
    // funding operation can be incorrectly rejected before submit.
    if (intent.actor.kind === "telegram_bot" && intent.fundingReservation) {
      await syncPolymarketCollateralAfterFunding({
        log: ctx.logger,
        signer,
        userId: intent.actor.userId,
      });
    }
    let setupBroadcastBoundaryEntered = false;
    const enterSetupBroadcastBoundary = async () => {
      if (setupBroadcastBoundaryEntered) return;
      await input.onBeforeSetupTransactionBroadcast?.();
      setupBroadcastBoundaryEntered = true;
    };
    let executableFunds = await resolvePolymarketMaxSpendFunds({
      allowMissingRouterPusdApproval:
        canPrepareControllerPusdApproval &&
        fundingRouterPolicy.controllerPusdApprovalEnabled,
      creds: l2Creds,
      funder: candidate.funder,
      funderExecutionKind,
      fundingCapRaw: fundingRouterPolicy.fundingMaxRaw,
      protocolVersion: assetContext?.protocolVersion,
      negRisk: readPolymarketNegRisk({ market, quote: rawQuote }),
      pool: ctx.pool,
      signer,
      userId: intent.actor.userId,
    });
    assertPolymarketPreparedFunds({
      buyApprovalOk: executableFunds.buyApproval.ok,
      executableFundsRaw: executableFunds.executableFundsRaw,
      requiredSpendRaw,
    });
    const needsControllerPusdApproval =
      canPrepareControllerPusdApproval &&
      fundingRouterPolicy.controllerPusdApprovalEnabled &&
      requiresPolymarketFundingRouterControllerPusdApproval({
        signer,
        funder: candidate.funder,
        funderExecutionKind,
        funds: executableFunds,
        requiredSpendRaw,
      });
    if (needsControllerPusdApproval) {
      if (!env.polymarketFundingRouterAddress) {
        throw tradingError({
          code: "insufficient_readiness",
          message: "Polymarket funding router is not configured.",
          venue: "polymarket",
        });
      }
      const fundingApprovalReferenceId = `hunch:tgfundapprove:${
        intent.id?.trim() ||
        crypto
          .createHash("sha256")
          .update(intent.idempotencyKey)
          .digest("hex")
          .slice(0, 32)
      }`.slice(0, 64);
      await assertServerEvmWalletAuthorization({
        action: "BUY",
        protocolVersion: assetContext?.protocolVersion,
        privyUserId: intent.executionAuthorization?.privyUserId,
        signer,
        venue: "polymarket",
        walletId: getPrivyWalletId(intent),
      });
      await executePolymarketSetupTransaction({
        kind: "approval",
        onBeforeBroadcast: enterSetupBroadcastBoundary,
        onSubmitted: input.onSetupTransactionSubmitted,
        referenceId: fundingApprovalReferenceId,
        signer,
        walletId: getPrivyWalletId(intent),
        transaction: {
          id: "polymarket-funding-router-controller-pusd-approval",
          label: "Polymarket funding router pUSD approval",
          to: env.polymarketUsdcAddress,
          data: ERC20_APPROVAL_INTERFACE.encodeFunctionData("approve", [
            env.polymarketFundingRouterAddress,
            POLYMARKET_FUNDING_ROUTER_MAX_APPROVAL_RAW,
          ]),
          value: "0x0",
          sponsor: true,
        },
      });
      executableFunds = await resolvePolymarketMaxSpendFunds({
        creds: l2Creds,
        funder: candidate.funder,
        funderExecutionKind,
        fundingCapRaw: fundingRouterPolicy.fundingMaxRaw,
        protocolVersion: assetContext?.protocolVersion,
        negRisk: readPolymarketNegRisk({ market, quote: rawQuote }),
        pool: ctx.pool,
        signer,
        userId: intent.actor.userId,
      });
      assertPolymarketPreparedFunds({
        buyApprovalOk: executableFunds.buyApproval.ok,
        executableFundsRaw: executableFunds.executableFundsRaw,
        requiredSpendRaw,
      });
    }
    const fundingPlan = buildPreparedPolymarketFundingPlan({
      signer,
      funder: candidate.funder,
      funderExecutionKind,
      funds: executableFunds,
      requiredSpendRaw,
    });
    if (fundingPlan) {
      // A funding reservation is authority for exactly one durable, validated
      // Router operation, never for an arbitrary setup transaction issued from
      // trade preparation. Router movement belongs to the
      // polymarket_deposit_pusd_fund_v1 profile; prepareTrade only prepares.
      const useLegacyTelegramFunding =
        intent.actor.kind === "telegram_bot" && !intent.fundingReservation;
      if (!useLegacyTelegramFunding) {
        throw tradingError({
          // The FundingOperation is already canonical and reserved for this
          // exact Buy. A just-finalized Deposit Wallet credit can take a short
          // time to appear in the CLOB's executable-balance read even after a
          // sync request. That is a venue-indexing delay, not a lost route or
          // a permanent wallet/setup failure.
          code: "funding_balance_pending",
          message:
            "Polymarket is still reflecting the confirmed funding balance.",
          venue: "polymarket",
        });
      }
      const fundingReferenceId = `hunch:tgfund:${
        intent.id?.trim() ||
        crypto
          .createHash("sha256")
          .update(intent.idempotencyKey)
          .digest("hex")
          .slice(0, 40)
      }`.slice(0, 64);
      await assertServerEvmWalletAuthorization({
        action: "BUY",
        protocolVersion: assetContext?.protocolVersion,
        privyUserId: intent.executionAuthorization?.privyUserId,
        signer,
        venue: "polymarket",
        walletId: getPrivyWalletId(intent),
      });
      await executePolymarketSetupTransaction({
        kind: "funding_router",
        onBeforeBroadcast: enterSetupBroadcastBoundary,
        onSubmitted: input.onSetupTransactionSubmitted,
        referenceId: fundingReferenceId,
        signer,
        walletId: getPrivyWalletId(intent),
        transaction: {
          id: "polymarket-funding-router",
          label: "Polymarket funding router",
          to: fundingPlan.routerAddress,
          data: fundingPlan.calldata,
          value: "0x0",
          sponsor: true,
        },
      });
      await syncPolymarketCollateralAfterFunding({
        log: ctx.logger,
        signer,
        userId: intent.actor.userId,
      });
      executableFunds = await resolvePolymarketMaxSpendFunds({
        allowMissingRouterPusdApproval:
          canPrepareControllerPusdApproval &&
          fundingRouterPolicy.controllerPusdApprovalEnabled,
        creds: l2Creds,
        funder: candidate.funder,
        funderExecutionKind,
        fundingCapRaw: fundingRouterPolicy.fundingMaxRaw,
        protocolVersion: assetContext?.protocolVersion,
        negRisk: readPolymarketNegRisk({ market, quote: rawQuote }),
        pool: ctx.pool,
        signer,
        userId: intent.actor.userId,
      });
    }
    assertPolymarketPreparedFunds({
      buyApprovalOk: executableFunds.buyApproval.ok,
      executableFundsRaw: executableFunds.funderPusdAvailableRaw,
      requiredSpendRaw,
    });
  } else {
    if (candidate.signatureType !== 3) {
      throw tradingError({
        code: "insufficient_readiness",
        message: "Telegram sells require a canonical DepositWallet.",
        venue: "polymarket",
      });
    }
    const requestedSharesRaw = parseBigIntValue(rawQuote.makerAmount);
    if (requestedSharesRaw == null || requestedSharesRaw <= 0n) {
      throw tradingError({
        code: "invalid_trade_request",
        message: "Polymarket sell amount is invalid.",
        venue: "polymarket",
      });
    }
    const availability = await resolvePolymarketAvailablePositionRaw({
      pool: ctx.pool,
      signer,
      tokenId,
      userId: intent.actor.userId,
      assetContext,
    });
    if (availability.funder.toLowerCase() !== candidate.funder.toLowerCase()) {
      throw tradingError({
        code: "insufficient_readiness",
        message: "Polymarket position wallet changed.",
        venue: "polymarket",
      });
    }
    if (requestedSharesRaw > availability.availableRaw) {
      throw tradingError({
        code: POLYMARKET_SELL_BALANCE_CHANGED_CODE,
        message: "Polymarket position balance changed before signing.",
        venue: "polymarket",
      });
    }
    const approvalSnapshot = await fetchPolymarketOnchainSnapshot({
      rpcUrl: env.polygonRpcUrl,
      timeoutMs: env.polygonRpcTimeoutMs,
      signer,
      funder: candidate.funder,
      includeSignerUsdc: false,
      includeFeeCollectorNonce: false,
      includeProtocolV2: assetContext?.protocolVersion === "v2",
    });
    const negRisk = readPolymarketNegRisk({ market, quote: rawQuote }) === true;
    if (
      assetContext?.protocolVersion === "v2"
        ? !approvalSnapshot.protocolV2?.okExchange
        : negRisk
          ? !approvalSnapshot.okNegRisk
          : !approvalSnapshot.okExchange
    ) {
      throw tradingError({
        code: "insufficient_readiness",
        message:
          "DepositWallet position approval is missing for this exchange.",
        venue: "polymarket",
      });
    }
    await assertServerEvmWalletAuthorization({
      action: "SELL",
      protocolVersion: assetContext?.protocolVersion,
      privyUserId: intent.executionAuthorization?.privyUserId,
      signer,
      venue: "polymarket",
      walletId: getPrivyWalletId(intent),
    });
  }

  const signerForPayload =
    candidate.signatureType === 3 ? candidate.funder : signer;
  const order = {
    salt: randomPolymarketOrderSalt(),
    maker: candidate.funder,
    signer: signerForPayload,
    tokenId,
    makerAmount: String(rawQuote.makerAmount),
    takerAmount: String(rawQuote.takerAmount),
    side: action === "BUY" ? 0 : 1,
    signatureType: candidate.signatureType,
    timestamp: Date.now().toString(),
    metadata: ZERO_BYTES32,
    builder: feePolicySnapshot.builderCode,
    expiration: "0",
  };
  const signature = await signPolymarketOrder({
    candidate,
    exchangeAddress,
    orderDomainVersion: assetContext?.orderDomainVersion,
    order,
    signer,
    action,
    walletId: getPrivyWalletId(intent),
  });
  const { clobOrder: orderPayload, hashOrder } =
    buildPolymarketSignedOrderPayloads({
      order,
      side: action,
      signature,
    });
  const orderHash = computePolymarketOrderHashV2({
    exchangeAddress,
    orderDomainVersion: assetContext?.orderDomainVersion,
    order: hashOrder,
  });

  return {
    preparedId: crypto.randomUUID(),
    venue: "polymarket",
    intent,
    quote: input.quote ?? null,
    authorizationMode: "embedded_privy_evm",
    authorizationRequests: [],
    reconcileKeys: {
      ...(assetContext ? { assetContext } : {}),
      funder: candidate.funder,
      idempotencyKey: intent.idempotencyKey,
      intentId: intent.id ?? null,
      orderHash,
      orderType: "FOK",
      signer,
      tokenId,
      venue: "polymarket",
    },
    venuePayload: {
      action,
      kind: "polymarket",
      exchangeAddress,
      assetContext,
      orderPayload,
      orderHash,
      orderType: "FOK",
      positionWalletAddress: candidate.funder,
      price: readNumber(rawQuote.price),
      requiredSpendRaw: requiredSpendRawForFunding?.toString() ?? null,
      size: readNumber(rawQuote.size),
      tokenId,
      feePolicySnapshot,
    } satisfies PolymarketPreparedPayload,
    expiresAt: new Date(Date.now() + 30_000),
  };
}

function extractPolymarketMessage(payload: unknown): string | null {
  if (typeof payload === "string" && payload.trim()) return payload.trim();
  if (!isRecord(payload)) return null;
  return readString(payload.error) ?? readString(payload.message);
}

function extractStatus(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const record = isRecord(payload.order) ? payload.order : payload;
  return readString(record.status) ?? readString(record.executionStatus);
}

async function submitPreparedTrade(
  ctx: ApiTradingApplicationServiceInput,
  input: SubmitPreparedTradeInput,
): Promise<SubmitResult> {
  const prepared = input.prepared;
  const payload = parsePreparedPayload<PolymarketPreparedPayload>(
    prepared,
    "polymarket",
  );
  // Never infer a stored prepared order's generation from the current market.
  // Its quote/signing identity and EIP-712 hash are the broadcast authority.
  const storedContext = readPolymarketStoredOrderContext({
    tokenId: payload.tokenId,
    assetContext: payload.assetContext,
  });
  if (
    storedContext &&
    ((prepared.intent.target.marketId != null &&
      storedContext.marketId !== prepared.intent.target.marketId) ||
      storedContext.exchangeAddress.toLowerCase() !==
        payload.exchangeAddress.toLowerCase())
  ) {
    throw new PolymarketAssetContextError(
      "Prepared Polymarket order identity is inconsistent.",
    );
  }
  const normalizedHashOrder = normalizeOrderForHash(
    payload.orderPayload,
    payload.action,
  );
  if (
    !normalizedHashOrder ||
    normalizedHashOrder.tokenId !== payload.tokenId ||
    normalizeOrderSide(payload.orderPayload.side) !== payload.action ||
    !validatePolymarketOrderWallets({
      order: payload.orderPayload,
      selectedSigner: prepared.intent.walletAddress,
      configuredFunder: payload.positionWalletAddress,
    }).ok
  ) {
    throw new PolymarketAssetContextError(
      "Prepared Polymarket order payload is inconsistent.",
    );
  }
  const recomputedHash = computePolymarketOrderHashV2({
    exchangeAddress: payload.exchangeAddress,
    orderDomainVersion: storedContext?.orderDomainVersion,
    order: normalizedHashOrder,
  });
  if (recomputedHash.toLowerCase() !== payload.orderHash.toLowerCase()) {
    throw new PolymarketAssetContextError(
      "Prepared Polymarket order hash does not match its signed identity.",
    );
  }
  const signer = prepared.intent.walletAddress;
  const creds = await AuthService.getVenueCredentials(
    prepared.intent.actor.userId,
    "polymarket",
    signer,
  );
  if (!creds?.apiKey || !creds.apiSecret || !creds.apiPassphrase) {
    throw tradingError({
      code: "insufficient_readiness",
      message: "Polymarket CLOB credentials are missing.",
      venue: "polymarket",
    });
  }

  const requestBody = {
    order: payload.orderPayload,
    owner: creds.apiKey,
    orderType: payload.orderType,
  };
  const clobCreds = {
    apiKey: creds.apiKey,
    apiSecret: creds.apiSecret,
    apiPassphrase: creds.apiPassphrase,
  };
  if (prepared.intent.sourceRef) {
    if (!input.onBeforeTradeSubmission)
      throw tradingError({
        code: "copy_submission_identity_unavailable",
        message: "Copy requires durable order identity.",
        venue: "polymarket",
      });
    await input.onBeforeTradeSubmission({
      providerReference: `polymarket:137:${payload.exchangeAddress.toLowerCase()}:${payload.orderHash.toLowerCase()}`,
      preparedFingerprint: payload.orderHash.toLowerCase(),
    });
  }
  await input.onBeforeBroadcast?.();
  const upstream = await submitPolymarketClobOrderWithRetry({
    address: signer,
    body: requestBody,
    creds: clobCreds,
    log: ctx.logger,
    logContext: {
      signer,
      tokenId: payload.tokenId,
      orderType: payload.orderType,
      orderHash: payload.orderHash,
    },
  });
  await notifyPolymarketDefinitiveRejection(
    upstream,
    input.onDefinitiveTradeRejection,
  );
  if (!upstream.ok) {
    if (
      await invalidatePolymarketCredentialsForInvalidApiKey({
        userId: prepared.intent.actor.userId,
        signer,
        endpoint: "order",
        upstream,
        log: ctx.logger,
      })
    ) {
      throw tradingError({
        code: POLYMARKET_CREDENTIALS_INVALID_CODE,
        message: "Reconnect Polymarket to refresh trading credentials.",
        statusCode: 401,
        venue: "polymarket",
      });
    }
    throw tradingError({
      code: "trade_submission_failed",
      message:
        extractPolymarketMessage(upstream.payload) ??
        "Polymarket order placement failed.",
      statusCode: upstream.status >= 500 ? 502 : upstream.status,
      venue: "polymarket",
    });
  }
  if (isRecord(upstream.payload) && upstream.payload.success === false) {
    throw tradingError({
      code: "trade_submission_failed",
      message: "Polymarket order rejected.",
      venue: "polymarket",
    });
  }
  const venueOrderId = extractOrderId(upstream.payload);
  if (!venueOrderId) {
    throw tradingError({
      code: "trade_submission_failed",
      message: "Polymarket order placed but no order id returned.",
      statusCode: 502,
      venue: "polymarket",
    });
  }
  await input.onBroadcastSubmitted?.({
    venue: "polymarket",
    status: "submitted",
    venueOrderId,
    orderHash: payload.orderHash,
    txSignature: null,
    price: payload.price,
    size: payload.size,
    raw: { payload: upstream.payload, prepared: payload },
  });

  const statusRaw = extractStatus(upstream.payload) ?? "submitted";
  const immediateFill = extractPolymarketImmediateFill({
    payload: upstream.payload,
    side: payload.action,
    status: statusRaw,
    fallbackPrice: payload.price,
    fallbackSize: payload.size,
  });
  const shouldConfirmImmediateExecution =
    payload.orderType === "FOK" &&
    (isImmediateExecutionStatus(statusRaw) ||
      immediateFill?.fromPayload === true);
  let status = statusRaw;
  if (shouldConfirmImmediateExecution) {
    const makerAmount = readMakerAmountFromOrderPayload(payload.orderPayload);
    if (makerAmount != null && makerAmount > 0n) {
      try {
        const execution = await waitForPolymarketExecutionConfirmation({
          exchangeAddress: payload.exchangeAddress,
          makerAmount,
          orderHash: payload.orderHash,
          orderPayloadVersion: resolvePolymarketOrderPayloadVersion(
            payload.orderPayload,
          ),
        });
        status = execution?.hasExecution
          ? "matched"
          : POLYMARKET_UNCONFIRMED_STATUS;
      } catch (error) {
        ctx.logger?.warn?.(
          {
            error,
            userId: prepared.intent.actor.userId,
            signer,
            tokenId: payload.tokenId,
            orderHash: payload.orderHash,
          },
          "Polymarket submit-time on-chain confirmation failed",
        );
        status = POLYMARKET_UNCONFIRMED_STATUS;
      }
    } else {
      status = POLYMARKET_UNCONFIRMED_STATUS;
    }
  }
  return {
    venue: "polymarket",
    status: ["matched", "filled"].includes(status) ? "filled" : "submitted",
    venueOrderId,
    orderHash: payload.orderHash,
    txSignature: null,
    price: payload.price,
    size: payload.size,
    raw: { payload: upstream.payload, prepared: payload, status },
  };
}

async function persistTrade(
  ctx: ApiTradingApplicationServiceInput,
  input: PersistTradeInput,
): Promise<PersistedTrade> {
  const payload = input.prepared
    ? parsePreparedPayload<PolymarketPreparedPayload>(
        input.prepared,
        "polymarket",
      )
    : null;
  if (!payload || !input.submitResult.venueOrderId) {
    throw tradingError({
      code: "trade_submission_failed",
      message: "Polymarket persistence requires a venue order id.",
      venue: "polymarket",
    });
  }
  const submitRawStatus = readString(
    isRecord(input.submitResult.raw) ? input.submitResult.raw.status : null,
  );
  const storedStatus =
    input.submitResult.status === "filled"
      ? "matched"
      : input.submitResult.status === "no_fill"
        ? "expired"
        : submitRawStatus === POLYMARKET_UNCONFIRMED_STATUS
          ? POLYMARKET_UNCONFIRMED_STATUS
          : "submitted";
  const stored = await storeOrder(ctx.pool, {
    userId: input.intent.actor.userId,
    walletAddress: payload.positionWalletAddress,
    signerAddress: input.intent.walletAddress,
    venue: "polymarket",
    venueOrderId: input.submitResult.venueOrderId,
    tokenId: payload.tokenId,
    side: payload.action,
    orderType: "FOK",
    price: payload.price,
    size: payload.size,
    status: storedStatus,
    errorMessage: null,
    rawError: null,
    orderPayload: {
      ...payload.orderPayload,
      ...(payload.assetContext ? { assetContext: payload.assetContext } : {}),
      ...buildTelegramTradeSourceMetadata(input),
    },
    orderPayloadVersion: "polymarket_clob_v2",
    orderHash: payload.orderHash,
    feePolicySnapshot: payload.feePolicySnapshot,
    fundingReservation:
      input.submitResult.status === "no_fill"
        ? null
        : input.intent.fundingReservation,
    fundingTradeAttemptId: input.intent.fundingTradeAttemptId,
    filledAt: input.submitResult.status === "filled" ? new Date() : null,
  });
  return {
    venue: "polymarket",
    orderId: stored.order.id,
    executionId: null,
    venueOrderId: stored.order.venue_order_id,
    status: stored.order.status,
    raw: {
      stored,
      tokenId: payload.tokenId,
      walletAddress: payload.positionWalletAddress,
      ...(payload.assetContext ? { assetContext: payload.assetContext } : {}),
    },
  };
}

export function createPolymarketTradingExecutionService(
  ctx: ApiTradingApplicationServiceInput,
): ApiVenueTradingExecutor {
  return {
    venue: "polymarket",
    capabilities: () => capabilities,
    ensureReadiness: (input) => ensureReadiness(ctx, input),
    getReadiness: (input) => getReadiness(ctx, input),
    quote: (input) => quote(ctx, input),
    prepareTrade: (input) => prepareTrade(ctx, input),
    submitPreparedTrade: (input) => submitPreparedTrade(ctx, input),
    persistTrade: (input) => persistTrade(ctx, input),
    applyTradeEffects: (input) => applyOrderTradeEffects(ctx, input),
    executePreparedTrade: (input) =>
      executePreparedTradeLifecycle({
        executeInput: input,
        submitPreparedTrade: (submitInput) =>
          submitPreparedTrade(ctx, submitInput),
        persistTrade: (persistInput) => persistTrade(ctx, persistInput),
        applyTradeEffects: (effectsInput) =>
          applyOrderTradeEffects(ctx, effectsInput),
      }),
  };
}
