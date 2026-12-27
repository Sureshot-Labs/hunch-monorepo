import { ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { cashSwapMessage, manifestProgram } from "./cash-swap.js";
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { CASH, type WorldMarket } from "./catalog.js";
import {
  worldCashLeg,
  ensure,
  type Terms,
  type WorldOrder,
} from "./trade-contract.js";

export const program = new PublicKey(
  "prediCtPZCttYMvm2W3PtxmMxLmT1dtN7riU6Cxh6tM",
);
export const authority = new PublicKey(
  "DDucv2DeUsTsg1rfAcWAnUSUVpqfdHEzxX66ARB2JYVg",
);
type Account = { owner: string; data: Buffer };
export type AccountReader = (key: string) => Promise<Account | null>;
export const sha = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

export async function assertMarket(m: WorldMarket, read: AccountReader) {
  const a = m.accounts[CASH],
    ledger = new PublicKey(a.marketLedger);
  const raw = await read(a.marketLedger);
  ensure(
    raw?.owner === program.toBase58() && raw.data.length >= 320,
    "invalid_market_account",
  );
  const b = raw.data;
  const [pda, bump] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("market"),
      authority.toBuffer(),
      new PublicKey(CASH).toBuffer(),
      b.subarray(168, 176),
    ],
    program,
  );
  const mint = (name: string) =>
    PublicKey.findProgramAddressSync(
      [Buffer.from(name + "_mint"), ledger.toBuffer()],
      program,
    )[0].toBase58();
  ensure(
    b
      .subarray(0, 8)
      .equals(Buffer.from([219, 190, 213, 55, 0, 227, 198, 154])) &&
      authority.toBuffer().equals(b.subarray(8, 40)) &&
      pda.equals(ledger) &&
      b[188] === bump &&
      bs58.encode(b.subarray(40, 72)) === CASH &&
      bs58.encode(b.subarray(72, 104)) === a.yesMint &&
      mint("yes") === a.yesMint &&
      bs58.encode(b.subarray(104, 136)) === a.noMint &&
      mint("no") === a.noMint,
    "invalid_market_account",
  );
  ensure(b.readBigUInt64LE(176) === 0n, "market_closed");
}

// The wallet signs the reviewed v0 message. The only other signer is Lander.
// Verify decoded effects locally; no server signature or per-order grant.
export type SigningPolicy = {
  lander: string;
  verifyRoute: (input: {
    instructions: TransactionInstruction[];
    terms: Readonly<Terms>;
    minOut: string;
    quotedOut: string;
    cashLeg?: string;
    messageHash: string;
    feePayer: string;
    readAccount?: AccountReader;
  }) => Promise<boolean>;
};

function decode(encoded: string) {
  ensure(encoded.length <= 1644, "invalid_transaction");
  const bytes = Buffer.from(encoded, "base64");
  ensure(
    bytes.length <= 1232 && bytes.toString("base64") === encoded,
    "invalid_transaction",
  );
  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(bytes);
  } catch {
    throw new Error("invalid_transaction");
  }
  ensure(
    tx.version === 0 && bytes.equals(tx.serialize()),
    "invalid_transaction",
  );
  return tx;
}

// The direct CASH router also invokes Janus. Its 200k default can run out
// mid-CPI (~262k observed). Give those two programs one default budget each,
// keeping the total priority payment at or below the original quote.
// Only unsigned previews are normalized, before route checks and simulation.
export function sizeWorldCashBuy(terms: Terms, quote: WorldOrder): WorldOrder {
  if (
    !quote.transaction ||
    terms.side !== "BUY" ||
    terms.currency !== "CASH" ||
    terms.cashConversion
  )
    return quote;
  const tx = decode(quote.transaction);
  if (tx.signatures.some((s) => s.some((v) => v !== 0))) return quote;
  const msg = tx.message;
  const budget = msg.compiledInstructions.filter((ix) =>
    msg.staticAccountKeys[ix.programIdIndex]?.equals(
      ComputeBudgetProgram.programId,
    ),
  );
  const limitIx = budget.find((ix) => ix.data[0] === 2 && ix.data.length === 5);
  const priceIx = budget.find((ix) => ix.data[0] === 3 && ix.data.length === 9);
  const defaultUnits = 200_000;
  if (
    budget.length !== 2 ||
    !limitIx ||
    !priceIx ||
    Buffer.from(limitIx.data).readUInt32LE(1) !== defaultUnits
  )
    return quote;
  const price = Buffer.from(priceIx.data).readBigUInt64LE(1);
  limitIx.data = ComputeBudgetProgram.setComputeUnitLimit({
    units: defaultUnits * 2,
  }).data;
  priceIx.data = ComputeBudgetProgram.setComputeUnitPrice({
    microLamports: price / 2n,
  }).data;
  return {
    ...quote,
    transaction: Buffer.from(tx.serialize()).toString("base64"),
  };
}

// The program key selects the template, never the trusted accounts. Compare
// the complete recompiled message both on preparation and on submission.
function cashRoute(tx: VersionedTransaction) {
  return tx.message.staticAccountKeys.some(
    (k) => k.toBase58() === manifestProgram,
  )
    ? "manifest"
    : "whirlpool";
}

