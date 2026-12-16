import { ensure, type Terms } from "./trade-contract.js";
export type WalletBudget = {
  // Wallet-specific and input-mint specific after non-World holds.
  spendableRaw: bigint;
  // All additional user SOL debits, including rent, approved tips and network fees.
  availableLamports: bigint;
  requiredLamports: bigint;
};
export function verifyBudget(t: Terms, b: WalletBudget) {
  ensure(b.spendableRaw >= BigInt(t.amountRaw), "insufficient_balance");
  ensure(
    b.requiredLamports >= 0n && b.availableLamports >= b.requiredLamports,
    "insufficient_gas",
  );
}
