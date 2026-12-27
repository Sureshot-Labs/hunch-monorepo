import { rejectDisabledRelayCapabilities } from "../funding-providers/relay/schemas.js";
import { solanaSolverDeadline } from "../funding-providers/relay/world-quote-v3.js";
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { validSignature } from "./trade-signing.js";
import { z } from "zod";
import type { SvmTransactionAction } from "../funding/domain/types.js";
import {
  RelayClient,
  RelayClientError,
  isRelayQuoteRejectedError,
} from "../funding-providers/relay/client.js";
import {
  RELAY_SOLANA_CHAIN_ID,
  SOLANA_USDC,
  SOLANA_NATIVE,
} from "../funding-providers/relay/rehearsal.js";
import { validateRelaySolanaDirectQuote } from "../funding-providers/relay/solana-rehearsal.js";
import {
  relaySolanaActionMessage,
  checkRelaySolanaFeeOnly,
  isRelaySolanaSponsorAction,
} from "../funding-providers/relay/solana-sponsorship.js";
import { fetchSolanaLatestBlockhash } from "../services/solana-rpc.js";
import { CASH } from "./cash.js";
import { ensure } from "./trade-contract.js";

export type GasInput = "USDC" | "CASH";

// Accept only a detached signature. Both the exact Relay instruction and
// the recent blockhash come from the server's previously validated message.
export function signExternalNetworkPayment(
  unsigned: string,
  signer: string,
  signature: string,
) {
  const tx = VersionedTransaction.deserialize(Buffer.from(unsigned, "base64"));
  const key = new PublicKey(signer);
  const bytes = bs58.decode(signature);
  ensure(
    tx.version === 0 &&
      tx.signatures.length === 1 &&
      tx.signatures[0].every((b) => b === 0) &&
      tx.message.staticAccountKeys[0].equals(key) &&
      validSignature(key, tx.message.serialize(), bytes),
    "invalid_signature",
  );
  tx.addSignature(key, bytes);
  return Buffer.from(tx.serialize()).toString("base64");
}
type GasRequest = {
  wallet: string;
  currency: GasInput;
  spendCap: bigint;
  target: bigint;
  floor: bigint;
  maxOutput: bigint;
};
const nativeDestination = {
  destinationChain: "solana",
  destinationChainId: RELAY_SOLANA_CHAIN_ID,
  destinationCurrency: SOLANA_NATIVE,
  destinationRefundCurrency: SOLANA_NATIVE,
  destinationDecimals: 9,
} as const;

// Solana -> Solana must be a solver deposit. In particular a Jupiter route
// that creates and closes a WSOL account must never reach this signer.
export function readNetworkPayment(request: GasRequest, raw: unknown) {
  rejectDisabledRelayCapabilities(raw);
  const { wallet, currency, spendCap, target, floor, maxOutput } = request;
  const quote = validateRelaySolanaDirectQuote({
    user: wallet,
    recipient: wallet,
    amountMode: "expected_output",
    authorizedSourceAmountRaw: spendCap,
    expectedOutputTargetRaw: target,
    minimumOutputFloorRaw: floor,
    destination: nativeDestination,
    sourceCurrency: currency === "CASH" ? CASH : SOLANA_USDC,
    quote: raw,
  });
  ensure(
    quote.expectedOutputRaw <= maxOutput &&
      quote.minimumOutputRaw >= (target * 99n) / 100n,
    "network_quote_changed",
  );
  const ix = quote.instruction;
  const action: SvmTransactionAction = {
    actionId: "world-network",
    kind: "svm_transaction",
    networkId: "solana:mainnet",
    signerWalletId: wallet,
    instructions: [
      {
        programId: ix.programId,
        data: Buffer.from(ix.data).toString("hex"),
        dataEncoding: "hex",
        accounts: ix.keys.map((k) => ({
          address: k.pubkey,
          signer: k.isSigner,
          writable: k.isWritable,
        })),
      },
    ],
    addressLookupTables: ix.addressLookupTableAddresses,
  };
  return { quote, action };
}

export const networkReview = z.strictObject({
  provider: z.literal("relay-v3"),
  currency: z.enum(["CASH", "USDC"]),
  minimum: z.string().regex(/^[1-9]\d*$/),
  sponsored: z.boolean(),
  userFeeLamports: z
    .string()
    .regex(/^\d{1,20}$/)
    .optional(),
  deadline: z.number().int().positive(),
  lastValidBlockHeight: z.number().int().positive(),
});
export class NetworkRouteUnavailable extends Error {}

export function unavailableNetworkRoute(error: unknown) {
  return (
    error instanceof NetworkRouteUnavailable ||
    (error instanceof RelayClientError && isRelayQuoteRejectedError(error))
  );
}

async function quoteNetworkPayment(request: GasRequest) {
  const client = new RelayClient({ apiKey: process.env.RELAY_API_KEY ?? "" });
  const raw = await client.solanaConversion({
    user: request.wallet,
    recipient: request.wallet,
    originChainId: RELAY_SOLANA_CHAIN_ID,
    destinationChainId: RELAY_SOLANA_CHAIN_ID,
    originCurrency: request.currency === "CASH" ? CASH : SOLANA_USDC,
    destinationCurrency: SOLANA_NATIVE,
    amount: request.target.toString(),
    tradeType: "EXPECTED_OUTPUT",
    slippageTolerance: "100",
    forceSolverExecution: true,
    explicitDeposit: true,
    useDepositAddress: false,
  });
  let route: ReturnType<typeof readNetworkPayment>;
  try {
    route = readNetworkPayment(request, raw);
  } catch (error) {
    // A provider reply exists but isn't executable under this wallet's
    // debit cap and instruction policy. Transport errors are not shortfalls.
    throw new NetworkRouteUnavailable("Network route unavailable.", {
      cause: error,
    });
  }
  const deadline = solanaSolverDeadline(raw);
  ensure(deadline * 1000 > Date.now(), "network_quote_changed");
  return { ...route, deadline };
}

// An indicative cost only. With no USDC yet we cannot simulate the debit.
// Never cache a prepared request or enable dispatch based on this quote.
export async function estimateNetworkPaymentAfterFunding(request: GasRequest) {
  const { quote, action } = await quoteNetworkPayment(request);
  ensure(
    isRelaySolanaSponsorAction(action, request.wallet),
    "unapproved_route",
  );
  ensure(quote.sourceAmountRaw < request.spendCap, "insufficient_balance");
  return quote.sourceAmountRaw.toString();
}

export async function prepareNetworkPayment(
  request: GasRequest,
  rpc: { rpcUrls: string[]; timeoutMs: number },
  sponsored: boolean,
) {
  const { quote, action, deadline } = await quoteNetworkPayment(request);
  const block = await fetchSolanaLatestBlockhash(rpc);
  ensure(block, "network_unavailable");
  // A single short instruction fits inline. Do not trust a provider ALT.
  const tx = new VersionedTransaction(
    relaySolanaActionMessage(
      action,
      request.wallet,
      block.blockhash,
    ).compileToV0Message(),
  );
  const transaction = Buffer.from(tx.serialize()).toString("base64");
  if (sponsored)
    ensure(
      await checkRelaySolanaFeeOnly({ action, signer: request.wallet }),
      "sponsorship_unavailable",
    );
  return {
    transaction,
    action,
    quote,
    review: networkReview.parse({
      provider: "relay-v3",
      lastValidBlockHeight: block.lastValidBlockHeight,
      deadline,
      currency: request.currency,
      minimum: quote.minimumOutputRaw.toString(),
      sponsored,
    }),
  };
}
