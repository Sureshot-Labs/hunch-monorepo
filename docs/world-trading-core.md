# World Trading Core — local integration

This checkout does not enable trading. No server wallet, sponsorship, private
key, bot execution or signing grant is used. Signing is local to the selected
Solana wallet. The extra signature belongs to World Lander. The browser uses
the existing market form and FundingFlow. Telegram sends a navigation-only
`m_` Mini App link; unsigned query parameters never authorize a purchase.

## Configuration boundaries

- Server: explicit `WORLD_TRADING_ENABLED=true`, World API key, configured
  Solana RPC and `WORLD_TRADING_PINS` are all required to mount the module.
  The latter is a reviewed JSON object (see `apps/api/src/world/trade-host.ts`)
  containing `router: "dflow-v4"`, `lander: "LanderCPY8SMqLtqft8QHJSWe1efUTo8BSsqyGM6jXA"`
  and a reviewed positive `maxLamports` decimal string. The former development-only
  offset layouts are not valid. Unknown routers/actions fail closed. Set the same
  signer on web. Only the single-wallet, direct CASH and reviewed Manifest/Whirlpool
  USDC paths are admitted. The unsigned simulation checks SOL net cost and
  exact token debits, including no extra CASH from a multihop wallet.
- Lifecycle is independent. A legacy, unreleased or read-only catalog cannot
  authorize orders. Active/full is required to buy. Exit-only permits SELL.
  Account reads and settlement use their respective lifecycle capabilities.
  Recovery of existing requests remains owner-scoped. Signal execution,
  automation, cancel and the legacy Solana adapter are not enabled for World.
- Browser: separate build settings `NEXT_PUBLIC_WORLD_TRADING_ENABLED` and
  `NEXT_PUBLIC_WORLD_LANDER`. A public key, not an API secret, goes into the
  browser. Align the client flags with backend availability before release.
- The V2 funding policy must explicitly include World and eligible sources.
  Solana USDC is one physical balance, shared with the existing Solana wallet.
  CASH is its own mint, not a second USDC balance or an assumed 1:1 conversion.
  An exact-input client conversion may fund the USDC deficit via Relay.
  Only supported V2 ERC20 deposit evidence is accepted. V3 is deliberately
  unavailable until its token recipient is proved. On Solana, correlate a
  provider transaction signature with finalized owner/mint deltas and exact
  transfer events. A separate review follows conversion; no automatic BUY.
  The web Max preset covers one spendable mint, not a sum of hypothetical
  bridges. There is no automatic CASH-to-other-venue route.

## Contract for web and iOS

All paths under `/trade/world` require authentication and X-HUNCH-WALLET.
Use exact case-sensitive Solana addresses. Never call signAndSendTransaction.

1. POST quote (indicative), POST prepare (review) accept
   `{requestId,wallet,marketId,tokenId,side,outcome,currency,amountRaw,slippageBps}`.
   UUID per intent, marketId = world:<ticker>, tokenId = world:<outcome mint>,
   BUY/SELL and YES/NO, USDC/CASH, exact integer strings in millionths.
   Review the immutable terms and minOutAmount. Verify v0 message bytes and
   signer slots: wallet first, pinned Lander second. Do not initialize markets.
2. Partially sign the unchanged message once. POST submit with requestId and
   detached base58 signature. Persist the ID per user/wallet/outcome before
   sending, not the signed bytes. No other instruction or signature is accepted.
3. GET orders/:requestId or GET pending?mint=<raw mint> after interruption.
   Submitted is not filled. Do not resend. Confirmed fills update orders,
   executions and the position in one DB transaction. Review after expiry is
   not proof of failure: POST acknowledge with requestId and
   acceptUnknownResult=true only by user choice; refresh before a new review.
   A bounded API timer checks submitted and uncertain attempts, never resends.
4. GET account and GET activity?cursor=...; POST settle with {} or {cursor}
   refreshes balances and ingests redemption/burn evidence without submitting
   any transaction. Do not call a manual redeem endpoint. A winning outcome
   alone is not receipt of funds. Use the actual receiver and currency;
   totalUsd is a USD valuation. Unknown balance and incomplete history are not zero.

## Verification and release limits

Offline: pnpm -F api test:world and test:world:trade:pg against a migrated,
disposable local PG16 world_core_fixtureN. Browser: bun test tests/trade
tests/funding tests/telegram tests/account-value tests/portfolio.
Before live, independently verify provider-supplied unsigned v0 BUY and SELL
examples for both settlement mints, Lander identity, route ABI and SOL/rent
limits, eligible jurisdiction rules, real receipt variants and release flags.
The offline tests are not evidence of live provider compatibility.

## Fixture provenance

World unsigned quotes and Relay quotes were sampled December 17, 2026 on
synthetic addresses. World fixtures contain only decompiled instructions,
with opaque record IDs erased. Relay request IDs and salts were replaced
and commitments recalculated. Quote V3 is selected only for World; the
depository remains V2. See [Relay validation](https://docs.relay.link/references/api/api_core_concepts/input-validation),
[settlement SDK](https://github.com/relayprotocol/relay-settlement/blob/main/packages/sdk/src/order/index.ts)
and [router types](https://github.com/sevenlabs-hq/carbon/tree/main/decoders/dflow-aggregator-v4-decoder/src/types).
