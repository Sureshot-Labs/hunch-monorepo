import { Interface, isAddress, ZeroAddress } from "ethers";
import { stableWalletOpaqueId } from "../../account-value/canonical.js";
import { resolveLimitlessPositionContract } from "../../services/limitless-protocol-config.js";
import type { PreparationResult } from "../domain/contracts.js";
import type { NormalizedAction } from "../domain/types.js";
import type {
  FundingPreparationActionAttempt,
  FundingPreparationRun,
} from "../persistence/funding-preparation-run-repository.js";

const approval = new Interface([
  "function setApprovalForAll(address operator,bool approved)",
]);

/** Identify the exact previously admitted permission, not a new action. */
export function unresolvedLimitlessSellApproval(
  run: FundingPreparationRun,
  attempt: FundingPreparationActionAttempt,
) {
  const journal = run.request.executionJournal;
  if (
    run.request.purpose !== "sell" ||
    !/^limitless:\d+$/.test(run.request.marketContextId ?? "") ||
    !run.controllerWalletRef ||
    journal?.version !== 1 ||
    !["ambiguous", "submitted"].includes(run.status) ||
    run.resolvedAt
  )
    return null;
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
    return { action, operator: operator as string, signer: grant.signer };
  } catch {
    return null;
  }
}

/** This is a new, user-confirmed permission, not a verdict about the original
 * dispatch. Repeating this exact true-setting action cannot transfer shares. */
export function replaceableLimitlessSellApproval(
  run: FundingPreparationRun,
  now = new Date(),
) {
  if (run.expiresAt > now || run.request.retiredForApprovalReplacement)
    return null;
  const pending = run.actions.filter((action) => action.state !== "succeeded");
  if (pending.length !== 1) return null;
  return unresolvedLimitlessSellApproval(run, pending[0])?.action ?? null;
}

export function pendingLimitlessSellApprovalTargets(
  run: FundingPreparationRun,
) {
  const pending = run.actions.filter((attempt) => {
    if (attempt.state === "succeeded") return false;
    const grant = run.request.executionJournal?.admissions[attempt.actionId];
    if (attempt.broadcastMayHaveOccurred || attempt.transactionReference)
      return true;
    if (attempt.state === "action_required" && !grant) return false;
    return !(attempt.state === "cancelled" && grant?.phase === "not_started");
  });
  const targets = pending.map((attempt) =>
    unresolvedLimitlessSellApproval(run, attempt),
  );
  return targets.length > 0 && targets.every((target) => target !== null)
    ? targets
    : null;
}

/** The current permission can satisfy setup without proving which transaction
 * granted it. The original journal stays available for late receipts. */
export function matchesCurrentLimitlessSellApproval(
  targets: NonNullable<ReturnType<typeof pendingLimitlessSellApprovalTargets>>,
  preparation: PreparationResult,
) {
  if (
    preparation.status !== "ready" ||
    preparation.purpose !== "sell" ||
    preparation.binding?.venueId !== "limitless" ||
    preparation.executionMode !== "privy_authorization"
  )
    return false;
  const facts = preparation.evidence.facts;
  const { operatorApprovalContract, approvedOperators } = facts;
  if (
    typeof operatorApprovalContract !== "string" ||
    !Array.isArray(approvedOperators)
  )
    return false;
  return targets.every(
    (target) =>
      target.signer.toLowerCase() ===
        preparation.binding.accountRef.toLowerCase() &&
      preparation.binding.controllerWalletId ===
        stableWalletOpaqueId({
          walletType: "ethereum",
          networkId: target.action.networkId,
          address: target.signer,
        }) &&
      target.action.to.toLowerCase() === operatorApprovalContract &&
      approvedOperators.includes(target.operator.toLowerCase()),
  );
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
