import { Interface, type JsonRpcProvider } from "ethers";
import {
  polymarketV2PositionIdentity,
  type PolymarketAssetContext,
} from "@hunch/shared";
import { POLYMARKET_V2_MODULE_ABI } from "./polymarket-v2-redemption-plan.js";

const payouts = new Interface([
  "function payoutDenominator(bytes32) view returns (uint256)",
  "function payoutNumerators(bytes32,uint256) view returns (uint256)",
]);

/** Null is unresolved, never a zero payout. Read all evidence at one finalized height. */
export async function finalizedHousePayout(
  asset: PolymarketAssetContext,
  rpc: Pick<JsonRpcProvider, "getBlock" | "call">,
): Promise<bigint | null> {
  const block = await rpc.getBlock("finalized");
  if (!block) throw new Error("finalized_block_unavailable");
  const read = async (
    to: string,
    iface: Interface,
    name: string,
    args: unknown[],
  ) =>
    iface.decodeFunctionResult(
      name,
      await rpc.call({
        to,
        blockTag: block.number,
        data: iface.encodeFunctionData(name, args),
      }),
    )[0];
  if (asset.protocolVersion === "v2") {
    const id = polymarketV2PositionIdentity(asset);
    const result = await read(
      id.moduleAddress,
      POLYMARKET_V2_MODULE_ABI,
      "getResult",
      [id.conditionId],
    );
    return result.length === 2 && result[0] + result[1] === 1_000_000n
      ? result[asset.outcomeIndex]
      : null;
  }
  const denominator = await read(
    asset.positionContract,
    payouts,
    "payoutDenominator",
    [asset.conditionId],
  );
  if (denominator === 0n) return null;
  const [yes, no] = await Promise.all(
    [0, 1].map((side) =>
      read(asset.positionContract, payouts, "payoutNumerators", [
        asset.conditionId,
        side,
      ]),
    ),
  );
  return yes + no === denominator
    ? asset.outcomeIndex === 0
      ? yes
      : no
    : null;
}

export function houseRedeemUnits(
  protocol: "v1" | "v2",
  observed: bigint,
  tracked: bigint,
) {
  return tracked > 0n &&
    (protocol === "v2" ? observed >= tracked : observed === tracked)
    ? tracked
    : null;
}

// Bound repeated RPCs while the catalog says closed but the oracle is pending.
// Only negative results are cached; errors may retry on the next position pass.
const nextProbe = new Map<string, number>();
export async function houseClosedResolution(
  key: string,
  now: number,
  read: () => Promise<bigint | null>,
) {
  for (const [k, due] of nextProbe) if (due <= now) nextProbe.delete(k);
  if (nextProbe.has(key)) return false;
  if ((await read()) !== null) return true;
  nextProbe.set(key, now + 300_000);
  return false;
}
