import { test } from "node:test";
import assert from "node:assert/strict";
import {
  worldBuyAllowed,
  publicVenueLifecycle,
  venueLifecyclePolicySchema,
  DEFAULT_VENUE_LIFECYCLE_POLICY,
  venueHasLifecycleCapability,
  venueLifecycleSnapshot,
} from "@hunch/shared";
const id = "e39c4c6a-964e-49d4-ae86-d62c6bd92d05";
const policy = (
  buyAccess: unknown,
  lifecycle = "active",
  indexerMode = "full",
) =>
  venueLifecyclePolicySchema.parse({
    version: 1,
    venues: {
      ...DEFAULT_VENUE_LIFECYCLE_POLICY.venues,
      world: { lifecycle, indexerMode, buyAccess },
    },
  });
test("World buy audience is explicit and bounded by lifecycle", () => {
  for (const a of [undefined, [], ["516b488a-a47e-42f3-b3c9-338f67953ea8"]])
    assert.equal(worldBuyAllowed(policy(a), id), false);
  for (const a of ["all", [id.toUpperCase()]]) {
    assert.ok(worldBuyAllowed(policy(a), id));
    for (const mode of ["exit-only", "read-only", "unreleased"])
      assert.equal(worldBuyAllowed(policy(a, mode), id), false);
    assert.equal(worldBuyAllowed(policy(a, "active", "off"), id), false);
  }
  assert.throws(() => policy(["everyone"]));
  assert.ok(venueHasLifecycleCapability(policy([]), "world", "reduceExposure"));
  assert.deepEqual(
    venueLifecycleSnapshot(policy([id], "unreleased", "off")).venues,
    policy([id], "unreleased", "off").venues,
  );
});
test("public metadata does not disclose World audience", () => {
  assert.deepEqual(
    publicVenueLifecycle(policy([id]), "world"),
    publicVenueLifecycle(policy([], "read-only"), "world"),
  );
});
