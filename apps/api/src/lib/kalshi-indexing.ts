import type { PriceRefreshVenue } from "@hunch/infra";
import { inferPriceRefreshVenue } from "@hunch/infra";
import type { DbQuery } from "../db.js";
import { resolveVenueLifecyclePolicy } from "../services/runtime-policies.js";

// Avoid adding a policy read to Polymarket and Limitless requests.
export async function priceRefreshAllowed(
  db: DbQuery,
  venue: PriceRefreshVenue,
): Promise<boolean> {
  return (
    venue !== "dflow" ||
    (await resolveVenueLifecyclePolicy(db)).effective.venues.kalshi
      .indexerMode !== "off"
  );
}

export async function filterIndexedTokens(
  db: DbQuery,
  ids: Array<string | null | undefined>,
  venue?: PriceRefreshVenue,
) {
  const dflow = (id: string | null | undefined) =>
    (venue ?? inferPriceRefreshVenue(id?.trim() ?? "")) === "dflow";
  if (!ids.some(dflow) || (await priceRefreshAllowed(db, "dflow"))) return ids;
  return ids.filter((id) => !dflow(id));
}
