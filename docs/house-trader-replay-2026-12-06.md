# House Trader: a 60-day price-only replay

**Preset:** keep all categories. Let Sol 6.2 accept or reject a fixed 1.50 pUSD ticket with its existing entry prompt. Hold to settlement by default. The preset is an operator choice, not a claim of future profitability. It does not change a saved strategy.

## What was measured

- Hunch initial Polymarket signals, October 7 to December 6, 2026, 00:29 UTC. Of 168 publications, 31 exceeded the 30-day horizon and four lacked the required identity/timing. All 133 eligible signals had their own historical side quote. For 19 we found a newer valid Hunch quote by publication time. No external market or execution API was needed.
- Enter at the last known ask and sell at the observed bid, assuming enough size at that price. Include estimated venue and builder fees; deduct actual reported inference charges separately. Never invent future ticks. Raw prices and closed minute averages are not full historical books. Most fee schedules cannot be independently dated to the signal. Stops observe discrete marks, can gap past their threshold and have optimistic execution. Resolved positions use the confirmed payout; open positions are marked, not counted as wins.
- 100 pUSD starting cash and exposure limit, 15 pUSD/day, 1.50/order and event. Compare this with an uncapped diagnostic that buys all 133. The initial and final 30-day slices each start from cash; the uninterrupted portfolio also carries holdings, spending and decision memory across their boundary. Its return is **not** the sum of those columns.
- Screen 412 price-exit variants (11 hard-stop levels including off, six trailing activation levels, six drawdowns, and fixed-profit comparators). Select two distinct rule families from the first period plus hold. Compare two entry prompts on the same timeline; do not choose a cutoff by the last period alone. Sol received a bounded rolling history, portfolio, exact side, original signal measurements, contemporaneous notes and a synthetic executable quote. No results or future notes were put in the prompt. A present-day model can still recognize old events; this is not a prospective test.

| Portfolio rule                                          | First 30 days | Last 30, fresh start | Continuous 60 | Entries (60d) |
| ------------------------------------------------------- | ------------: | -------------------: | ------------: | ------------: |
| Fixed entry, hold                                       |         −6.81 |                +1.14 |         +0.14 |            98 |
| Fixed entry, stop −15%                                  |         −4.32 |                +0.75 |         −3.26 |           108 |
| Fixed entry, stop −30%                                  |         −1.93 |                +7.10 |         +7.21 |           104 |
| Fixed entry, stop −50%, trail after +100% / 5% off peak |         +2.43 |                +1.10 |         +5.26 |           103 |
| Same stop/trail, Sol entry with new veto prompt         |         +3.19 |                +1.01 |         +5.89 |            57 |
| Existing Sol entry prompt, hold                         |         +3.01 |                +9.30 |    **+13.94** |        **54** |

All returns are pUSD after estimated trading fees and, where applicable, inference. With no portfolio caps the 133-entry hold returned +0.33, versus +4.12 for the 50% stop and 100%/5% trail. The best **in hindsight** among all fixed-entry 60-day rules was +8.09 (80% stop, 100%/5% trail), not the rule that won the first half.

The selected continuous scenario made 116 entry decisions: 54 buys, 62 skips and 17 other signals blocked by portfolio limits before inference. 33 closed wins, 15 closed losses, six open, peak ten simultaneous positions. Realized +12.28, open +2.35, inference −0.69, total **+13.94**; trading fees of 1.75 are already included. Maximum observed drawdown was 6.31. Three closes contributed +12.01 on their own. Using venue rounding, minimum nominal and the no-chase check **still with synthetic depth** reduced the result to **+6.50** on 41 entries. This is a material execution assumption, not live performance.

The selected scenario averaged $0.006 per entry decision and $0.012 per calendar day; the busiest observed UTC day cost about $0.046. These are replay usage measurements, not guaranteed provider prices. The separate $1/day preset is a cap, not planned spending.

### Model-driven exits

