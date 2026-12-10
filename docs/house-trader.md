# House Trader pilot

The pilot is an internal, segregated Polymarket account for Hunch capital, with
no user login, no third-party deposits, and no dependency on Telegram or Mini App.
Use a fresh controller key. Do not copy a treasury, rewards, operator,
or employee key. The balance of this wallet, not the software cap, is the
maximum exposure if its raw key is compromised.

## Local checks

For AI decisions the API and worker share a bounded portfolio and recent-action
projection. The editable common strategy precedes step instructions. The
default memory is eight decisions; clearing it moves a cutoff, not the ledger.
Signal polling is configurable (1–15 minutes, default 1); reconciliation is
independent. Prompt prefixes are stable where possible, not a cache guarantee.
Optionally add `HUNCH_HOUSE_TRADER_OPENROUTER_API_KEY` to `/hunch/prod/ai`
and reload the API and House Trader worker. Only House Trader inference uses
this override. The superadmin billing endpoint reads provider credit/usage
figures (cached 60 seconds); a provider error is unavailable, never zero.

Optional operator Telegram reporting uses the existing API bot credential
(`HUNCH_TELEGRAM_BOT_TOKEN`). No environment chat list or incoming bot commands.
Only explicitly verified destinations receive future changes. A separate
sender drains the journal; no Telegram call runs in a trade transaction.
Every five seconds it checks for new activity, claiming up to eight journal
rows per destination in order. Reports include decisions, confirmed fills,
settlements, controls and attention items, not the queue or routine wallet
checks. A later position-close marker is not a second trade. After six hours
without a successful report, the next idle check sends a portfolio snapshot.
Trading figures are in pUSD; AI spend is billed separately in USD. Realized
P&L on a sale or settlement uses only the shares exited and their original
cost. Missing cost or stale marks are unavailable, never assumed zero.
Known rejections retry with backoff; uncertain deliveries are not replayed.
Sent entries are discarded, unconfirmed/pending journal rows expire after
48 hours. Removing a destination drops its queue, not its trading audit.
The transient journal references no market/token for retention and does not
protect any market from cleanup; titles are looked up at delivery time.

- `node --import tsx apps/api/src/house-trader-tests.ts` and the same script
  under Bun verify policy, signatures and receipt parsing without network.
- `HOUSE_FIXTURE_URL=postgresql://…@127.0.0.1:PORT/house_fixture node --import tsx apps/api/src/house-trader-pg-fixture.ts`
  uses a fresh schema in an explicitly named disposable PostgreSQL 16 database.
- Review the deployment and funding steps separately before starting any live
  process. Local tests do not attest provider allowlists, EIP-1271 verification
  on the live deployed wallet, live relayer credentials, or execution quality.

## Production setup and pilot

- Normal production deploys start the House Trader worker on the backend
  release image. Docker restarts it after a daemon restart or reboot unless it
  was explicitly stopped. This does not create an account or enable trading.
  Create, Start/Pause, and strategy settings are controlled in the admin panel.
  The application API uses the existing common service modules; their
  bootstrap imports API config, but the trader does not sign with Privy.
- Create `/hunch/prod/house-trader` in the same AWS region as the deployment.
  Store a JSON object with **only** `HUNCH_HOUSE_TRADER_PRIVATE_KEY`. Keep it
  out of the repo, common secret bundles, and all `.env` files.
- The worker reads this bundle directly from Secrets Manager at startup with
  the same client and EC2 instance role as the other production workers.
  No wallet key file, staging script, or new AWS credentials are needed.
  The worker keeps the key in memory and checks that it matches the expected
  public controller. A separate bundle keeps it out of other workers' startup
  config, but is not an IAM boundary: workloads with the same role can read it.
- Set `HUNCH_HOUSE_TRADER_EXPECTED_CONTROLLER` in `/opt/hunch/.env` to the
  public address derived offline. To delegate full bot operation without
  promoting an administrator to superadmin, optionally set
  `HUNCH_HOUSE_TRADER_OPERATOR_ADMIN_IDS` to a comma-separated list of
  `admin_accounts.id` UUIDs and reload the API. Only active interactive
  `admin` accounts on that list are admitted; `sadmin` accounts retain access.
  Remove an ID and reload the API to revoke this delegation. This setting
  grants bot controls (including sales, withdrawals and Telegram destinations)
  only; it does not grant admin-account management or shared OpenRouter billing.

