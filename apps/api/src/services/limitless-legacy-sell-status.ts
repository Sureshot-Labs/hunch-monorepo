import { isRecord } from "../lib/type-guards.js";
import {
  canonicalLimitlessTransactionHash,
  extractLimitlessExecutionFill,
  hasLimitlessSettlementSignals,
  isLimitlessFokNegativeCandidate,
  isLimitlessPendingOrderStatus,
  isLimitlessTerminalRejectedStatus,
  parseLimitlessOrderResult,
  type LimitlessOrderResult,
} from "./limitless-order-result.js";

type SellState = "pending" | "filled" | "no_fill";

/** A placement ACK with conflicting signals is not a terminal result. */
export function legacySellPlacementNeedsObservation(
  parsed: LimitlessOrderResult,
): boolean {
  const negative =
    parsed.explicitNoFill || isLimitlessTerminalRejectedStatus(parsed.status);
  return (
    parsed.settlementStatus === "delayed" ||
    parsed.hasConflictingMatch ||
    (negative &&
      Boolean(parsed.txHash || hasLimitlessSettlementSignals(parsed))) ||
    (parsed.terminalFill &&
      parsed.settlementStatus !== null &&
      parsed.settlementStatus !== "mined" &&
      parsed.settlementStatus !== "confirmed")
  );
}

function exactRawAmount(value: unknown): string | null {
  if (typeof value === "number")
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  return typeof value === "string" && /^[1-9]\d*$/.test(value) ? value : null;
}

export function hasVerifiedLimitlessSellReceipt(row: {
  status: string | null;
  receipt_hash: string | null;
  order_hash: string | null;
  filled_size: string | null;
  average_fill_price: string | null;
}): boolean {
  const receipt = canonicalLimitlessTransactionHash(row.receipt_hash);
  const price = Number(row.average_fill_price);
  const size = Number(row.filled_size);
  return (
    row.status === "filled" &&
    receipt !== null &&
    receipt === canonicalLimitlessTransactionHash(row.order_hash) &&
    Number.isFinite(size) &&
    size > 0 &&
    price > 0 &&
    price <= 1
  );
}

/** The batched status result is evidence only for the exact originally accepted order. */
export function readExactLimitlessSellState(
  payload: unknown,
  scope: {
    orderId: string;
    byClientId?: boolean;
    tokenId: string;
    wallet: string;
    makerAmount?: string;
  },
): { state: SellState; providerOrderId?: string } {
  const pending = { state: "pending" } as const;
  const results = isRecord(payload) ? payload.results : null;
  if (!Array.isArray(results) || results.length !== 1) return pending;
  const result = results[0];
  if (
    !isRecord(result) ||
    result.status !== "found" ||
    (scope.byClientId ? result.clientOrderId : result.orderId) !==
      scope.orderId ||
    typeof result.orderId !== "string" ||
    !/^[\w-]{1,256}$/.test(result.orderId)
  )
    return pending;
  const providerOrderId = result.orderId;
  const parsed = parseLimitlessOrderResult(result);
  const order = parsed.order;
  const data = isRecord(result.data) ? result.data : null;
  const envelope =
    isRecord(data?.order) && isRecord(data.order.order) ? data.order : null;
  const executions = [
    result.execution,
    data?.execution,
    envelope?.execution,
    order?.execution,
  ].filter(isRecord);
  const identityRecords = [result, data, envelope, order, ...executions].filter(
    isRecord,
  );
  if (
    parsed.venueOrderId !== providerOrderId ||
    !order ||
    executions.length !== 1 ||
    identityRecords.some((record) =>
      [record.orderId, record.order_id].some(
        (id) => id != null && id !== providerOrderId,
      ),
    ) ||
    (scope.byClientId &&
      identityRecords.some((record) =>
        [record.clientOrderId, record.client_order_id].some(
          (id) => id != null && id !== scope.orderId,
        ),
      )) ||
    parsed.hasConflictingMatch ||
    ![1, "1", "SELL", "sell"].includes(order.side as string | number) ||
    order.tokenId !== scope.tokenId ||
    typeof order.maker !== "string" ||
    order.maker.toLowerCase() !== scope.wallet.toLowerCase() ||
    typeof order.signer !== "string" ||
    order.signer.toLowerCase() !== scope.wallet.toLowerCase() ||
    (order.orderType != null && order.orderType !== "FOK")
  )
    return pending;
  const fill = extractLimitlessExecutionFill(result);
  const execution = executions[0];
  const observedRaw = isRecord(execution?.totalsRaw)
    ? exactRawAmount(execution.totalsRaw.contractsGross)
    : null;
  const signedRaw = exactRawAmount(scope.makerAmount);
  if (
    parsed.matched === true &&
    !parsed.explicitNoFill &&
    ![parsed.reportedStatus, parsed.executionStatus].some(
      (status) =>
        status !== null &&
        (isLimitlessPendingOrderStatus(status) ||
          isLimitlessTerminalRejectedStatus(status) ||
          status === "partially_filled" ||
          status === "partial_filled"),
    ) &&
    (parsed.settlementStatus === "mined" ||
      parsed.settlementStatus === "confirmed") &&
    signedRaw !== null &&
    exactRawAmount(order.makerAmount) === signedRaw &&
    observedRaw === signedRaw &&
    fill != null
  )
    return { state: "filled", providerOrderId };
  if (
    parsed.explicitNoFill &&
    isLimitlessFokNegativeCandidate(parsed) &&
    !parsed.txHash &&
    !identityRecords.some((record) =>
      [record.txHash, record.tx_hash, record.transactionHash].some(
        (hash) => hash != null && hash !== "",
      ),
    )
  )
    return { state: "no_fill", providerOrderId };
  return { state: "pending", providerOrderId };
}
