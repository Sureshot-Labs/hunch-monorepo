import {
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import { CASH } from "./catalog.js";
import { USDC, type Terms } from "./trade-contract.js";
import { authority, program, type AccountReader } from "./trade-signing.js";
import { verifyPairedPools } from "./trade-paired-pools.js";

const router = "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH";
const eventAuthority = PublicKey.findProgramAddressSync(
  [Buffer.from("__event_authority")],
  new PublicKey(router),
)[0];
const janus = "JanusXpm3gsW3c9ErNoUgHppL8dGLvZKB7uekkJEYFP";
const manifest = "MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms";
const whirlpool = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";

// Anchor Group: authority, collateral mint, vault, id, bump, then the
// market vector at byte 119. Each member is (market ledger, u32).
const groupHeaderBytes = 123;
const memberBytes = 36;
const groupTag = Buffer.from("d1f9d03fb659bafe", "hex");

async function matchesMarketGroup(
  ix: TransactionInstruction,
  index: number,
  ledger: string,
  vault: PublicKey,
  read?: AccountReader,
) {
  const meta = ix.keys[index];
  if (!read || !meta || meta.isWritable || meta.isSigner) return false;
  const raw = await read(meta.pubkey.toBase58());
  if (!raw || raw.owner !== program.toBase58()) return false;
  const data = raw.data;
  const cash = new PublicKey(CASH);
  if (
    data.length < groupHeaderBytes ||
    !data.subarray(0, 8).equals(groupTag) ||
    !data.subarray(8, 40).equals(authority.toBuffer()) ||
    !data.subarray(40, 72).equals(cash.toBuffer()) ||
    !data.subarray(72, 104).equals(vault.toBuffer()) ||
    data.length !== groupHeaderBytes + memberBytes * data.readUInt32LE(119)
  )
    return false;
  const [address, bump] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("group"),
      authority.toBuffer(),
      cash.toBuffer(),
      data.subarray(104, 112),
    ],
    program,
  );
  if (!address.equals(meta.pubkey) || data[112] !== bump) return false;
  const market = new PublicKey(ledger).toBuffer();
  for (let i = groupHeaderBytes; i < data.length; i += memberBytes) {
    if (market.equals(data.subarray(i, i + 32))) return true;
  }
  return false;
}

