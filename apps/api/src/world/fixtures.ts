import { createHash } from "node:crypto";
import bs58 from "bs58";
import { CASH, type WorldMarket, type WorldEvent } from "./catalog.js";
export const fixtureTime = 1797187379;
export function fixtureEvent(n: number): WorldEvent {
  return {
    ticker: "MATCH-20261214-" + n,
    title: "Which team will win the match on December 14? " + n,
    seriesTicker: "FOOTBALL-2026",
    updatedAt: fixtureTime,
    category: "Sports",
    mutuallyExclusive: true,
    volume: 14005,
    volume24h: 339,
  };
}
export function fixtureMarket(n: number, event = n): WorldMarket {
  const mint = (side: string) =>
    bs58.encode(
      createHash("sha256")
        .update(side + n)
        .digest(),
    );
  return {
    ticker: "FOOTBALL-MATCH-20261214-" + n,
    eventTicker: fixtureEvent(event).ticker,
    title: "Will team " + n + " score at least two goals in regular time?",
    marketType: "binary",
    yesSubTitle: "Team " + n,
    noSubTitle: "Other",
    updatedAt: fixtureTime,
    openTime: fixtureTime - 600,
    closeTime: fixtureTime + 3000,
    expirationTime: fixtureTime + 4000,
    status: "active",
    result: "",
    yesBid: 0.35,
    yesAsk: 0.4,
    noBid: 0.6,
    noAsk: 0.65,
    volume: 450,
    trades24h: 0,
    openInterest: 111,
    accounts: {
      [CASH]: {
        yesMint: mint("YES"),
        noMint: mint("NO"),
        marketLedger: mint("LEDGER"),
        isInitialized: true,
        scalarOutcomePct: null,
      },
    },
  };
}
