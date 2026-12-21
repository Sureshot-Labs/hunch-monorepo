import { PublicKey, type AccountMeta } from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import { program, type AccountReader } from "./trade-signing.js";

// DFlow v4 prediction candidates (0,0) + (2,0), in that order. The
// fixed World prefix (including ledger, both derived mints and CASH)
// has already been checked by verifyWorldSwap.
const prediction = "2DNbzPochEcyCcWMbL4d9S3u9QqQEj5bbe6cSZFvKsbh";
const tri = "Tri3NG4HkZ6DddYPKoX2ehgkqFtDuej9Aspw5BmvSo4";

export async function verifyPairedPools(
  keys: AccountMeta[],
  read?: AccountReader,
) {
  if (!read || keys.length !== 25) return false;
  const key = (i: number) => keys[i]?.pubkey ?? PublicKey.default;
  const ledger = key(3),
    yes = key(4),
    no = key(5),
    cash = key(6);
  const pool = key(13),
    treasury = key(17),
    authority = key(24);
  if (key(12).toBase58() !== prediction || key(19).toBase58() !== tri)
    return false;
  if (new Set(keys.map((k) => k.pubkey.toBase58())).size !== keys.length - 1)
    return false; // only the two router slots repeat
  for (const i of [3, 4, 5, 7, 10]) {
    const meta = keys[i];
    if (!meta?.isWritable || meta.isSigner) return false;
  }
  for (let i = 12; i < keys.length; i++) {
    const meta = keys[i];
    if (!meta || meta.isSigner || meta.isWritable !== (i !== 12 && i !== 19))
      return false;
  }
  const vault = (index: number, mint: PublicKey, owner: PublicKey) =>
    key(index).equals(
      getAssociatedTokenAddressSync(mint, owner, true, TOKEN_2022_PROGRAM_ID),
    );
  if (
    !vault(14, yes, pool) ||
    !vault(15, no, pool) ||
    !vault(16, cash, pool) ||
    !vault(18, cash, treasury) ||
    !vault(21, cash, authority) ||
    !vault(22, yes, authority) ||
    !vault(23, no, authority)
  )
    return false;

  // Verify ownership and stored links, not just plausible ATA addresses.
  const [market, first, reserve, second, fee] = await Promise.all(
    [3, 13, 17, 20, 10].map((i) => read(key(i).toBase58())),
  );
  const field = (data: Buffer, offset: number, value: PublicKey) =>
    data.subarray(offset, offset + 32).equals(value.toBuffer());
  if (
    !market ||
    market.owner !== program.toBase58() ||
    !field(market.data, 136, key(7))
  )
    return false;
  // PREDMKT: treasury, market, mints, then the three pool vaults.
  if (
    !first ||
    first.owner !== prediction ||
    first.data.length !== 2048 ||
    !first.data.subarray(0, 8).equals(Buffer.from("PREDMKT\0")) ||
    ![treasury, ledger, yes, no, key(14), key(15), key(16)].every(
      (address, index) => field(first.data, 16 + 32 * index, address),
    )
  )
    return false;
  if (
    !reserve ||
    reserve.owner !== prediction ||
    reserve.data.length !== 128 ||
    !reserve.data.subarray(0, 8).equals(Buffer.from("PREDTRS\0")) ||
    !field(reserve.data, 48, key(18))
  )
    return false;
  // Tri binds both outcome ATAs, which in turn bind the common authority.
  if (
    !second ||
    second.owner !== tri ||
    second.data.length !== 168 ||
    second.data[0] !== 1 ||
    !field(second.data, 40, ledger) ||
    !field(second.data, 72, key(22)) ||
    !field(second.data, 104, key(23))
  )
    return false;
  if (
    !fee ||
    fee.owner !== TOKEN_2022_PROGRAM_ID.toBase58() ||
    fee.data.length < 165 ||
    fee.data[108] !== 1 ||
    !field(fee.data, 0, cash)
  )
    return false;
  const feeOwner = new PublicKey(fee.data.subarray(32, 64));
  return !feeOwner.equals(key(0)) && vault(10, cash, feeOwner);
}
