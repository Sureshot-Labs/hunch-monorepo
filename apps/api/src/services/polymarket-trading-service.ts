import type { Pool } from "@hunch/infra";
import type { PolymarketAssetContext } from "@hunch/shared";

import {
  assertPolymarketFokDepth,
  calculatePolymarketQuote,
  findMaxPolymarketMarketBuyUsdDetailed,
  loadPolymarketQuoteContext,
  type PolymarketAmountType,
  type PolymarketClobOrderType,
  type PolymarketQuoteResult,
  type PolymarketSide,
  type PolymarketQuoteContext,
} from "./polymarket-quote.js";

type PolymarketQuoteWarnLogger = (args: {
  error: unknown;
  tokenId: string;
  conditionId: string | null | undefined;
}) => void;

export async function quotePolymarketOrder(
  pool: Pool,
  input: {
    tokenId: string;
    assetContext?: PolymarketAssetContext;
    side: PolymarketSide;
    orderType: PolymarketClobOrderType;
    amountType: PolymarketAmountType;
    amountUsdInput?: number | null;
    amountSharesInput?: number | null;
    limitPrice?: number | null;
    postOnly?: boolean;
    slippageBps?: number | null;
    strictSlippage?: boolean;
    logWarn?: PolymarketQuoteWarnLogger;
  },
): Promise<PolymarketQuoteResult> {
  const context = await loadPolymarketQuoteContext(pool, {
    tokenId: input.tokenId,
    assetContext: input.assetContext,
    logWarn: input.logWarn,
    freshBook: input.orderType === "FOK",
  });
  const quote = calculatePolymarketQuote({
    tokenId: input.tokenId,
    side: input.side,
    orderType: input.orderType,
    amountType: input.amountType,
    amountUsdInput: input.amountUsdInput,
    amountSharesInput: input.amountSharesInput,
    limitPrice: input.limitPrice,
    postOnly: input.postOnly,
    slippageBps: input.slippageBps,
    strictSlippage: input.strictSlippage,
    context,
  });
  assertPolymarketFokDepth(context.orderbook, quote);
  return quote;
}

export async function findMaxPolymarketMarketBuyUsdForFunds(
  pool: Pool,
  input: {
    tokenId: string;
    executableFundsRaw: bigint;
    assetContext?: PolymarketAssetContext;
    context?: PolymarketQuoteContext;
    slippageBps?: number | null;
    strictSlippage?: boolean;
    logWarn?: PolymarketQuoteWarnLogger;
  },
) {
  const context =
    input.context ??
    (await loadPolymarketQuoteContext(pool, {
      tokenId: input.tokenId,
      assetContext: input.assetContext,
      freshBook: input.assetContext ? true : undefined,
      logWarn: input.logWarn,
    }));
  return findMaxPolymarketMarketBuyUsdDetailed({
    context,
    tokenId: input.tokenId,
    executableFundsRaw: input.executableFundsRaw,
    slippageBps: input.slippageBps,
    requireOrderbookDepth: true,
    requireSignedSpendDepth: true,
    strictSlippage: input.strictSlippage ?? true,
  });
}
