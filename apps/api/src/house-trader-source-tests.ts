import assert from "node:assert/strict";
import { resolvePolymarketMarketAssets } from "@hunch/shared";
import {
  sourcePublicationIssue,
  sourceAtSnapshot,
  sourceSamples,
  type SourceCheck,
} from "./services/holder-source-balance.js";
import { sourceMovement } from "./services/house-trader-source.js";
import { classifyMarketTaxonomy } from "./services/market-type-classifier.js";
for (const [eventTitle, expected] of [
  ["ICC T20 Cricket World Cup: India vs Pakistan", "sports_cricket_game"],
  ["NFL Football: Giants vs Jets", "sports_other_game"],
  ["NBA Finals Game 1 Winner: Lakers vs Celtics", "sports_basketball_game"],
  ["FIFA World Cup: France vs England", "sports_soccer_game"],
])
  assert.equal(
    classifyMarketTaxonomy({ eventTitle, category: "Sports" }).marketSegment,
    expected,
  );
const protocol = resolvePolymarketMarketAssets({
  version: "v1",
  conditionId: "0x" + "11".repeat(32),
  clobTokenIds: ["100", "101"],
  outcomes: ["Yes", "No"],
});
const source: SourceCheck = {
  key: "note",
  metadata: { polymarketProtocol: protocol },
  side: "NO",
  token: "101",
  sources: [{ walletId: "w", address: "a", shares: 64146.289671 }],
};
const balances = new Map([
  [
    "a",
    new Map([
      ["101", 48566376621n],
      ["100", 0n],
    ]),
  ],
]);
for (const bad of [
  { side: "YES" as const },
  { generation: "unbound" },
  { token: "wrong" },
  { metadata: {} },
  { sources: [] },
])
  assert.equal(sourceSamples({ ...source, ...bad }, balances), null);
const samples = sourceSamples(source, balances)!;
assert.equal(samples[0]?.net, 48566.376621);
const obs = { samples, block: 99170424, asOf: "2026-12-16T22:45:57Z" };
const leg = {
  walletId: "w",
  side: "YES",
  positionShares: 100000,
  observedAt: obs.asOf,
};
const pair = { ...leg, side: "NO", positionShares: 40000 };
const confirmed = sourceAtSnapshot(
  "w",
  "YES",
  [leg, pair],
  1,
  Date.parse(obs.asOf),
);
assert.deepEqual(confirmed, { shares: 60000, grossOnly: false });
assert.equal(
  sourceAtSnapshot("w", "YES", [leg, pair], 1, Date.parse(obs.asOf) + 3600001)
    .shares,
  0,
);
assert.equal(
  sourceAtSnapshot(
    "w",
    "YES",
    [leg, { ...pair, observedAt: null }],
    1,
    Date.parse(obs.asOf),
  ).grossOnly,
  true,
);
const thresholds = {
  minMeaningfulHolderUsdDelta: 5000,
  minMeaningfulHolderPctDelta: 0.25,
};
const hedged = {
  ...obs,
  samples: [
    {
      walletId: "w",
      baseline: confirmed.shares,
      selected: 100000,
      opposite: 40000,
      net: 60000,
      grossOnly: false,
    },
  ],
};
assert.equal(sourcePublicationIssue(hedged, 0.5, thresholds), null);
assert.equal(sourceMovement(hedged, "snapshot").remainingPct, 100);
const unpaired = {
  ...obs,
  samples: [{ ...hedged.samples[0]!, grossOnly: true, baseline: 100000 }],
};
assert.equal(
  sourcePublicationIssue(unpaired, 0.5, thresholds),
  "source_net_insufficient",
);
assert.equal(sourceMovement(unpaired, "snapshot").remainingPct, 100);
assert.equal(sourceMovement(unpaired, "snapshot").state, "hedged");
assert.equal(sourcePublicationIssue(obs, 0.69, thresholds), "source_reduced");
assert.equal(sourcePublicationIssue(obs, 0.1, thresholds), null);
assert.equal(
  sourcePublicationIssue(undefined, 0.69, thresholds),
  "source_unverified",
);
const legs = balances.get("a")!;
legs.delete("100");
assert.equal(sourceSamples(source, balances), null);
legs.set("100", 48566376622n);
assert.equal(
  sourcePublicationIssue(
    { ...obs, samples: sourceSamples(source, balances)! },
    0.1,
    thresholds,
  ),
  "source_opposite",
);
const exposure = (net: number) => ({
  ...obs,
  samples: [{ ...samples[0]!, baseline: 100, net }],
});
for (const [n, state] of [
  [120, "retained"],
  [71, "retained"],
  [70, "reduced"],
  [50, "halved"],
  [0, "flat"],
  [-10, "opposite"],
] as const) {
  assert.equal(sourceMovement(exposure(n), "block").state, state);
}
assert.equal(
  sourcePublicationIssue(exposure(75), 0.01, thresholds),
  "source_reduced",
);
assert.equal(sourcePublicationIssue(exposure(76), 0.01, thresholds), null);
assert.equal(
  sourceMovement(
    { ...obs, samples: [...exposure(150).samples, ...exposure(25).samples] },
    "snapshot",
  ).remainingPct,
  25,
);
