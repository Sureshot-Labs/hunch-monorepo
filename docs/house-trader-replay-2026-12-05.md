# House Trader pilot: 30-day paper comparison

**Decision:** keep the small fixed-size pilot. Follow eligible new Hunch signals; do not pay for a second opinion by default. Keep take-profit and stop-loss off. AI entry and exit remain independent opt-ins. This is a choice about complexity and exposure, not evidence that the strategy is profitable.

## What we compared

Read-only snapshot ending **2026-12-05 22:21 UTC**: 85 initial published native Polymarket signals across 81 markets. 27 met the pilot's instrument, entry-quote and 5-minute to 7-day time-to-close requirements. By the cutoff 17 of those called the right side, 7 the wrong side and 3 had no usable final result. The final seven days contributed just 8 eligible signals (5 right, 1 wrong, 2 still open). These are counts of signals, not financial returns.

Three entry prompts saw the same 27 opportunities without the future outcome. The prior conservative instruction proposed **0** buys. An instruction looking for an independent confirmation proposed **2** (both right). A specific-veto instruction proposed **23**: 14 right, 6 wrong and 3 not adjudicated. Among its four skips, three were right and one wrong. That is why the latter instruction is available for operators who want AI, but not a mandatory filter. The time split is temporal, not a fully untouched future test: the final week was also used for prompt QA without its outcomes.

## Stateful portfolio results

Each run starts with either 3 pUSD (1.50 ticket) or 200 pUSD (100 ticket). Daily and per-event ceilings equal one ticket. Each new decision sees only then-available cash, positions, recent decisions and quotes. These are separate portfolios, not a scaling of one P&L. No money or orders were sent. Trading P&L below already includes estimated venue and builder fees; model charges are separate.

| Policy | 1.50 ticket: fills / trading P&L / AI cost | 100 ticket: fills / trading P&L / AI cost |
|---|---:|---:|
| Fixed buy, hold to settlement | 8 / +3.54 / 0 | 8 / +237.39 / 0 |
| Fixed buy, +25% take-profit and −15% stop | 8 / −0.36 / 0 | 6 / −13.72 / 0 |
| Optional AI entry and exit, evidence-triggered, no stops | 7 / +3.48 / 0.16 | 5 / −144.92 / 0.08 |

The fixed small run had seven winning positions and one loss; one Worlds Playoffs position contributed **2.27** of the **3.54** gain. The stop would have sold most of that winner at a **0.21 loss**. In the NIP–Natus Vincere market it also cut a real loser: about **0.39 lost** versus **1.43** if held. Removing a stop does not remove downside risk.

At the larger fixed ticket, two losses in the optional AI run cost roughly 97 and 96 pUSD; 16 candidates subsequently or otherwise failed the capital/day/event gate. Holding a fixed 100 ticket when cash is scarce is deliberately a stress case. It is not the recommended configuration. In an earlier AI run with a 5¢ price wake both portfolios happened to get the same eight fills as the fixed no-stop rule; that result was **not** stable across configurations.

With the earlier 5¢ price wake, the no-stop simulations made **111** AI checks per portfolio (about **$0.54–0.55**). The released optional evidence-only configuration made **32 / 16** checks (**$0.1581 / $0.0752**); part of the difference was the changing number of open positions. No discretionary AI SELL occurred in either final run: the exit evidence did not establish invalidation. Do not equate observed HOLDs with a validated ability to identify losers. The production default calls no model and has a $0 daily AI budget.

## What the simulation knows and what it does not

- Original Hunch note, side, saved entry quote, publish time, market-specific measurements and dated source facts. Do not attach a later exit poll or market rule edit to an earlier decision. Later notes enter only when already available at that simulated instant. An overwritten or deleted intermediate note cannot be reconstructed from today's data.
- 5,822 minute top-of-book observations covered 26 of the 27 eligible signals. An intended fill needs a later observation within five minutes and terms no worse than the signal/decision; otherwise no paper fill. The observations are minute averages, **not** a five-second live book, size ladder, or fill receipt. Depth was assumed, especially optimistically for 100-pUSD tickets. The live worker uses a fresh book and verifies FOK depth.
- Simulated venue fee uses shares × rate × price × (1 − price), plus the Hunch builder fee on both buy and sell; settlement is not a taker sell. All 81 markets had a fee estimate; the catalog snapshot predated only 13 of the 85 notes. The observed Hunch sample supported a 1% builder fee on 71/71 rows. Venue rates are not assumed historically exact. Varying the venue rate from zero to 7% kept the 1.50 fixed hold run around **+3.40 to +3.86**, conditional on the same book assumptions. Gas, deposit and withdrawal costs are not included.
- Only canonical outcome or agreeing saved outcome evidence with an observation time can release capital. No settlement at a guessed expiry; conflicts and missing proof are not counted as wins. No synthetic messages representing imaginary fills go to the model.
- Across this investigation, including repeated versions, controls and feedback prompts, OpenRouter returned charges for **610 actual calls: $2.9482**. Median input was **1,839 tokens**, 90th percentile **2,009**, median output **34**. Only two requests reported cached tokens. Repeated inputs are not a cache discount guarantee. The shared key's account-wide usage includes other services.

**Next useful evidence:** compare future decisions against the same fixed baseline, logging missed fills, actual all-in prices and fees, and discretionary exits. Do not select thresholds on these eight fills or fund a larger pilot because the historical fixed run did well.
