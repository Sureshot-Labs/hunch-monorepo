# House Trader: what the 30-day paper replay actually showed

## December 6 follow-up: sizing, exits and outages

Same 85 published signals, 27 eligible. The old $1–100 prompt often showed only one executable example ($100); the $1 example did not cover the venue minimum and fees. Most old exit reviews happened at entry; with no new evidence and the price-only trigger disabled, a later drawdown was never shown to the model. This was not a model that saw the crash and chose to hold.

For Vitality NO the signal side cost 71¢; the early review saw about 69¢, before bids fell to 64.7¢ and eventually below 1¢. Conversely Bilibili YES briefly dropped from its 40¢ entry to 35¢ and later won. There was no live match score in those prompts. A dip alone did not distinguish those two cases.

The revised paper prompts include exact-side evidence, several fee-inclusive executable sizes when available, risk capacity and net exit economics. They use contemporaneous inputs, not later results, and reprice a proposed sale against a later observed book. This is still a minute-bar simulation with assumed depth, not a fill backtest.

| Bank / allowed entry | Filled entries | Partial AI sales | Calls / AI cost | Net realized after estimated trading fees and AI |
|---|---:|---:|---:|---:|
| $100 / $1–1.50 | 3 | 6 | 37 / $0.182 | +$1.53 |
| $10,000 / fixed $100 | 4 | 7 | 48 / $0.233 | +$30.84 |
| $10,000 / $1–100 | 4 | 6 | 48 / $0.240 | −$0.59 |

With the $100 ceiling, the 13 proposed flexible sizes were $1.06–4.57, none $100. Fixing an anchoring problem is not proof of an edge. With fixed entries and no AI, holding beat six mechanical exit combinations on realized P&L across five budget scenarios in this same sample. For $10k/$100, holding returned +$105.75, a −15% stop returned −$61.27, and a +25% arm/15% trailing retreat returned −$13.79. At $3/$1.50 holding returned +$3.02 vs −$0.34 and +$1.24 respectively. A stop protected some losers but sold eventual winners. These comparisons use a subsequent eligible observation to confirm mechanical exits, unlike the earlier same-bar comparison below. No holdout period; no guaranteed liquidity or future profits. Default remains fixed, no chase, hold to settlement, no paid calls. Existing saved settings are not silently changed.

The earlier figures below describe the **prior** prompt and execution simulation.

**Pilot choice:** fixed entries, no chasing, no AI calls, hold to settlement by default. This is the least complicated policy tested, not a claim that it maximizes returns. Do not fund the large stress-test balances based on this study.

## Sample and method

As of **December 5, 2026, 22:21 UTC**, there were 85 initially published native Hunch Polymarket signals across 81 markets. 27 met the pilot instrument, quote and time-to-close filter (5 minutes to 7 days). 17 called the right side, 7 the wrong side, and 3 lacked a usable outcome. The last seven days had only eight eligible signals. A correct call is not a profitable trade.

The primary replay used the production quote/rounding and fee functions, exact six-decimal amounts and source-side entry ask. Each ledger advances in time, checks cash, per-event and daily caps, prohibits another open buy in the same market, and carries outstanding positions and recent decisions into the next prompt. A fixed ticket is not silently downsized when the remaining budget cannot support it. Each scenario below used 0¢ adverse entry drift. All ended without an outstanding position.

| Bank / max ticket | Daily cap | Fixed HOLD: buys / net P&L | Fixed TP +25%, SL −15%: buys / net P&L | Sol entry + exit: buys / net P&L after AI |
|---|---:|---:|---:|---:|
| 3 / 1.50 | 1.50 | 7 / +3.02 | 6 / −0.20 | — |
| 100 / 1.50 | 100 | 8 / +1.53 | 8 / −0.73 | 5 / +4.40 (1–1.50 ticket; $0.128 AI) |
| 200 / 100 | 100 | 8 / +205.75 | 6 / −13.38 | — |
| 1,000 / 100 | 500 | 9 / +105.75 | 9 / −44.94 | — |
| 10,000 / 100 | 10,000 | 9 / +105.75 | 9 / −44.94 | 7 / +102.86 ($100 ticket; $0.173 AI) |
| 10,000 / 1–100 | 10,000 | — | — | 5 / +153.12 ($0.157 AI) |

