import { stableWalletOpaqueId } from "../../account-value/canonical.js";
import { isRecord } from "../../lib/type-guards.js";
import { isEvmAddress } from "../domain/asset-identity.js";
import type { NormalizedAction } from "../domain/types.js";
import type { FundingPreparationRun } from "../persistence/funding-preparation-run-repository.js";

/** Match only the embedded Base personal_sign challenge, never an order,
 * external wallet signature, allowance, or a request for another signer. */
export function isLimitlessConnectChallenge(
  action: NormalizedAction,
  signer: string,
) {
  if (
    action.kind !== "signature" ||
    action.networkId !== "evm:8453" ||
    action.payloadKind !== "personal_message" ||
    !isEvmAddress(signer)
  )
    return false;
  const auth = action.payload.authorizationRequest;
  if (
    !isRecord(auth) ||
    auth.id !== "limitless-connect" ||
    !isRecord(auth.input)
  )
    return false;
  const body = auth.input.body;
  return (
    isRecord(body) &&
    body.method === "personal_sign" &&
    typeof body.address === "string" &&
    body.address.toLowerCase() === signer.toLowerCase() &&
    action.signerWalletId ===
      stableWalletOpaqueId({
        walletType: "ethereum",
        networkId: action.networkId,
        address: signer,
      })
  );
}

/** A new explicit review can request a new challenge. This says nothing
 * about dispatch of the original signature; its journal must be retained. */
export function expiredLimitlessBuyConnectSigner(run: FundingPreparationRun) {
  const journal = run.request.executionJournal;
  if (
    run.status !== "ambiguous" ||
    run.resolvedAt ||
    run.expiresAt.getTime() > Date.now() ||
    run.request.purpose !== "buy" ||
    !run.request.limitlessMarketBuyRaw ||
    !/^limitless:\d+$/.test(run.request.marketContextId ?? "") ||
    !run.controllerWalletRef ||
    run.controllerWalletRef !== run.request.controllerWalletRef ||
    journal?.version !== 1 ||
    Object.keys(journal.admissions).length !== 1
  )
    return null;
  const connect = run.actions.find(
    (attempt) => attempt.action.kind === "signature",
  );
  if (
    !connect ||
    connect.state !== "ambiguous" ||
    !connect.broadcastMayHaveOccurred ||
    connect.transactionReference !== null ||
    connect.resolvedAt ||
    connect.report?.outcome !== "ambiguous" ||
    connect.report.admissionPending ||
    !connect.reportedAt
  )
    return null;
  const grant = journal.admissions[connect.actionId];
  if (
    grant?.delivery !== "client" ||
    grant.phase !== "reported" ||
    !isLimitlessConnectChallenge(connect.action, grant.signer)
  )
    return null;
  // An untouched sibling is important even when it has no tx reference:
  // a reserved grant may already be on its way to the provider.
  return run.actions.every(
    (attempt) =>
      attempt === connect ||
      (attempt.state === "action_required" &&
        !attempt.broadcastMayHaveOccurred &&
        !attempt.transactionReference &&
        !attempt.report &&
        !attempt.reportedAt &&
        !attempt.resolvedAt &&
        attempt.action.kind !== "signature"),
  )
    ? grant.signer
    : null;
}
