import { escapeTelegramMarkdownV2 } from "../services/telegram-bot-trading-presentation.js";
import { randomUUID } from "node:crypto";
import { formatUnits, parseUnits } from "ethers";
import type { DbQuery } from "../db.js";
import type {
  TelegramBotTradingMessage,
  TelegramBotTradingButton,
} from "../services/telegram-bot-trading.js";
import { issueTelegramAppHandoff } from "../services/telegram-app-handoff.js";
import { buildTelegramAppHandoffV2DirectTradePlan } from "../services/telegram-app-handoff-v2.js";
import { buildHunchMiniAppDeepLinkButton } from "../services/telegram-mini-app-buttons.js";
import {
  worldTelegramScope,
  currentWorldTelegramIntent,
} from "./telegram-scope.js";

export type WorldTelegramQuote = (
  scope: import("./trade-store.js").Scope,
  intent: import("./trade-contract.js").Intent,
) => Promise<{ minOutAmount: string; outAmount: string }>;
export type WorldTelegramInput = {
  worldQuote?: WorldTelegramQuote;
  db: DbQuery;
  marketId: string;
  telegramUserId: string;
  chatId: string | number;
  isAdminTest?: boolean;
  appBaseUrl: string;
  telegramMiniAppEnabled?: boolean;
  publicBrowseOnly?: boolean;
  miniAppLinkBase?: string | null;
  tokenSecret?: string;
};