Never switch keys for an existing funded controller or to recover an in-flight
operation. The worker's configuration check uses the immutable image ID of the
healthy running API and supports standalone Compose 1.29 and v2.

From the deployed backend directory, run the config check. It calls AWS to
verify the dedicated key, prints only its public controller and status, and
exits before opening the database or contacting Polymarket. It does not
restart the running worker, download images, or build them.

```bash
bash ops/house-trader-worker.sh check
```

Before enabling trading, confirm venue eligibility from the actual deployment
environment; do not use routing to bypass access restrictions. Use the admin
panel to pause trading. For an emergency container stop or manual recovery,
`bash ops/house-trader-worker.sh stop` and `start` remain available; a subsequent
normal deploy starts the worker again without changing the saved strategy.

- Finance → Trading Bot (interactive superadmin or delegated operator) creates
  the account paused.
  Setup deploys the canonical Deposit Wallet if needed and verifies its
  controller and approvals at a finalized Polygon block, plus CLOB
  credentials, before showing the deposit address. Order approvals cover
  pUSD and Conditional Tokens for standard and negative-risk CTF markets
  (including both for the distinct Neg Risk Adapter), and pUSD and
  PositionManager for the shared V2 ExchangeV3. After repeated proven
  setup failures, check the venue/relayer and use **Retry wallet setup**.
  Fund a small amount of Polygon pUSD only after setup is complete. Native
  Polygon gas for cash-out is sent separately to the controller.
- The trader follows native Hunch holder-research signals accepted for
  publication, with the recorded contract, side and price; no chat receipts
  are consulted. Optional AI uses context already stored for the instrument.
  Strategy, limits, and optional AI instructions are edited in the admin panel.
  Start/Resume starts with signals published after that click, not the existing
  backlog. There is no cron: the worker waits one minute **after each cycle**
  and does not overlap cycles. Each cycle reads up to 32 signal candidates and
  picks up to six queued actions, prioritizing exits and operator actions.
- BUY checks the live catalog before quoting and again immediately before
  submitting: published signal, matching side and token, signal age, category,
  active market, and time to close. Entry is a FOK order within the saved
  price/slippage and capital limits. While an order or position is open for
  that market, another BUY on either side cannot send; the same signal cannot
  send again after a restart. A new qualifying signal may enter after a
  verified close. An uncertain submission is reconciled by its original hash,
  not replaced. Finalized receipts can still be found from locally retained
  transaction references when the provider order is unavailable. A missing order
  or transaction without trustworthy evidence leaves the reserve pending and
  needs investigation; it is not proof of no execution. Automatic exits do not enqueue alongside another exit for the
  position. A genuine model HOLD is not an error and does not block a price
  exit or redemption. Safe pre-submission model failures retry at 5, 15, then
  60 minutes; daily budget exhaustion is checked again after UTC midnight.
  This authorizes a fresh evaluation, never resubmission of an uncertain order.
- The pilot preset caps total exposure at 100 pUSD, buys at 15/day UTC,
  and exposure per event at 1.50. Sol 6.2 decides whether to buy a
  1.50 pUSD ticket including fees or skip; AI spending is capped at $1/day UTC.
  All categories are eligible. Signals must be at most 30 minutes old, with
  5 minutes to 30 days left on the market. The preset holds to settlement:
  no automatic take-profit, stop-loss, trailing stop or model sale. Manual
  exits remain available. Prompts, limits and exit rules are editable.
  See the [60-day replay, category results and limitations](house-trader-replay-2026-12-06.md).
  Loading pilot defaults edits a draft. It does not save, start trading, or
  alter any previously saved account. The **Activity** section shows recent decisions and
  outstanding actions, including rejection, missing evidence, transaction
  finality, and the worker's last completed cycle.
