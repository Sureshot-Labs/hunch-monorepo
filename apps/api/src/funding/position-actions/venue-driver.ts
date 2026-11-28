import type { Pool } from "@hunch/infra";
import type { PolymarketAssetContext } from "@hunch/shared";

import type { MarketByTokenRow } from "../../repos/unified-read.js";
import { fetchEmbeddedEthereumTransactionReceipt } from "../../services/embedded-ethereum.js";
import type { RedemptionPlan } from "../../services/redemption-plan.js";
import type {
  FundingReasonCode,
  JsonObject,
  PreparationExecutionMode,
} from "../domain/types.js";
import { sumErc20TransfersTo } from "../execution/evm-erc20-receipt.js";
import type { StoredPositionAction } from "./position-action-repository.js";
import {
  canonicalRedemptionPayout,
  positionActionSubmissionStartSeconds,
} from "./canonical-redemption-evidence.js";
import { polymarketV2RedemptionPayout } from "./polymarket-v2-redemption-evidence.js";

export type StoredPositionContext = Readonly<{
  id: string;
  sizeRaw: string;
  tokenId: string;
  venueId: string;
  walletAddress: string;
  positionContract?: string;
  assetContext?: PolymarketAssetContext | null;
}>;

export type RedemptionMarketContext = Readonly<{
  adapterAddress: string | null;
  conditionId: string | null;
  isNegRisk: boolean;
  marketClass: string;
  marketId: string;
  outcome: "NO" | "YES";
  row: MarketByTokenRow;
}>;

export type RedemptionExecutionProfile = Readonly<{
  topologySupported: boolean;
  unsupportedReason: FundingReasonCode;
  externalHandoff: Readonly<{
    handoffKind: string;
    payload: JsonObject;
  }> | null;
}>;

export type PositionActionReceiptObservation = Readonly<{
  succeeded: boolean;
  expectedPayoutRaw: string | null;
  actualPayoutRaw: string | null;
  evidence: JsonObject;
}>;

export interface PositionActionVenueDriver {
  readonly adapterId: string;
  readonly venueId: string;

  buildMarketContext(
    row: MarketByTokenRow,
    outcome: "NO" | "YES",
  ): RedemptionMarketContext;

  buildPlan(
    input: Readonly<{
      market: RedemptionMarketContext;
      position: StoredPositionContext;
    }>,
  ): Promise<RedemptionPlan>;

  inspectOperatorApproval(
    input: Readonly<{
      market: RedemptionMarketContext;
      ownerAddress: string;
      plan: RedemptionPlan;
      signerAddress: string;
      userId: string;
    }>,
  ): Promise<boolean | null>;

  resolveExecutionProfile(
    input: Readonly<{
      executionMode: PreparationExecutionMode;
      ownerAddress: string;
      topology: string;
    }>,
  ): RedemptionExecutionProfile;

  conditionalTokensAddress(): string;

  observeReceipt(
    input: Readonly<{
      ownerAddress: string;
      plan: RedemptionPlan;
      transactionHash: string;
      operation?: StoredPositionAction;
      submissionStartedAt?: Date;
      conditionalTokensAddress?: string;
    }>,
  ): Promise<PositionActionReceiptObservation | null>;

  resolveSubmissionTransactionHash?(
    submissionReference: string,
  ): Promise<string | null>;

  refreshPositions(
    input: Readonly<{
      db: Pool;
      userId: string;
      walletAddress: string;
      tokenId?: string;
      receiptBlock?: number;
    }>,
  ): Promise<void>;
}

export class PositionActionVenueRegistry {
  private readonly byVenueId: ReadonlyMap<string, PositionActionVenueDriver>;

  constructor(drivers: readonly PositionActionVenueDriver[]) {
    const byVenueId = new Map<string, PositionActionVenueDriver>();
    for (const driver of drivers) {
      const venueId = driver.venueId.trim();
      if (!/^[a-z0-9][a-z0-9:_-]{1,159}$/.test(venueId)) {
        throw new Error(`invalid position-action venue ID: ${driver.venueId}`);
      }
      if (byVenueId.has(venueId)) {
        throw new Error(`duplicate position-action venue driver: ${venueId}`);
      }
      byVenueId.set(venueId, driver);
    }
    this.byVenueId = byVenueId;
  }

  has(venueId: string): boolean {
    return this.byVenueId.has(venueId);
  }

  require(venueId: string): PositionActionVenueDriver {
    const driver = this.byVenueId.get(venueId);
    if (!driver) {
      throw new Error(`unsupported position-action venue: ${venueId}`);
    }
    return driver;
  }
}

function expectedPayout(plan: RedemptionPlan): bigint | null {
  const raw = plan.expectedPayoutRaw ?? plan.payoutAmountRaw ?? null;
  return raw && /^(0|[1-9][0-9]*)$/.test(raw) ? BigInt(raw) : null;
}

export function createEvmPositionActionReceiptObserver(
  chainId: number,
): PositionActionVenueDriver["observeReceipt"] {
  return async (input) => {
    const canonicalCtf =
      input.operation &&
      input.conditionalTokensAddress &&
      input.plan.targetAddress?.toLowerCase() ===
        input.conditionalTokensAddress.toLowerCase();
    const receipt = await fetchEmbeddedEthereumTransactionReceipt({
      chainId,
      txHash: input.transactionHash,
      requireFinalized: true,
      includeCanonicalUnfinalized: chainId === 8453 && Boolean(canonicalCtf),
    });
    if (!receipt) return null;
    const evidence: JsonObject = {
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      blockTimestamp: receipt.blockTimestamp?.toString() ?? null,
      finality: receipt.finalityPending ? "mined" : "finalized",
      chainId,
      transactionHash: receipt.transactionHash,
    };
    if (input.operation) {
      const started = positionActionSubmissionStartSeconds(
        input.operation,
        input.submissionStartedAt,
      );
      if (started == null || receipt.blockTimestamp == null) return null;
      // Chain timestamps have second precision. Do not impose an upper bound:
      // a valid transaction can be mined or reported long after the claim.
      if (receipt.blockTimestamp < started) {
        return {
          succeeded: false,
          expectedPayoutRaw: null,
          actualPayoutRaw: null,
          evidence: { ...evidence, receiptPrecedesClaim: true },
        };
      }
    }
    const expected = expectedPayout(input.plan);
    const payoutToken =
      typeof input.plan.payoutTokenAddress === "string"
        ? input.plan.payoutTokenAddress
        : null;
    let actual: bigint | null;
    if (input.plan.executionKind === "protocol_router") {
      actual = input.operation
        ? polymarketV2RedemptionPayout(input.operation, receipt)
        : null;
    } else if (
      input.operation &&
      input.conditionalTokensAddress &&
      input.plan.targetAddress?.toLowerCase() ===
        input.conditionalTokensAddress.toLowerCase()
    ) {
      actual = canonicalRedemptionPayout(
        input.operation,
        input.conditionalTokensAddress,
        receipt,
      );
    } else {
      actual =
        receipt.succeeded && expected != null && payoutToken
          ? sumErc20TransfersTo({
              logs: receipt.logs,
              recipient: input.ownerAddress,
              tokenAddress: payoutToken,
            })
          : null;
    }
    return {
      succeeded: receipt.succeeded,
      expectedPayoutRaw: expected?.toString() ?? null,
      actualPayoutRaw: actual?.toString() ?? null,
      evidence: {
        ...evidence,
        ...(input.plan.executionKind === "protocol_router"
          ? { positionConsumptionVerified: actual != null }
          : {}),
      },
    };
  };
}