// Never add World to bot execution adapters. Only exact, scoped ids are
// resolved here; ticker lookup remains unchanged for existing venues.
export async function worldTelegramMarket(
  input: WorldTelegramInput,
): Promise<TelegramBotTradingMessage> {
  const { db, marketId, telegramUserId } = input;
  const { filterVenuesForLifecycleCapability } =
    await import("../services/venue-lifecycle.js");
  const { venues } = await filterVenuesForLifecycleCapability(
    db,
    ["world"],
    "discovery",
  );
  if (!venues.includes("world"))
    return { marketFound: false, text: "Market unavailable" };
  const { rows } = await db.query(
    `select m.event_id,e.title as event_title,m.title,m.best_bid,m.best_ask,m.metadata,
    m.status='ACTIVE' and m.is_initialized and (m.close_time is null or m.close_time>now())
       and (m.open_time is null or m.open_time<=now()) as orderable
    from unified_markets m join unified_events e on e.id=m.event_id
    where m.venue='world' and m.id=$1 and e.venue='world'`,
    [marketId],
  );
  const m = rows[0];
  if (!m) return { marketFound: false, text: "Market not found" };
  const link = new URL(
    "/events/" + encodeURIComponent(m.event_id),
    input.appBaseUrl,
  );
  link.searchParams.set("market", marketId);
  const buttons: TelegramBotTradingButton[][] = [
    [{ text: "Open market", url: link.toString() }],
  ];
  const message = {
    marketFound: true,
    text: escapeTelegramMarkdownV2(m.event_title + " · World\n" + m.title),
    parse_mode: "MarkdownV2" as const,
    reply_markup: { inline_keyboard: buttons },
  };
  if (
    !input.worldQuote ||
    !m.orderable ||
    input.isAdminTest ||
    input.publicBrowseOnly ||
    String(input.chatId) !== telegramUserId ||
    !input.telegramMiniAppEnabled ||
    !input.miniAppLinkBase ||
    !input.tokenSecret
  )
    return message;

  for (const action of ["buy", "sell"] as const) {
    const who = await worldTelegramScope(db, telegramUserId, action);
    if (!who) continue;
    const { policy, userId, wallet, authorityFingerprint, policyRevision } =
      who;
    const maxSlippageBps = Math.min(500, policy.maxSlippageBps);
    const quoteOrder = input.worldQuote;
    const tokenSecret = input.tokenSecret;
    const miniAppLinkBase = input.miniAppLinkBase;
    const row: TelegramBotTradingButton[] = [];
    const sides = ["YES", "NO"] as const;
    const quotes = await Promise.all(
      sides.map(async (side) => {
        const yes = side === "YES";
        const tokenId =
          "world:" + (yes ? m.metadata?.yesMint : m.metadata?.noMint);
        const preset =
          policy.buyAmountPresetsUsd.find(
            (n) => n > 0 && n <= policy.maxTradeAmountUsd,
          ) ?? 0;
        if (action === "buy" && !preset) return null;
        const amountRaw =
          action === "buy"
            ? parseUnits(String(preset), 6)
            : BigInt(
                (
                  await db.query(
                    `select floor(size*1000000)::text as shares from positions where user_id=$1 and wallet_address=$2 and venue='world'
           and position_scope='own' and side='LONG' and size>0 and token_id=$3 limit 1`,
                    [userId, wallet, tokenId],
                  )
                ).rows[0]?.shares ?? 0,
              );
        if (amountRaw <= 0n) return null;
        // The sealed floor is net of conversion and trading costs, not a
        // second slippage allowance against the top of the CASH order book.
        const estimate = await quoteOrder(
          { userId, wallet },
          {
            wallet,
            requestId: randomUUID(),
            tokenId,
            marketId,
            side: action === "buy" ? "BUY" : "SELL",
            outcome: side,
            currency: "USDC",
            amountRaw: amountRaw.toString(),
            slippageBps: maxSlippageBps,
          },
        ).catch(() => null);
        if (!estimate || BigInt(estimate.minOutAmount) <= 0n) return null;
        const price =
          action === "buy"
            ? Number(amountRaw) / Number(estimate.outAmount)
            : Number(estimate.outAmount) / Number(amountRaw);
        return {
          tokenId,
          price,
          side,
          amountRaw,
          minimum: estimate.minOutAmount,
        };
      }),
    );
    for (const result of quotes) {
      if (!result) continue;
      const { price, side, amountRaw, tokenId, minimum } = result;
      const preset = Number(amountRaw) / 1e6;
      const plan = buildTelegramAppHandoffV2DirectTradePlan({
        controllerWalletAddress: wallet,
        trade: {
          venue: "world",
          marketId,
          eventId: m.event_id,
          eventTitle: m.event_title,
          marketTitle: m.title,
          side,
          action,
          outcome: side,
          outcomeTokenId: tokenId,
          currency: "USDC",
          maxSlippageBps,
          amountRaw: String(amountRaw),
          minimumReceiveRaw: String(minimum),
          ...(action === "buy"
            ? { amountUsd: preset, maxSpendUsd: preset }
            : { sharesRaw: String(amountRaw) }),
        },
      });
      const quote = {
        price,
        amountRaw: String(amountRaw),
        minimumReceiveRaw: String(minimum),
      };
      const tradeIntentId = randomUUID();
      const expiresAt = new Date(Date.now() + policy.intentTtlSec * 1000);
      await db.query(
        `insert into telegram_trade_intents
        (id,telegram_user_id,user_id,chat_id,delivery_mode,action,venue,market_id,event_id,side,amount_usd,shares_raw,
          status,quote_snapshot,result,expires_at,idempotency_key)
        values($1,$2,$3,$2,'app_handoff',$4,'world',$5,$6,$7,$8,$9,'previewed',$10,$11,$12,$13)`,
        [
          tradeIntentId,
          telegramUserId,
          userId,
          action,
          marketId,
          m.event_id,
          side,
          action === "buy" ? preset : null,
          action === "sell" ? String(amountRaw) : null,
          quote,
          { appHandoffV2: { plan } },
          expiresAt,
          "telegram-bot:" + tradeIntentId,
        ],
      );
      const sealed = {
        telegramUserId,
        userId,
        tradeIntentId,
        policyRevision,
        authorityFingerprint,
        action,
      };
      const issued = await issueTelegramAppHandoff({
        ...sealed,
        db,
        assertCurrentIntent: (c) => currentWorldTelegramIntent(c, sealed),
        planSnapshot: plan,
        quoteSnapshot: quote,
        expiresAt,
        tokenSecret,
      });
      const button = buildHunchMiniAppDeepLinkButton({
        miniAppLinkBase,
        startParam: issued.startParam,
        text:
          action === "buy"
            ? "Buy " + side + " $" + preset
            : "Sell " + side + " " + formatUnits(amountRaw, 6),
      });
      if (button) row.push(button);
    }
    if (row.length) buttons.unshift(row);
  }
  return message;
}
