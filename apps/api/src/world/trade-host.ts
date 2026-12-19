import { worldAccess } from "./access.js";
import { tradeAccounts, checkTokenChanges } from "./trade-simulation.js";
import type { Pool } from "@hunch/infra";
import {
  getAssociatedTokenAddressSync,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import { z } from "zod";
import { simulateSolanaPayer } from "../services/solana-rpc.js";
import { ensure, positive } from "./trade-contract.js";
import { worldRuntime } from "./trade-runtime.js";
import type { SigningPolicy } from "./trade-signing.js";
import type { Scope } from "./trade-store.js";

import { verifyWorldSwap } from "./trade-swap.js";

const settings = z.strictObject({
  lander: z.literal("LanderCPY8SMqLtqft8QHJSWe1efUTo8BSsqyGM6jXA"),
  maxLamports: positive,
  router: z.literal("dflow-v4"),
});
export function pinnedWorldPolicy(config: unknown): SigningPolicy {
  const pins = settings.parse(config);
  return {
    lander: pins.lander,
    verifyRoute: async ({
      instructions,
      terms,
      minOut,
      quotedOut,
      cashLeg,
      readAccount,
    }) => {
      const wallet = new PublicKey(terms.wallet);
      const accounts = (mint: string) =>
        [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].map((p) =>
          getAssociatedTokenAddressSync(
            new PublicKey(mint),
            wallet,
            false,
            p,
          ).toBase58(),
        );
      const dst = accounts(terms.outputMint);
      let routed = false;
      let units: bigint | undefined, price: bigint | undefined;
      for (const ix of instructions) {
        const key = (i: number) => ix.keys[i]?.pubkey.toBase58() ?? "";
        if (routed) return false;
        if (ix.programId.equals(ComputeBudgetProgram.programId)) {
          if (
            ix.keys.length ||
            !(
              (ix.data[0] === 2 && ix.data.length === 5) ||
              (ix.data[0] === 3 && ix.data.length === 9)
            )
          )
            return false;
          if (ix.data[0] === 2) {
            if (units !== undefined) return false;
            units = BigInt(ix.data.readUInt32LE(1));
            if (units === 0n || units > 1400000n) return false;
          } else {
            if (price !== undefined) return false;
            price = ix.data.readBigUInt64LE(1);
          }
          continue;
        }
        if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)) {
          if (
            routed ||
            ix.keys.length !== 6 ||
            ix.data.length !== 1 ||
            ix.data[0] !== 1 ||
            key(0) !== terms.wallet ||
            key(2) !== terms.wallet ||
            key(3) !== terms.outputMint ||
            !dst.includes(key(1)) ||
            key(4) !== SystemProgram.programId.toBase58() ||
            ![TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].some(
              (p) => p.toBase58() === key(5),
            )
          )
            return false;
          continue;
        }
        if (
          !(await verifyWorldSwap(
            ix,
            terms,
            pins.lander,
            quotedOut,
            minOut,
            cashLeg,
            readAccount,
          ))
        )
          return false;
        routed = true;
      }
      const priority =
        ((units ?? 1400000n) * (price ?? 0n) + 999999n) / 1000000n;
      return routed && priority <= BigInt(pins.maxLamports);
    },
  };
}

export async function assertWorldOwner(pool: Pool, s: Scope) {
  const owner = await pool.query(
    `select 1 from user_wallets linked join users principal on principal.id=linked.user_id
 where linked.user_id=$1 and linked.wallet_type='solana' and linked.wallet_address=$2 and linked.is_verified and principal.is_active limit 1`,
    [s.userId, s.wallet],
  );
  ensure(owner.rows.length === 1, "not_allowed");
}

export function configuredWorld(input: {
  pool: Pool;
  rpcUrls: string[];
  apiKey: string;
  timeoutMs: number;
  pins?: string;
}) {
  if (!input.apiKey.trim() || !input.rpcUrls.length || !input.pins)
    return undefined;
  let pins: z.infer<typeof settings>;
  try {
    pins = settings.parse(JSON.parse(input.pins));
  } catch {
    return undefined;
  }
  const rpc = { rpcUrls: input.rpcUrls, timeoutMs: input.timeoutMs };
  return worldRuntime({
    ...input,
    policy: pinnedWorldPolicy(pins),
    admit: async (scope, action) => {
      await assertWorldOwner(input.pool, scope);
      const access = await worldAccess(input.pool, scope.userId, true);
      ensure(
        action === "BUY" ? access.worldBuyEnabled : access.worldAccountEnabled,
        "not_allowed",
      );
      if (action === "RECOVERY" || action === "BUY") return;
      const { venueLifecycleAllows, lifecycleCapabilityForTradingAction } =
        await import("../services/venue-lifecycle.js");
      ensure(
        await venueLifecycleAllows(
          input.pool,
          "world",
          action === "ACCOUNT"
            ? "accountRead"
            : action === "SETTLE"
              ? "reconciliation"
              : lifecycleCapabilityForTradingAction(action),
        ),
        "not_allowed",
      );
    },
    budget: async (
      _s,
      terms,
      transaction,
      min,
      minContextSlot,
      walletAtaCreations,
    ) => {
      const estimate = await simulateSolanaPayer({
        ...rpc,
        addresses: tradeAccounts(terms).addresses,
        minContextSlot,
        walletAtaCreations,
        transaction,
      });
      ensure(estimate !== "simulation_not_ready", "simulation_not_ready");
      ensure(estimate !== "insufficient_gas", "insufficient_gas");
      ensure(
        estimate !== null && estimate.cost <= BigInt(pins.maxLamports),
        "simulation_failed",
      );
      const spendableRaw = checkTokenChanges(
        terms,
        min,
        estimate.pre,
        estimate.post,
      );
      // Core caps this by the live mint holding, then the atomic claim deducts
      // World attempts and shared balance reservations under the source lock.
      return {
        spendableRaw,
        availableLamports: estimate.before,
        requiredLamports: estimate.cost,
      };
    },
  });
}