// DFlow v4 Borsh SwapParams. Allow only the reviewed World and stable legs,
// not arbitrary action vectors with a plausible amount near the end.
export async function verifyWorldSwap(
  ix: TransactionInstruction,
  t: Readonly<Terms>,
  lander: string,
  out: string,
  min: string,
  cashLeg?: string,
  readAccount?: AccountReader,
) {
  const b = ix.data;
  const buy = t.side === "BUY",
    bridged = t.currency === "USDC";
  const token = t.tokenId.slice(6);
  const money = bridged ? USDC : CASH;
  if (
    t.inputMint !== (buy ? money : token) ||
    t.outputMint !== (buy ? token : money)
  )
    return false;
  const key = (i: number) => ix.keys[i]?.pubkey.toBase58();
  const ata = (mint: string) =>
    getAssociatedTokenAddressSync(
      new PublicKey(mint),
      new PublicKey(t.wallet),
      false,
      mint === USDC ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID,
    ).toBase58();
  if (
    ix.programId.toBase58() !== router ||
    b.length < 122 ||
    b.subarray(0, 8).toString("hex") !== "f8c69e91e17587c8" ||
    b.readUInt32LE(8) !== (bridged ? 5 : 3) ||
    b[12] !== 37
  )
    return false;
  let pos = 89; // RecordId carries 76 opaque bytes, no executable accounts.
  const take = (hex: string) => {
    const next = pos + hex.length / 2;
    const ok = b.subarray(pos, next).toString("hex") === hex;
    pos = next;
    return ok;
  };
  const legAmount = (first: boolean) => {
    if (pos + 8 > b.length) return false;
    const a = b.readBigUInt64LE(pos);
    pos += 8;
    return a === BigInt(first ? t.amountRaw : (cashLeg ?? "0")) && a > 0n;
  };
  if (bridged) {
    // SetMinimumLegPrices, USDC/CASH (6 decimals), in order of execution.
    if (!take(buy ? "3101000000" : "3102000000000000000000000006"))
      return false;
    if (!cashLeg || BigInt(cashLeg) <= 0n) return false;
    const price = b.readBigUInt64LE(pos);
    // Require both the user's overall slippage floor and the stable leg's
    // observed 10bps guard (integer price, one atom of rounding).
    const paid = BigInt(buy ? t.amountRaw : cashLeg);
    const got = BigInt(buy ? cashLeg : out);
    if (
      price === 0n ||
      (price + 1n) * paid < got * 999000n ||
      price * paid > got * 1000000n
    )
      return false;
    pos += 8;
    if (!take("06")) return false;
  }
  if (!take("2d")) return false; // IncludeAccount: Lander
  const stable = () =>
    take("1f020000000a011304") && legAmount(buy) && take("01");
  if (bridged && buy && !stable()) return false;
  if (!take("39") || pos + 4 > b.length) return false;
  const count = b.readUInt32LE(pos);
  pos += 4;
  if (count < 1 || count > 2) return false;
  // Each candidate is (kind, flags). The two-pool prediction route has
  // seven + six accounts, unlike Janus' eight per pool and optional group.
  const grouped = count === 1 && b[pos + 1] === 1;
  const paired = count === 2 && b[pos] === 0;
  if (paired) {
    if (!take("00000200")) return false;
  } else {
    for (let i = 0; i < count; i++)
      if (!take(grouped ? "0101" : "0100")) return false;
  }
  const flags = (buy ? 0xa0 : 0) | (t.outcome === "YES" ? 0x40 : 0) | 0x11;
  if (!legAmount(!bridged || !buy) || b[pos++] !== flags || pos + 4 > b.length)
    return false;
  const platformFeeScale = b.readUInt16LE(pos);
  const dflowFeeScale = b.readUInt16LE(pos + 2);
  if (platformFeeScale !== 0 || dflowFeeScale !== (grouped || paired ? 50 : 10))
    return false;
  pos += 4;
  if (bridged && !buy && !stable()) return false;
  if (pos + 12 !== b.length) return false;
  const quoted = b.readBigUInt64LE(pos);
  if (
    quoted !== BigInt(out) ||
    b.readUInt16LE(pos + 8) !== t.slippageBps ||
    b.readUInt16LE(pos + 10) !== 0 ||
    quoted - (quoted * BigInt(t.slippageBps)) / 10000n !== BigInt(min)
  )
    return false;
  const account = (i: number, expected: string) =>
    key(i) === expected && ix.keys[i]?.isWritable;
  const matches = (offset: number, values: (string | PublicKey)[]) =>
    values.every((v, i) => key(offset + i) === v.toString());
  const world = bridged && buy ? 36 : 12;
  const poolAccounts = paired ? 13 : 8 * count + (grouped ? 1 : 0);
  const worldEnd = 24 + poolAccounts;
  const stableIndex = buy ? 12 : worldEnd;
  if (ix.keys.length !== worldEnd + (bridged ? 24 : 0)) return false;
  if (
    !matches(0, [
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
      SystemProgram.programId,
      t.wallet,
      eventAuthority,
      router,
      router,
      SYSVAR_INSTRUCTIONS_PUBKEY,
      TOKEN_2022_PROGRAM_ID,
      bridged && buy ? router : t.inputMint,
      bridged && !buy ? router : t.outputMint,
      lander,
    ]) ||
    !ix.keys[3]?.isSigner ||
    !ix.keys[11]?.isSigner
  )
    return false;
  const yes = t.outcome === "YES";
  const peer = PublicKey.findProgramAddressSync(
    [
      Buffer.from(yes ? "no_mint" : "yes_mint"),
      new PublicKey(t.marketLedger).toBuffer(),
    ],
    program,
  )[0];
  if (
    key(world) !== t.wallet ||
    !account(world + 1, ata(buy ? CASH : token)) ||
    !account(world + 2, ata(buy ? token : CASH)) ||
    !matches(world + 3, [
      t.marketLedger,
      yes ? token : peer,
      yes ? peer : token,
      CASH,
    ]) ||
    !matches(world + 8, [program, router]) ||
    key(world + 11) !== router
  )
    return false;
  for (let i = 0; !paired && i < count; i++) {
    const j = world + 12 + i * 8;
    if (key(j) !== janus) return false;
    const pool = ix.keys[j + 1]?.pubkey;
    if (!pool) return false;
    if (pool.toBase58() === t.wallet || ix.keys[j + 1]?.isSigner) return false;
    for (const [idx, mint] of [
      yes ? token : peer,
      yes ? peer : token,
      CASH,
    ].entries()) {
      const vault = getAssociatedTokenAddressSync(
        new PublicKey(mint),
        pool,
        true,
        TOKEN_2022_PROGRAM_ID,
      );
      if (!account(j + 4 + idx, vault.toBase58())) return false;
    }
  }
  if (bridged) {
    const k = stableIndex;
    if (
      key(k) !== t.wallet ||
      !account(k + 1, ata(buy ? USDC : CASH)) ||
      !account(k + 2, ata(buy ? CASH : USDC)) ||
      !matches(k + 3, [
        buy ? USDC : CASH,
        buy ? CASH : USDC,
        SYSVAR_INSTRUCTIONS_PUBKEY,
        manifest,
      ]) ||
      !matches(k + 10, [CASH, USDC]) ||
      !matches(k + 14, [
        whirlpool,
        "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
      ])
    )
      return false;
  }
  if (paired)
    return verifyPairedPools(
      ix.keys.slice(world, world + 12 + poolAccounts),
      readAccount,
    );
  if (grouped) {
    const vault = ix.keys[world + 7]?.pubkey;
    return (
      !!vault &&
      matchesMarketGroup(ix, world + 20, t.marketLedger, vault, readAccount)
    );
  }
  return true;
}
