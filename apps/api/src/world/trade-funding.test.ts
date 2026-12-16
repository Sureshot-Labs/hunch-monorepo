import assert from "node:assert/strict";
import test from "node:test";
import { pinnedWorldPolicy } from "./trade-host.js";
import { sample } from "./trade-fixtures.js";
import { withRelayClientSourceDebitPostcondition } from "../funding/execution/relay-client-source-debit.js";
import {
  RELAY_DEPOSITORY_V2,
  RELAY_APPROVAL_PROXY_V3,
} from "../funding-providers/relay/rehearsal.js";
import { RELAY_ROUTE_SPECS } from "../funding-providers/relay/mappings.js";
import {
  Keypair,
  TransactionInstruction,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import {
  validateFundingIntentPolicy,
  fundingVenueReceiveEnabled,
} from "../funding/policies/funding-policy-v2.js";
import { observeSolanaRelayCredit } from "../funding/reconciliation/relay-destination-receipts.js";
import { buildSignalBotBuyStartParam } from "../services/signal-bot-mini-app-links.js";
import { USDC } from "./trade-contract.js";

test("pinned layout binds spend and minimum, mint and owned token accounts before signing", async () => {
  const { terms, policy } = sample();
  const wallet = new PublicKey(terms.wallet),
    programId = Keypair.generate().publicKey;
  const keys = [
    wallet,
    ...[terms.inputMint, terms.outputMint].map((m) =>
      getAssociatedTokenAddressSync(new PublicKey(m), wallet),
    ),
    new PublicKey(terms.marketLedger),
  ].map((pubkey, i) => ({ pubkey, isWritable: true, isSigner: i === 0 }));
  const data = Buffer.alloc(24);
  data.writeBigUInt64LE(BigInt(terms.amountRaw), 8);
  data.writeBigUInt64LE(123n, 16);
  const route = new TransactionInstruction({ programId, keys, data });
  const verifier = pinnedWorldPolicy({
    lander: policy.lander,
    maxLamports: "1000000",
    layouts: [
      {
        program: programId.toBase58(),
        discriminator: "0000000000000000",
        size: 24,
        inputOffset: 8,
        minimumOffset: 16,
        ownerIndex: 0,
        sourceIndex: 1,
        destinationIndex: 2,
        marketIndex: 3,
      },
    ],
  });
  const verify = (instructions: TransactionInstruction[]) =>
    verifier.verifyRoute({
      terms,
      feePayer: terms.wallet,
      messageHash: "test",
      instructions,
      minOut: "123",
    });
  assert.equal(await verify([route]), true);
  assert.equal(await verify([route, route]), false);
  assert.equal(
    await verify([
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 99999999999n }),
      route,
    ]),
    false,
  );
  data.writeBigUInt64LE(122n, 16);
  assert.equal(await verify([route]), false);
  data.writeBigUInt64LE(123n, 16);
  keys[2].pubkey = wallet;
  assert.equal(await verify([route]), false);
});
test("World debit evidence is scoped to the validated V2 deposit; V3 is not assumed to be the receiver", () => {
  const routeId = "polygon-pusd-to-solana-usdc",
    asset = RELAY_ROUTE_SPECS[routeId].source;
  const receipt = (to: string, worldDestination: boolean) =>
    withRelayClientSourceDebitPostcondition({
      routeId,
      sourceAmount: { asset, raw: "1" },
      worldDestination,
      actionValidationResult: {
        signerAddress: "0x1111111111111111111111111111111111111111",
      },
      action: {
        kind: "evm_transaction",
        networkId: asset.networkId,
        to,
        actionId: "relay:deposit",
      } as Parameters<
        typeof withRelayClientSourceDebitPostcondition
      >[0]["action"],
    });
  assert.equal(receipt(RELAY_DEPOSITORY_V2, true).expectedSourceRaw, "1");
  assert.equal(
    receipt(RELAY_APPROVAL_PROXY_V3, true).expectedSourceRaw,
    undefined,
  );
  assert.equal(
    receipt(RELAY_DEPOSITORY_V2, false).expectedSourceRaw,
    undefined,
  );
});
test("World funding is opt-in and permits no delegation", () => {
  const policy = validateFundingIntentPolicy({
    version: 2,
    venues: ["world"],
    receive: {
      assets: ["solana:usdc", "polygon:pusd", "polygon:usdc", "base:usdc"],
      privy: false,
    },
    paused: false,
  });
  assert.ok(policy.ok, JSON.stringify(policy.issues));
  const runtime = policy.runtimePolicy;
  assert.equal(fundingVenueReceiveEnabled(runtime, "world"), true);
  assert.equal(runtime.venues[0]?.delegatedExecutionEnabled, false);
  assert.equal(runtime.routes.length, 3);
  assert.ok(runtime.routes.every((r) => r.destinationAsset.assetId === USDC));
  assert.ok(
    runtime.walletPreparation.every((w) => w.signerPath === "web_client"),
  );
  const start = buildSignalBotBuyStartParam({
    eventId: "world:BTC",
    marketId: "world:BTC-5",
    side: "NO",
    amountUsd: 5,
  });
  assert.equal(
    start,
    "m_" + Buffer.from("w:BTC|BTC-5|N").toString("base64url"),
  );
});
test("Relay credits only matched finalized Solana receipt, correct owner, signature, mint and delta", async () => {
  const owner = Keypair.generate().publicKey;
  const wallet = owner.toBase58();
  const ata = getAssociatedTokenAddressSync(
    new PublicKey(USDC),
    owner,
  ).toBase58();
  const sig = "A".repeat(87);
  const tx = {
    slot: 11,
    transaction: {
      signatures: [sig],
      message: { accountKeys: [ata], instructions: [{}] },
    },
    meta: {
      err: null,
      preTokenBalances: [],
      postTokenBalances: [
        {
          accountIndex: 0,
          mint: USDC,
          owner: wallet,
          uiTokenAmount: { amount: "100", decimals: 6 },
        },
      ],
      innerInstructions: [
        {
          index: 0,
          instructions: [
            {
              program: "spl-token",
              parsed: {
                type: "transfer",
                info: { amount: "100", source: "source", destination: ata },
              },
            },
          ],
        },
      ],
    },
  };
  const input = {
    asset: { networkId: "solana:mainnet", assetId: USDC, decimals: 6 },
    now: new Date(),
    transactionHashes: [sig, sig],
    destinationAddress: wallet,
  };
  const rpc = { transaction: async () => tx, blockhash: async () => "block" };
  const events = await observeSolanaRelayCredit(input, rpc);
  assert.equal(events.length, 1);
  assert.equal(events[0].eventIndex, "inner:0:0");
  assert.equal(events[0].rawAmount, "100");
  for (const bad of [
    { ...input, destinationAddress: ata },
    { ...input, transactionHashes: ["B".repeat(87)] },
    { ...input, asset: { ...input.asset, assetId: wallet } },
  ])
    assert.deepEqual(await observeSolanaRelayCredit(bad, rpc), []);
  tx.meta.postTokenBalances[0].uiTokenAmount.amount = "99";
  assert.deepEqual(await observeSolanaRelayCredit(input, rpc), []);
});
