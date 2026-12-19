import { computeAcceptingOrders } from "../lib/market-availability.js";

/** A Copy link opens the existing market ticket; it never admits an order. */
export function publicHunchAcceptingOrders(
  input: Parameters<typeof computeAcceptingOrders>[0] & {
    eventStatus?: string | null;
    world?: { openTime: unknown; initialized: unknown; metadata: unknown };
    resolvedOutcome?: string | null;
  },
): boolean {
  if (input.status?.toUpperCase() !== "ACTIVE") return false;
  if (input.resolvedOutcome != null) return false;
  if (input.eventStatus != null && input.eventStatus.toUpperCase() !== "ACTIVE")
    return false;
  // This only permits navigation. Trade admission still requires a pilot
  // account and a freshly checked World instrument in the order adapter.
  if (input.venue === "world") {
    const details = input.world;
    if (!details || details.initialized !== true) return false;
    const metadata = details.metadata;
    if (
      !metadata ||
      typeof metadata !== "object" ||
      !("status" in metadata) ||
      metadata.status !== "active" ||
      ("closedAt" in metadata && metadata.closedAt != null)
    )
      return false;
    const now = input.nowMs ?? Date.now();
    const timestamp = (value: unknown) =>
      value instanceof Date
        ? value.getTime()
        : typeof value === "string"
          ? Date.parse(value)
          : NaN;
    return (
      timestamp(details.openTime) <= now &&
      now < timestamp(input.closeTime) &&
      (input.expirationTime == null || now < timestamp(input.expirationTime))
    );
  }
  // Match event-detail availability: a sports start time is not a CLOB closure.
  return computeAcceptingOrders({
    ...input,
    polymarketOrderabilityMode: "trust_accepting_orders",
  });
}
