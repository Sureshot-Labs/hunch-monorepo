import { isRecord } from "../lib/type-guards.js";
import {
  extractSingleOrder,
  type fetchPolymarketOrderByHash,
  type fetchPolymarketTrades,
} from "./polymarket-clob-l2.js";
import { EvidenceBudgetExhausted } from "./verified-buy.js";
import {
  terminalZeroFill,
  type PolymarketFillCandidate,
  type PolymarketFillObservation,
} from "./verified-buy-observer.js";

/** Transport absence and malformed/foreign evidence never mean zero execution. */
export async function readPolymarketFillCandidates(input: {
  owner: string;
  orderHash: string;
  tokenId: string;
  conditionId?: string;
  rememberExecution?: () => Promise<void>;
  side?: "BUY" | "SELL";
  consume: () => void;
  assertBudget: (needed: number) => void;
  readOrder: () => ReturnType<typeof fetchPolymarketOrderByHash>;
  readTrades: (id: string) => ReturnType<typeof fetchPolymarketTrades>;
}): Promise<PolymarketFillObservation> {
  let observedExecution = false;
  try {
    input.consume();
    const response = await input.readOrder();
    if (!response.ok)
      return { state: response.status === 404 ? "not_found" : "unavailable" };
    // Closed FOK orders can disappear from /data/order even after settlement.
    // A successful JSON null is absence, never an explicit zero fill.
    if (response.payload === null) return { state: "not_found" };
    const order = response.order;
    const raw = extractSingleOrder(response.payload);
    const tradeIds = isRecord(raw)
      ? (raw.associate_trades ?? raw.associateTrades)
      : null;
    // A bad trade list must not mask a conflicting order identity. A
    // malformed observation can be independently recovered by House history;
    // identity conflicts must never take that path.
    if (
      (order?.id && order.id.toLowerCase() !== input.orderHash.toLowerCase()) ||
      (order?.makerAddress &&
        order.makerAddress.toLowerCase() !== input.owner.toLowerCase()) ||
      (order?.assetId && order.assetId !== input.tokenId) ||
      (order?.side && order.side.toUpperCase() !== (input.side ?? "BUY")) ||
      (input.conditionId &&
        order?.market &&
        order.market.toLowerCase() !== input.conditionId.toLowerCase())
    )
      return { state: "identity_conflict" };
    if (!order?.id || !isRecord(raw)) return { state: "malformed" };
    // The exact signed hash (and no conflicting identity) is enough to
    // protect a reserve. Incomplete identity can never prove a zero or fill.
    const quantities = [raw.size_matched, raw.sizeMatched].filter(
      (v) => v !== undefined,
    );
    observedExecution =
      ["MATCHED", "FILLED", "PARTIALLY_FILLED"].includes(
        order.status?.toUpperCase() ?? "",
      ) ||
      quantities.some(
        (v) =>
          (typeof v === "number" ||
            (typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v.trim()))) &&
          Number.isFinite(Number(v)) &&
          Number(v) > 0,
      );
    if (
      !order.makerAddress ||
      !order.assetId ||
      !order.side ||
      !Array.isArray(tradeIds) ||
      (tradeIds.length === 0 && order.explicitEmptyTrades !== true) ||
      tradeIds.some((id) => typeof id !== "string" || !id.trim())
    )
      return { state: "malformed" };
    if (
      terminalZeroFill({
        status: order.status,
        filledQuantity: order.sizeMatched,
        evidenceCount: tradeIds.length,
      })
    ) {
      // The normalized order takes the first spelling. Every supplied
      // spelling must agree before the caller can release a reservation.
      if (
        quantities.some(
          (v) => typeof v !== "string" || !/^0+(?:\.0+)?$/.test(v.trim()),
        )
      )
        return { state: "malformed" };
      return { state: "terminal_zero_fill" };
    }
    const uniqueIds = [...new Set(order.associateTrades)];
    // This budget counts actual trade requests, not economic fill rows or logs.
    input.assertBudget(uniqueIds.length);
    const fills: PolymarketFillCandidate[] = [];
    let incomplete = false;
    for (const id of uniqueIds) {
      input.consume();
      const trades = await input.readTrades(id);
      if (!trades.ok) return { state: "unavailable" };
      const trade = trades.trades.find((item) => item.id === id);
      if (!trade) {
        // A missing linked row must not hide a later confirmed match.
        // Only House needs to keep scanning to protect its reservation.
        if (!input.rememberExecution) return { state: "malformed" };
        incomplete = true;
        continue;
      }
      if (
        trade.takerOrderId?.toLowerCase() !== input.orderHash.toLowerCase() &&
        !trade.makerOrders.some(
          (maker) =>
            maker.orderId?.toLowerCase() === input.orderHash.toLowerCase(),
        )
      )
        return { state: "identity_conflict" };
      if (trade.status?.toUpperCase() !== "FAILED") observedExecution = true;
      fills.push({
        venue_trade_id: id,
        provider_tx_hash: trade.transactionHash,
        provider_status: trade.status,
      });
    }
    return incomplete ? { state: "malformed" } : { state: "fills", fills };
  } catch (error) {
    if (error instanceof EvidenceBudgetExhausted) throw error;
    // Provider exceptions can contain authenticated URLs. Never expose them.
    return { state: "unavailable" };
  } finally {
    // Keep positive evidence even if the next trade is missing or the
    // request budget runs out. This only prevents a false zero, never credits a fill.
    if (observedExecution) await input.rememberExecution?.();
  }
}
