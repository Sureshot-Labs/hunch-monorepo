import { PublicKey, type AccountInfo } from "@solana/web3.js";
import {
  AccountState,
  ExtensionType as E,
  getExtensionTypes,
  getTransferHook,
  getDefaultAccountState,
  unpackMint,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  getAccountLen,
} from "@solana/spl-token";
import { CASH } from "../../world/cash.js";
import { SOLANA_USDC } from "./rehearsal.js";

const mint = new PublicKey(CASH);
const vault = new PublicKey("7uTT8Xi5RWXzy7h9XL244GRgEycDYDhLjr3ZyNdXi8pZ");
const supported = new Set([
  E.MintCloseAuthority,
  E.PermanentDelegate,
  E.DefaultAccountState,
  E.ConfidentialTransferMint,
  E.TransferHook,
  E.MetadataPointer,
  E.TokenMetadata,
]);
export function cashAccountSize(info: AccountInfo<Buffer> | null) {
  if (!info || info.executable) throw new Error("Missing CASH mint");
  const token = unpackMint(mint, info, TOKEN_2022_PROGRAM_ID);
  const extensions = getExtensionTypes(token.tlvData);
  if (
    !token.isInitialized ||
    token.decimals !== 6 ||
    extensions.some((e) => !supported.has(e)) ||
    (extensions.includes(E.TransferHook) &&
      !getTransferHook(token)?.programId.equals(PublicKey.default)) ||
    (extensions.includes(E.DefaultAccountState) &&
      getDefaultAccountState(token)?.state !== AccountState.Initialized)
  )
    throw new Error("Unsupported CASH transfer rules");
  return getAccountLen([
    E.ImmutableOwner,
    ...(extensions.includes(E.TransferHook) ? [E.TransferHookAccount] : []),
  ]);
}
export function matchesRelayDepository(
  keys: readonly string[],
  signer: string,
) {
  return (
    keys[0] === "Dodg2HifwU8rmaVVyMyUZDGTRbqAJTyVYxXPwcbNpBKc" &&
    keys[1] === signer &&
    keys[2] === signer &&
    keys[3] === vault.toBase58()
  );
}
export function matchesCashDeposit(keys: readonly string[], signer: string) {
  return matchesRelayDeposit(keys, signer, CASH);
}
export function matchesRelayDeposit(
  keys: readonly string[],
  signer: string,
  currency: typeof CASH | typeof SOLANA_USDC,
) {
  const depositMint = new PublicKey(currency);
  const program = currency === CASH ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const ata = (owner: PublicKey) =>
    getAssociatedTokenAddressSync(depositMint, owner, true, program).toBase58();
  return (
    keys.length === 10 &&
    matchesRelayDepository(keys, signer) &&
    keys[4] === currency &&
    keys[5] === ata(new PublicKey(signer)) &&
    keys[6] === ata(vault) &&
    keys[7] === program.toBase58() &&
    keys[8] === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" &&
    keys[9] === PublicKey.default.toBase58()
  );
}
