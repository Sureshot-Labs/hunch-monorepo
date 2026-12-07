import type { FrozenPreparationDestination } from "../planner/destination-adapters.js";
import { POLYMARKET_PREPARATION_REQUIREMENTS } from "./polymarket-adapter.js";

const ROUTER_CHECKS = new Set<string>([
  "funding_router_ready",
  "funding_router_signer_pusd_allowance",
  "funding_router_signer_usdce_allowance",
]);

/** Only for the planner that can emit a direct, user-authorized pUSD transfer.
 * The ordinary BUY inspection and every Router plan keep their own checks. */
export function directPusdDestination(
  fact: FrozenPreparationDestination,
): FrozenPreparationDestination | null {
  const { preparation, bindingOption } = fact;
  const marketClass = preparation.marketClass;
  if (
    fact.venueId !== "polymarket" ||
    preparation.purpose !== "buy" ||
    preparation.topology !== "deposit_wallet" ||
    (marketClass !== "standard" &&
      marketClass !== "neg_risk" &&
      marketClass !== "protocol_v2") ||
    preparation.readinessClass === "external_source_only" ||
    preparation.readinessClass === "external_view_only"
  )
    return null;
  const checks = preparation.evidence.checks.filter(
    ({ checkId }) => !ROUTER_CHECKS.has(checkId),
  );
  const required = POLYMARKET_PREPARATION_REQUIREMENTS.buy[marketClass].filter(
    (checkId) => !ROUTER_CHECKS.has(checkId),
  );
  if (
    !required.every((checkId) =>
      checks.some(
        (check) => check.checkId === checkId && check.status === "satisfied",
      ),
    ) ||
    checks.some((check) => check.status !== "satisfied")
  )
    return null;
  return {
    ...fact,
    bindingOption: {
      ...bindingOption,
      // Same observed wallet and market. Older clients pass its exact
      // destinationOptionId back to discovery; only the funding route changes.
      selectable: true,
      reasonCodes: [],
    },
    preparation: {
      ...preparation,
      status: "ready",
      reasonCodes: [],
      requiredActions: [],
      evidence: { ...preparation.evidence, checks },
    },
  };
}
