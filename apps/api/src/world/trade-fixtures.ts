import { randomUUID } from "node:crypto";
import {
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { CASH, worldId } from "./catalog.js";
import { fixtureTime, fixtureMarket } from "./fixtures.js";
import { authority, program, sha } from "./trade-signing.js";
import { termsFor, type Intent, type WorldOrder } from "./trade-contract.js";
import type { CoreOptions } from "./trade-core.js";

export function sample(sponsored = false, params: Partial<Intent> = {}) {
  const trader = Keypair.generate(),
    lander = Keypair.generate(),
    payer = sponsored ? Keypair.generate() : trader;
  const data = Buffer.alloc(320);
  data.set([219, 190, 213, 55, 0, 227, 198, 154]);
  authority.toBuffer().copy(data, 8);
  new PublicKey(CASH).toBuffer().copy(data, 40);
  data.writeBigUInt64LE(55n, 168);
  const [ledger, bump] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("market"),
      authority.toBuffer(),
      new PublicKey(CASH).toBuffer(),
      data.subarray(168, 176),
    ],
    program,
  );
  data[188] = bump;
  const mint = (label: string) =>
    PublicKey.findProgramAddressSync(
      [Buffer.from(label + "_mint"), ledger.toBuffer()],
      program,
    )[0];
  const yes = mint("yes"),
    no = mint("no");
  yes.toBuffer().copy(data, 72);
  no.toBuffer().copy(data, 104);
  const market = fixtureMarket(91);
  market.accounts[CASH] = {
    yesMint: yes.toBase58(),
    noMint: no.toBase58(),
    marketLedger: ledger.toBase58(),
    isInitialized: true,
  };
  const scope = { wallet: trader.publicKey.toBase58(), userId: randomUUID() };
  const intent: Intent = {
    requestId: randomUUID(),
    wallet: scope.wallet,
    marketId: worldId(market.ticker),
    tokenId: worldId((params.outcome === "NO" ? no : yes).toBase58()),
    side: "BUY",
    outcome: "YES",
    currency: "USDC",
    amountRaw: "1000000",
    slippageBps: 100,
    ...params,
  };
  const terms = termsFor(intent, market, fixtureTime);
  const src = Keypair.generate().publicKey,
    dst = Keypair.generate().publicKey;
  // Synthetic instruction, not a World payload. Signatures and serialization are real, offline Ed25519.
  const msg = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [
      new TransactionInstruction({
        programId: program,
        keys: [
          { pubkey: lander.publicKey, isSigner: true, isWritable: true },
          { pubkey: trader.publicKey, isSigner: true, isWritable: false },
          {
            pubkey: new PublicKey(terms.tokenId.slice(6)),
            isSigner: false,
            isWritable: false,
          },
          { pubkey: ledger, isSigner: false, isWritable: false },
          { pubkey: src, isSigner: false, isWritable: true },
          { pubkey: dst, isSigner: false, isWritable: true },
        ],
        data: Buffer.from("offline"),
      }),
    ],
  }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  const transaction = Buffer.from(tx.serialize()).toString("base64");
  function sign(k: Keypair) {
    const signed = new VersionedTransaction(msg);
    signed.sign([k]);
    return signed.signatures[
      msg.staticAccountKeys.findIndex((p) => p.equals(k.publicKey))
    ];
  }
  const sig = bs58.encode(sign(trader));
  const policy: CoreOptions["policy"] = {
    lander: lander.publicKey.toBase58(),
    verifyRoute: async (x) => x.messageHash === sha(msg.serialize()),
  };
  const order: WorldOrder = {
    inputMint: terms.inputMint,
    outputMint: terms.outputMint,
    transaction,
    inAmount: intent.amountRaw,
    outAmount: "2000000",
    minOutAmount: "1980000",
    otherAmountThreshold: "1980000",
    slippageBps: 100,
    transactionVersion: "v0",
    lastValidBlockHeight: 500,
    contextSlot: 123,
    executionMode: "sync",
    priceImpactPct: "0.001",
  };
  tx.sign([trader, lander, payer]);
  const entry = (id: number, token: string, amount: string) => ({
    accountIndex: id,
    owner: scope.wallet,
    mint: token,
    uiTokenAmount: { amount, decimals: 6 },
  });
  const receipt = {
    transaction: [Buffer.from(tx.serialize()).toString("base64"), "base64"],
    meta: {
      err: null,
      preTokenBalances: [
        entry(
          msg.staticAccountKeys.findIndex((k) => k.equals(src)),
          terms.inputMint,
          intent.amountRaw,
        ),
        entry(
          msg.staticAccountKeys.findIndex((k) => k.equals(dst)),
          terms.outputMint,
          "100",
        ),
      ],
      postTokenBalances: [
        entry(
          msg.staticAccountKeys.findIndex((k) => k.equals(src)),
          terms.inputMint,
          "0",
        ),
        entry(
          msg.staticAccountKeys.findIndex((k) => k.equals(dst)),
          terms.outputMint,
          "1990223",
        ),
      ],
    },
  };
  const account = async () => ({ data, owner: program.toBase58() });
  return {
    policy,
    account,
    sig,
    market,
    intent,
    scope,
    terms,
    receipt,
    order,
    msg,
    data,
  };
}
