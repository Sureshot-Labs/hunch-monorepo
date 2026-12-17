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
    store: tradeStore(input.pool),
    admit: input.admit,
    budget: input.budget,
    policy: input.policy,
    chain: {
      account: (address) => fetchSolanaRawAccountInfo({ ...rpc, address }),
      holdings: async (owner) =>
        (
          await fetchSolanaTokenBalancesByOwner({
            ...rpc,
            owner,
            includeToken2022: true,
            spendableCashOnly: true,
          })
        ).map((row) => ({ ...row, amount: BigInt(row.amount) })),
      height: async () => Number(await fetchSolanaFinalizedBlockHeight(rpc)),
      settlementReceipt: (signature) =>
        fetchSolanaParsedTransaction({
          ...rpc,
          signature,
          maxSupportedTransactionVersion: 1,
        }),
      receipt: (signature) =>
        fetchSolanaExecutionReceipt({ ...rpc, signature }),
    },
  });
}
