import { Interface, isAddress } from "ethers";
import { POLYGON_PUSD } from "../../funding-providers/relay/rehearsal.js";
import type { AssetRef, VenueAccountBinding } from "../domain/types.js";
import { sameAccountAddress } from "../domain/asset-identity.js";
import { sameAsset } from "../planner/money.js";
import { isRawAmount } from "../domain/raw-amount.js";

export const POLYMARKET_DIRECT_PUSD = "polymarket_direct_pusd_v1";
export const POLYMARKET_DIRECT_PUSD_RECOVERY_MS = 30 * 60_000;
export const POLYMARKET_PUSD_ASSET = {
  networkId: "evm:137",
  assetId: POLYGON_PUSD,
  decimals: 6,
} satisfies AssetRef;

const transfer = new Interface([
  "function transfer(address recipient,uint256 amount)",
]);

export function polymarketDirectPusdCalldata(
  recipient: string,
  raw: string,
  transferTag?: string,
): string {
  // Solidity decodes the two standard ERC-20 arguments. The trailing tag
  // makes this exact request distinguishable from another identical send,
  // including when the wallet response with the transaction hash is lost.
  return (
    transfer.encodeFunctionData("transfer", [recipient, raw]) +
    (transferTag ?? "")
  );
}

export function isPositiveUint256(value: unknown): value is string {
  return (
    isRawAmount(value) &&
    value.length <= 78 &&
    BigInt(value) > 0n &&
    BigInt(value) < 1n << 256n
  );
}

export function isPolymarketPusdBinding(binding: VenueAccountBinding): boolean {
  const location = binding.settlementLocation;
  return (
    binding.venueId === "polymarket" &&
    location.kind === "venue_account" &&
    sameAsset(location.asset, POLYMARKET_PUSD_ASSET) &&
    isAddress(binding.accountRef) &&
    typeof location.details.address === "string" &&
    sameAccountAddress("evm:137", location.details.address, binding.accountRef)
  );
}
