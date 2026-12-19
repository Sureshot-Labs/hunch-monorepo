import { VersionedTransaction } from "@solana/web3.js";
import { cashSwapQuote } from "./cash-swap.js";
import { ensure, USDC } from "./trade-contract.js";
import {
  fetchSolanaLatestBlockhash,
  fetchSolanaPayerRent,
  solanaMessageFee,
  sendSolanaRawTransaction,
} from "../services/solana-rpc.js";
import type { Pool } from "@hunch/infra";
import {
  fetchSolanaExecutionReceipt,
  fetchSolanaParsedTransaction,
  fetchSolanaFinalizedBlockHeight,
  fetchSolanaRawAccountInfo,
  fetchSolanaTokenBalancesByOwner,
} from "../services/solana-rpc.js";
import { worldCore, type CoreOptions } from "./trade-core.js";
import { worldProvider } from "./trade-provider.js";
import { tradeStore } from "./trade-store.js";

// Not activated by catalog visibility or by the presence of WORLD_API_KEY.
// Admission, funding reservations and audited router policy are host-owned.
export function worldRuntime(
  input: Pick<CoreOptions, "policy" | "admit" | "budget"> & {
    pool: Pool;
    apiKey: string;
    rpcUrls: string[];
    timeoutMs: number;
  },
) {
  const rpc = { rpcUrls: input.rpcUrls, timeoutMs: input.timeoutMs };
  return worldCore({
    provider: worldProvider(input.apiKey),
    sources: async (s, connected, missing, maximum) => {
      const { planWorldSources } =
        await import("../funding/planner/world-buy.js");
      return planWorldSources(input.pool, s, connected, missing, maximum);
    },
    conversion: {
      quote: async (t, build) => {
        if (!build) return cashSwapQuote(t);
        const block = await fetchSolanaLatestBlockhash(rpc);
        ensure(block, "world_unavailable");
        return cashSwapQuote(t, block);
      },
      dispatch: async (signedTransaction, expected) => {
        const id = await sendSolanaRawTransaction({
          ...rpc,
          rpcUrls: rpc.rpcUrls.slice(0, 1),
          signedTransaction,
          maxRetries: 0,
          skipPreflight: false,
        });
        ensure(id === expected, "signature_mismatch");
      },
    },
    store: tradeStore(input.pool),
    admit: input.admit,
    budget: input.budget,
    policy: input.policy,
    chain: {
      async existingAccountCost(transaction) {
        const tx = VersionedTransaction.deserialize(
          Buffer.from(transaction, "base64"),
        );
        const message = Buffer.from(tx.message.serialize()).toString("base64");
        const [fee, rent] = await Promise.all([
          solanaMessageFee({ ...rpc, message }),
          fetchSolanaPayerRent(rpc),
        ]);
        return fee === null ? null : fee + rent;
      },
      account: (address) => fetchSolanaRawAccountInfo({ ...rpc, address }),
      holdings: async (owner) =>
        (
          await fetchSolanaTokenBalancesByOwner({
            ...rpc,
            owner,
            includeToken2022: true,
            spendableCashOnly: true,
            worldSettlementUsdc: USDC,
          })
        ).map((row) => ({ ...row, amount: BigInt(row.amount) })),
      height: async () => Number(await fetchSolanaFinalizedBlockHeight(rpc)),
      settlementReceipt: (signature) =>
        fetchSolanaParsedTransaction({
          ...rpc,
          signature,
          totalTimeoutMs: 2000,
          maxSupportedTransactionVersion: 1,
        }),
      receipt: (signature) =>
        fetchSolanaExecutionReceipt({ ...rpc, signature }),
    },
  });
}