The exit challenger used the same entry prompt and reviewed the held side on new evidence or a material price change. It could sell at most half of the remaining position per decision. On the common, fully evaluated prefix through December 4, 23:44 UTC (just under 59 days), it made **144 partial sells**, on 40 positions, and returned **−7.51** versus **+9.41** for hold. Its attributed inference cost was $3.20 versus $0.67. Different exits change the portfolio supplied to subsequent entry decisions, so this measures the whole challenger, not the isolated effect of one sell. It also assumes the partial orders are executable.

The $8 run ceiling prevented 24 later model evaluations (21 exits, three entries). The remaining window was replayed offline with no new model-driven action when a cached result was unavailable; that scenario finished at −6.54, not a fully evaluated 60-day estimate. Actual OpenRouter charges for this experiment were **$7.967602** across 1,312 paid calls, or **$15.7964843** including the earlier two sets of replays. Mechanical and category sweeps did not use any paid calls.

## Categories and signal characteristics

Categories below use the same Hunch market category field as the worker for the 128 exact markets. Categories were joined from the catalog at analysis time, not reconstructed historical category revisions. The first P&L buys every signal without portfolio limits. The Sol column attributes actual decisions in the uninterrupted simulated portfolio; it is **not** a new inference run with each category excluded. W/L are profitable/losing closes after fees; open marks are reported separately.

| Category      | All signals | W / L / open | Uncapped P&L | Sol entries | Sol P&L incl. inference |
| ------------- | ----------: | -----------: | -----------: | ----------: | ----------------------: |
| Politics      |          70 |  45 / 19 / 6 |        −6.14 |          24 |                   +4.41 |
| Sports        |          31 |  20 / 11 / 0 |        +3.27 |          17 |                   +5.08 |
| Crypto        |          22 |   10 / 5 / 7 |        +6.85 |          10 |                   +6.08 |
| Technology    |           3 |    0 / 1 / 2 |        −1.57 |           1 |                   −0.04 |
| Economics     |           2 |    0 / 0 / 2 |        −1.37 |           0 |                   −0.01 |
| Mentions      |           2 |    1 / 1 / 0 |        −1.43 |           1 |                   −1.51 |
| Entertainment |           2 |    0 / 0 / 2 |        −0.01 |           1 |                   −0.06 |
| Other         |           1 |    1 / 0 / 0 |        +0.72 |           0 |                   −0.01 |

All 255 non-empty category combinations were replayed with portfolio limits and no model. Buying crypto + sports only returned +6.01, but omitted 35 profitable and 13 losing baseline closes. Excluding politics alone omitted 33 winners and 11 losers. In the uncapped sample a winning political close earned only 0.46 on average versus a loss of 1.50; a high win rate was not enough.

The best hindsight category combination that lost **no already-closed winner** excluded technology and economics. It retained the same 60 profitable closes (it did not create more), omitted one losing close and two unresolved positions, and returned +3.05 versus +0.14. All of its improvement appeared in the second half. That is not grounds for a blocklist.

None of the tested category combinations or feature rules simultaneously increased the number of winning closes, decreased losing closes, and preserved every original winner.

All 133 published signals had measured price-adjusted edge, wallet track record and volume, with timestamps and sample sizes. Only 28 had explicit cluster conviction and capital. Unavailable measurements mean unknown. Twenty had the `raw_opposed_flow` flag: the observed dollars on the opposite side outweighed the signal side by the configured margin, with enough opposing wallets. This is not the same as better traders opposing the signal.

- In the fixed-entry portfolio, dropping that flag lifted +0.14 to +5.03: eight losing and two winning original closes omitted; freed capacity added one winner and two losers. The restricted intersection **sports + raw-opposed** removed two losses, no wins, and improved both halves, but that is only two entries: HANJIN BRION–LGD (October 13) and NIP–M80 (November 24).
- The Sol baseline already skipped NIP–M80 and bought HANJIN BRION–LGD. Across categories Sol bought three profitable flagged political positions (Amapá +3.45, South Carolina +3.66, Iowa +1.59). Do not turn the flag into a universal veto.
- Requiring a cluster returned +6.90, but removed 43 winning and 19 losing baseline closes. A minimum measured edge of 15 percentage points returned +5.63 but omitted 16 winners and nine losers. These are exploratory filters, not validated new defaults. Changes to entry eligibility would also change the model's later portfolio and memory.
