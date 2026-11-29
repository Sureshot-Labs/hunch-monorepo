import { Interface, isAddress, ZeroAddress } from "ethers";
import { stableWalletOpaqueId } from "../../account-value/canonical.js";
import { resolveLimitlessPositionContract } from "../../services/limitless-protocol-config.js";
import type { NormalizedAction } from "../domain/types.js";
import type { FundingPreparationRun } from "../persistence/funding-preparation-run-repository.js";

const approval = new Interface([
  "function setApprovalForAll(address operator,bool approved)",
]);

/** This is a new, user-confirmed permission, not a verdict about the original
 * dispatch. Repeating this exact true-setting action cannot transfer shares. */
export function replaceableLimitlessSellApproval(
  run: FundingPreparationRun,
  now = new Date(),
) {
  const journal = run.request.executionJournal;
  if (
    run.request.purpose !== "sell" ||
    !/^limitless:\d+$/.test(run.request.marketContextId ?? "") ||
    !run.controllerWalletRef ||
    journal?.version !== 1 ||
    run.request.retiredForApprovalReplacement === true ||
    !["ambiguous", "submitted"].includes(run.status) ||
    run.resolvedAt ||
    run.expiresAt > now
  )
    return null;
  const pending = run.actions.filter((action) => action.state !== "succeeded");
  if (pending.length !== 1) return null;
  const [attempt] = pending;
  const grant = journal.admissions[attempt.actionId];
  const action = attempt.action;
  if (
    !["ambiguous", "submitted"].includes(attempt.state) ||
    !attempt.broadcastMayHaveOccurred ||
    attempt.transactionReference !== null ||
    grant?.delivery !== "embedded" ||
    !["started", "reported"].includes(grant.phase) ||
    !isAddress(grant.signer) ||
    action.kind !== "evm_transaction" ||
    action.networkId !== "evm:8453" ||
    (action.senderWalletId !== run.controllerWalletRef &&
      action.senderWalletId !==
        stableWalletOpaqueId({
          walletType: "ethereum",
          networkId: action.networkId,
          address: grant.signer,
        })) ||
    action.to.toLowerCase() !==
      resolveLimitlessPositionContract().toLowerCase() ||
    action.valueRaw !== "0"
  )
    return null;
  try {
    const [operator, approved] = approval.decodeFunctionData(
      "setApprovalForAll",
      action.data,
    );
    if (
      !isAddress(operator) ||
      operator === ZeroAddress ||
      approved !== true ||
      approval
        .encodeFunctionData("setApprovalForAll", [operator, true])
        .toLowerCase() !== action.data.toLowerCase()
    )
      return null;
    return action;
  } catch {
    return null;
  }
}

/** The fresh server plan must still require the exact contract, operator,
 * wallet and calldata. Never substitute a different or additional action. */
export function sameLimitlessSellApproval(
  original: NonNullable<ReturnType<typeof replaceableLimitlessSellApproval>>,
  planned: NormalizedAction,
): boolean {
  return (
    planned.kind === "evm_transaction" &&
    planned.networkId === original.networkId &&
    planned.senderWalletId === original.senderWalletId &&
    planned.to.toLowerCase() === original.to.toLowerCase() &&
    planned.data.toLowerCase() === original.data.toLowerCase() &&
    planned.valueRaw === original.valueRaw
  );
}