At most **three** positions were open together in the fixed wide-bank scenarios: about $4.48 and $299.99 peak cost. More cash was not the limiting factor. In the $10k fixed run, 13 of 27 opportunities lacked a subsequent usable minute observation within five minutes and five failed the executable price test. Nine bought. Missing historical data is not evidence that the actual venue had no liquidity.

In the $10k fixed-ticket AI run Sol proposed 20 buys, skipped seven and filled seven in the simulation. It skipped Chelsea and Crystal Palace YES for opposing evidence; the Israel–Iran ceasefire YES for risk; and Musk <40 NO, Taoyuan YES, Tainan NO and the December Fed NO for price. With flexible sizing it proposed 18 buys, **every one at $100**, and filled five. The improvement in the flexible run came from different selection, not more skillful sizing. No discretionary AI SELL occurred in any of the three primary model scenarios.

## What moved the result?

The nine fills in the $10k fixed strict-entry run; signed-side prices are not necessarily the named team's probability. P&L includes estimated trading fees and residual shares after sell rounding.

| Contract | Side | Hold to settlement | With TP/SL |
|---|---|---:|---:|
| FURIA–Vitality / Match Winner | NO | −100.00 | −17.22 |
| Jensen Huang resignation or removal / Nov 12 | YES | +49.75 | −15.77 |
| Bilibili Gaming–Gen.G / Match Winner | YES | +147.62 | −17.74 |
| Musk posts Nov 23–25 / fewer than 40 | NO | +3.41 | +3.41 |
| New Zealand election / Labour | NO | +11.12 | +11.12 |
| Tainan mayor / Hsieh Lung-chieh | NO | −0.69 | −0.69 |
| Spain general election / PP | YES | +23.00 | +23.00 |
| NIP–Natus Vincere / Match Winner | NO | −100.00 | −15.52 |
| FUT Esports–Spirit / Match Winner | YES | +71.53 | −15.53 |

Five stop sales; **no** take-profit trigger executed. Stops helped two genuine losers but sold three eventual winners. Holding can lose the entire position and a stop is not a guaranteed sale price. With the earlier +2¢ tolerance the 3/1.50 fixed hold run moved from +3.02 to −2.50. At the wide banks +2¢ left an open position at cutoff: +1.77 / +118.87 were **realized** numbers only, not ending profits.

## Model cost and evidence quality

- Across all QA iterations (prompt comparisons, follow-ups and portfolio replays), OpenRouter reported **772 actual paid calls, $3.7443**, within the $20 test ceiling. Median prompt: 1,830 tokens; 90th percentile: 2,011; median completion: 34. Only two requests reported cached tokens. Replaying a locally saved response does not incur a second charge. Scenario costs in the table are attributable costs, not additional bills on top of the total.
- The three primary AI scenarios used respectively 26, 35, and 32 entry/exit decisions over the month. That is roughly half a cent per call at measured usage, not a guaranteed price. No 15-minute recurring model call: the scan and the model are separate. Fixed pilot with both AI toggles off spends $0 on inference.
- 5,822 minute observations covered 26 of 27 eligible contracts. The simulator used the **end** of each bucket, a subsequent buy bar within five minutes, and average bid/ask rounded to a valid tick. FOK depth was assumed, not recorded. Stop triggers used the same observation to price their sale. There was no exchange order queue, finality delay, real fill, or gas. Accounting used worst signed entry terms and estimated venue/builder charges. Only 13 of 85 fee snapshots predated the signal; the observed Hunch sample showed a 1% builder fee on 71/71 accrued trades.
- Settlements used recorded binary outcomes/labels and released cash when observed in the replay; this is not an on-chain receipt or proof that the cash was then withdrawable. Later source notes entered the prompt only after their recorded availability; the surviving initial note is not a full revision archive. Future outcomes were not supplied to the model. The same month was used to compare prompts and assess results, not an untouched validation period.
- These numbers supersede early indicative calculations that did not reproduce exact signed rounding or the fixed-ticket cash constraint. The useful next comparison is forward: actual receipts, fee-inclusive entry/exit prices, why orders did not fill, and how frequently new evidence leads to a discretionary exit.