export async function inspectOrder(
  terms: Terms,
  quote: Pick<
    WorldOrder,
    "transaction" | "lastValidBlockHeight" | "minOutAmount" | "outAmount"
  > & { routePlan?: WorldOrder["routePlan"]; cashLeg?: string },
  read: AccountReader,
  policy: SigningPolicy,
) {
  ensure(
    quote.transaction && quote.lastValidBlockHeight,
    "missing_transaction",
  );
  const tx = decode(quote.transaction),
    msg = tx.message;
  const signers = msg.staticAccountKeys
    .slice(0, msg.header.numRequiredSignatures)
    .map((k) => k.toBase58());
  const payer = terms.wallet;
  if (terms.cashConversion) {
    const rebuilt = cashSwapMessage(
      terms,
      quote.outAmount,
      msg.recentBlockhash,
      cashRoute(tx),
    );
    ensure(
      BigInt(quote.minOutAmount) === (BigInt(quote.outAmount) * 99n) / 100n &&
        tx.signatures.every((s) => s.every((v) => v === 0)) &&
        Buffer.from(rebuilt.serialize()).equals(msg.serialize()),
      "invalid_conversion",
    );
    return {
      walletAtaCreations: undefined,
      messageHash: sha(msg.serialize()),
      userIndex: 0,
      transaction: quote.transaction,
      lastValidBlockHeight: quote.lastValidBlockHeight,
    };
  }
  const expected = [payer, policy.lander];
  ensure(
    new Set(expected).size === expected.length &&
      signers.length === expected.length &&
      signers[0] === payer &&
      expected.every((k) => signers.includes(k)) &&
      tx.signatures.every((s) => s.every((v) => v === 0)),
    "invalid_signers",
  );
  ensure(msg.addressTableLookups.length <= 8, "invalid_lookup");
  const tables = await Promise.all(
    msg.addressTableLookups.map(async (lookup) => {
      const info = await read(lookup.accountKey.toBase58());
      ensure(
        info?.owner === AddressLookupTableProgram.programId.toBase58(),
        "invalid_lookup",
      );
      const table = new AddressLookupTableAccount({
        key: lookup.accountKey,
        state: AddressLookupTableAccount.deserialize(info.data),
      });
      ensure(table.isActive(), "invalid_lookup");
      return table;
    }),
  );
  const { instructions } = TransactionMessage.decompile(msg, {
    addressLookupTableAccounts: tables,
  });
  const used = new Set(
    instructions.flatMap((ix) => ix.keys.map((k) => k.pubkey.toBase58())),
  );
  ensure(
    used.has(terms.wallet) &&
      used.has(policy.lander) &&
      used.has(terms.marketLedger) &&
      used.has(terms.tokenId.slice(6)),
    "invalid_trade_accounts",
  );
  const messageHash = sha(msg.serialize());
  const cashLeg = quote.routePlan ? worldCashLeg(terms, quote) : quote.cashLeg;
  const valid = await policy.verifyRoute({
    instructions,
    terms: { ...terms },
    minOut: quote.minOutAmount,
    quotedOut: quote.outAmount,
    cashLeg,
    messageHash,
    feePayer: payer,
    readAccount: read,
  });
  ensure(valid === true, "unapproved_route");
  return {
    messageHash,
    // Preserve instruction indexes only in memory to interpret a failed simulation.
    walletAtaCreations: instructions.map((ix) =>
      ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID) &&
      ix.keys[0]?.pubkey.toBase58() === terms.wallet &&
      ix.keys[2]?.pubkey.toBase58() === terms.wallet
        ? ix.keys[1]?.pubkey.toBase58()
        : undefined,
    ),
    ...(cashLeg ? { cashLeg } : {}),
    userIndex: signers.indexOf(terms.wallet),
    transaction: quote.transaction,
    lastValidBlockHeight: quote.lastValidBlockHeight,
  };
}

export function validSignature(
  who: PublicKey,
  bytes: Uint8Array,
  sig: Uint8Array,
) {
  return (
    sig.length === 64 &&
    PublicKey.isOnCurve(who.toBytes()) &&
    verify(
      null,
      bytes,
      createPublicKey({
        key: Buffer.concat([
          Buffer.from("302a300506032b6570032100", "hex"),
          who.toBuffer(),
        ]),
        format: "der",
        type: "spki",
      }),
      sig,
    )
  );
}

// Accept only the detached user signature. The message and all other slots
// originate on the server. Persist the first signature BEFORE invoking Lander.
export async function assemble(
  transaction: string,
  wallet: string,
  hash: string,
  userSignature: string,
  policy: SigningPolicy,
  conversion?: { terms: Terms; out: string },
) {
  const tx = decode(transaction),
    bytes = tx.message.serialize();
  ensure(sha(bytes) === hash, "message_changed");
  const signers = tx.message.staticAccountKeys.slice(
    0,
    tx.message.header.numRequiredSignatures,
  );
  const holder = new PublicKey(wallet);
  const sig = bs58.decode(userSignature);
  ensure(validSignature(holder, bytes, sig), "invalid_signature");
  tx.addSignature(holder, sig);
  ensure(
    conversion
      ? signers.length === 1 &&
          signers[0].equals(holder) &&
          conversion.terms.wallet === wallet &&
          Buffer.from(
            cashSwapMessage(
              conversion.terms,
              conversion.out,
              tx.message.recentBlockhash,
              cashRoute(tx),
            ).serialize(),
          ).equals(bytes)
      : signers.length === 2 &&
          signers[0].toBase58() === wallet &&
          signers[1].toBase58() === policy.lander &&
          signers.some((s) => s.toBase58() === policy.lander) &&
          signers.every((s, i) =>
            s.toBase58() === policy.lander
              ? tx.signatures[i].every((b) => b === 0)
              : validSignature(s, bytes, tx.signatures[i]),
          ),
    "invalid_signers",
  );
  return {
    signature: bs58.encode(tx.signatures[0]),
    encoded: Buffer.from(tx.serialize()).toString("base64"),
  };
}
