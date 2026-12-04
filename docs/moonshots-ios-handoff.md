# Moonshots — iOS handoff

`GET /discovery/moonshots` is public and read-only. This backend release improves how quickly the indexer fetches books for linked candidates; **the response schema is unchanged**. There is no client-side job to start and no pagination (`nextCursor` is `null`).

## Fields available for a card

| Field                                                              | What it represents                                                                                                                                                   |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `items[].id`                                                       | Opaque card identity for list diffing. Use the structured fields below for routing; don't parse this ID.                                                             |
| `market.eventTitle`, `market.title`                                | Event name and exact contract title (for example, `OpenAI IPO Closing Market Cap` and `750B–1T`). Both may be useful for multi-outcome events.                       |
| `market.eventId`, `market.marketId`, `market.venue`                | Event and contract references for existing market navigation.                                                                                                        |
| `selection.side`, `selection.outcomeLabel`, `selection.instrument` | Selected outcome and instrument for that exact side. Follow the normal market and trade flow if linking to it.                                                       |
| `liquidity.ask`, `liquidity.bid`, `liquidity.observedAt`           | Selected-side book snapshot. Prices are decimal strings in dollars per share: `0.04900000` is 4.9¢. `observedAt` is the book observation time.                       |
| `reason.trend`, `reason.next`, `reason.invalidatedBy`              | What changed, what to watch, and what would invalidate the story. `reason.driver` distinguishes `outcome`, `attention`, and `speculation`; none is an odds forecast. |
| `reason.sources[]`, `reason.reviewBy`                              | Optional UI attribution using each source's `headline`, `url`, and `publishedAt`; `reviewBy` is when the thesis is due for recheck, not the market expiry.           |

`spreadPct` is a percent, not a fraction. `entryDepthUsd` and `exitDepthUsd` are observed separate book depths, not a guaranteed fill or payout. If showing larger-size context, `buy100Average` and `immediateExitUsd` are simulated from the observed book before fees, not executable quotes. There is no target price, predicted return, follow action, or notification contract in this endpoint.

## Snapshot states

- `200 ready`: use the returned cards. `snapshotId` identifies the response, `generatedAt` is the snapshot creation time, and `sourceAsOf` is when the discovery pass checked our sources. Use the individual `liquidity.observedAt` for any displayed price timestamp.
- `200 checking`: discovery is still working. An empty list here doesn't mean nothing qualifies. A quiet retry while the tab is visible (roughly once a minute) fits the normal backend cadence.
- `200 no_qualifying_picks`: no currently qualifying cards. A normal empty state is appropriate; no tight polling is needed.
- `503 moonshots_unavailable`: no usable snapshot. Respect `Retry-After` (currently 60 seconds). If keeping a previous result visible, distinguish it from a currently verified price.

The backend hides cards when their book is 60 seconds old or the thesis expires. Refresh on tab entry or return to the foreground; don't treat a cached card price as a live order quote. Layout, copy, and which optional details to show are up to the app.