- With AI exit enabled, the default evaluates the open position once, then
  when the selected recent Hunch evidence materially changes (or the operator
  changes strategy). Expiring notes and database timestamp refreshes aren't
  new facts. If AI exits are enabled, pilot defaults allow another review on
  a 10¢/share change in net executable price, at most once per 10 minutes
  for price alone; 0 disables this trigger. Saved strategies retain their
  setting. Choose Sol 6.2 or Sol 6.1 for both phases in the admin panel.
  Original signal, executable size examples, fee estimates and available
  budgets are separate from prose. After inference the worker checks the book
  and fees again and cannot send a worse deal than the one the model saw.
- Optional trailing stop: arm on a net gain vs cost; exit on a relative
  drawdown from the observed full-depth peak. Highs survive a worker restart
  but not a new strategy revision. Hard exits take priority over a model HOLD;
  we recheck their authority at the final send boundary. Missing/stale books,
  failed RPC and unverified fills are not evidence of a zero price or a sale.
- New reporting periods clear decision memory and compare realized plus
  marked open P&L against a snapshot. Missing marks stay unknown. Periods
  never reset spend limits, pending work, trailing peaks, holdings or receipts.
  The model's rolling context labels confirmed manual reductions and closes.
- The panel lists open positions by market and side, confirmed shares,
  average entry and remaining cost basis. A delayed or unavailable balance
  check is not reported as a closed position. Realized P&L is separate from
  estimated unrealized P&L (value minus remaining filled cost). Open-market
  estimates use the freshest indexed bid for the exact held token, and settled
  markets use the listed payout. Missing or expired marks are not treated as
  zero; a portfolio subtotal identifies its coverage. Estimates exclude exit
  fees and order book depth and never drive order execution.
- For a withdrawal, enter an amount and recipient address in the admin panel,
  then confirm the exact Polygon pUSD preview. Once confirmed, subsequent
  execution and recovery remain bound to that address and amount. A confirmed
  manual sell/withdrawal must reach its first send boundary within three
  minutes. If it does not, request a fresh preview; already submitted work
  still reconciles.
- Pause blocks new automatic BUY/SELL authorizations. It does not recall a
  submission whose send boundary was already crossed, disable settled
  redemption, or disable confirmed manual actions. Unknown outcomes remain
  reserved. Never clear a pending row merely because an API returned not found.
  For batch recovery, an expired deadline plus an unchanged nonce on finalized
  Polygon proves that the old signed batch did not execute. Relayer batches
  are signed with a ten-minute deadline; this does not extend the three-minute
  operator confirmation window for reaching the first send boundary.
- If the batch acknowledgment is lost, the worker can recover withdrawal and
  redemption from bounded, exact finalized transfer/nonce evidence. If it
  cannot establish that proof, leave the batch pending. A restart can replay
  the exact same encrypted and hash-bound treasury transaction, never replace
  it with a new nonce while its outcome is unknown. A consumed nonce without
  exact evidence still requires operator investigation.

First live acceptance, separately authorized: exact preview and known pilot
funding → one minimal entry → reconcile the order and finalize fills → exact
exit or redemption → withdraw pUSD to the confirmed destination. Inspect both wallet
balances and actual transaction receipts. Do not scale up based on gross
historical signal results.

Start queues an on-chain permission check for the existing wallet. An operator can also use **Check & repair wallet permissions**; a missing finalized approval may require an allowlisted relayer batch. An ambiguous submitted setup is observed, not sent again. No-chase (0 adverse entry bps) limits the signed per-share BUY price to the original signal ask; it cannot guarantee a fill.

Closed or expired markets without a catalog winner are checked against the finalized Polygon oracle. V2 redemption specifies the tracked number of shares. V1 adapters redeem a whole condition: the worker requires exactly its recorded inventory and no sibling at preflight. It cannot atomically prevent somebody sending extra shares between that read and the relayer transaction. Any payout stays in the same dedicated wallet; inconsistent tracked burn or proceeds require reconciliation. A losing V1 position is only written off on a finalized zero numerator, not on a rounded estimate. Never mix third-party assets into this wallet.
