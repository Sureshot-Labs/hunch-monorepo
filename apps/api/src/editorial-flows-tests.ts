import assert from "node:assert/strict";
import {
  detectEditorialFlows,
  flowTriggers,
  parseFlowPrint,
  relatedHeadline,
} from "./services/editorial-flows.js";
import {
  collectEditorialFlows,
  flowPageRow,
  readEditorialFlows,
} from "./services/editorial-flows-runtime.js";

const start = 1797026527;
const condition = "0x" + "a".repeat(64);
function trade(
  t: number,
  side: string,
  price: number,
  size: number,
  hash: number,
) {
  const parsed = parseFlowPrint({
    side,
    price,
    size,
    timestamp: start + t,
    condition_id: condition,
    token_id: "123",
    proxy_wallet: "0x" + "c".repeat(40),
    transaction_hash: "0x" + hash.toString(16).padStart(64, "0"),
    event_slug: "openai-ipo-by",
    slug: "openai-ipo-by-june",
    outcome: "Yes",
    title: "Will OpenAI IPO by June 30, 2027?",
  });
  assert.ok(parsed);
  return parsed;
}
// Simplified public IPO tape: 16 exit transactions reduced to two.
const buy = trade(0, "BUY", 0.2596454573, 2319.89, 1);
const sell = trade(57, "SELL", 0.6, 1697, 2);
const rest = trade(69, "SELL", 0.6, 622.84, 3);
const cross = {
  ...trade(57, "BUY", 0.5975247525, 2222, 2),
  wallet: "0x" + "d".repeat(40),
};
const now = start + 180;
const scope = [rest, sell, cross, buy];
const headline = {
  headline: "OpenAI Eyes Early 2027 IPO After Anthropic's Successful Debut",
  publishedAt: "2026-12-11T22:01:49.522Z",
  confirmation: "confirmed",
  sourceUrl:
    "https://www.businessinsider.com/openai-to-aim-for-a-first-half-of-2027-2026-12",
};
const flows = detectEditorialFlows(scope, now);
assert.equal(flows.length, 1);
const flow = flows[0];
assert.equal(flow.elapsedSeconds, 69);
assert.equal(flow.entry.grossUsd, 602.35);
assert.equal(flow.exit.grossUsd, 1391.9);
assert.equal(flow.grossCashDifferenceUsd, 789.55);
assert.equal(
  relatedHeadline(flow, [headline], now * 1000)?.sourceUrl,
  headline.sourceUrl,
);
for (const bad of [
  { publishedAt: new Date(now * 1000).toISOString() },
  { confirmation: "developing" },
  { sourceUrl: "javascript:bad" },
  { headline: "Bitcoin hits a new high" },
])
  assert.equal(
    relatedHeadline(flow, [{ ...headline, ...bad }], now * 1000),
    null,
  );
assert.deepEqual(flowTriggers([buy, cross], now), [condition]);
assert.deepEqual(flowTriggers([buy, { ...cross, tokenId: "124" }], now), []);
for (const miss of [
  { ...sell, hash: buy.hash },
  { ...sell, wallet: cross.wallet },
  { ...sell, tokenId: "124" },
  { ...sell, timestamp: start },
  { ...sell, size: 2600 },
  { ...sell, condition: "other" },
]) {
  assert.deepEqual(detectEditorialFlows([buy, miss, rest], now), []);
}
assert.deepEqual(detectEditorialFlows([...scope, sell], now), []);
assert.deepEqual(detectEditorialFlows(scope, now + 901), []);
assert.equal(parseFlowPrint({}), null);
const failures: string[] = [];
assert.equal(
  parseFlowPrint({}, (reason) => failures.push(reason)),
  null,
);
assert.deepEqual(failures, ["identity_condition_id"]);
const input = {
  prior: null,
  now,
  headlines: async () => [headline],
  read: async (p: Record<string, string>) => {
    if (p.taker_only === "true")
      return { data: [buy, cross], nextCursor: null };
    assert.equal(p.condition, condition);
    return { data: scope, nextCursor: null };
  },
};
const initial = await collectEditorialFlows(input);
const unknown = {
  outcome_index: 999,
  condition_id: "0x03" + "a".repeat(60),
  outcome: "",
  slug: "",
};
assert.equal(flowPageRow(unknown, false, assert.fail), "unsupported");
assert.equal(
  flowPageRow(unknown, true, () => {}),
  null,
);
assert.equal(
  flowPageRow({ ...unknown, condition_id: condition }, false, () => {}),
  null,
);
const discovery = await collectEditorialFlows({
  ...input,
  read: async (p) => ({
    ...(await input.read(p)),
    unsupported: p.condition ? 0 : 3,
  }),
});
assert.equal(discovery.diagnostics.sampled, 5);
assert.equal(discovery.diagnostics.invalid, 0);
assert.equal(discovery.status, "ok");
assert.equal(
  (
    await collectEditorialFlows({
      ...input,
      read: async (p) =>
        p.condition
          ? { data: [...scope, null], nextCursor: null }
          : input.read(p),
    })
  ).status,
  "partial",
);
const extended = await collectEditorialFlows({
  ...input,
  read: async (p, cursor) => {
    if (!p.condition) return input.read(p);
    return cursor
      ? { data: scope.slice(1), nextCursor: null }
      : { data: scope.slice(0, 1), nextCursor: "second" };
  },
});
assert.equal(extended.diagnostics.extraPages, 1);
assert.deepEqual(extended.items, initial.items);
const clockOnly = await collectEditorialFlows({
  ...input,
  read: async () => ({
    data: [buy, cross].map((r) => ({
      ...r,
      marketUrl:
        "https://polymarket.com/event/btc-updown-5m-1797256800/btc-updown-5m-1797256800",
    })),
    nextCursor: null,
  }),
});
assert.equal(clockOnly.diagnostics.rollingPriceRounds, 2);
assert.equal(clockOnly.diagnostics.triggered, 0);
const second = await collectEditorialFlows({ ...input, prior: initial });
assert.equal(second.items.length, 1);
assert.equal(second.diagnostics.found, 0);
const corrected = await collectEditorialFlows({
  ...input,
  prior: initial,
  read: async (p) =>
    p.condition
      ? { data: [...scope, trade(70, "SELL", 0.6, 400, 9)], nextCursor: null }
      : input.read(p),
});
assert.equal(corrected.items.length, 0);
assert.equal(corrected.diagnostics.withdrawn, 1);
const earlier = trade(-150, "BUY", 0.3, 40, 4);
const shifted = {
  ...input,
  read: async (p: Record<string, string>) =>
    p.condition
      ? { data: [...scope, earlier], nextCursor: null }
      : input.read(p),
};
const full = await collectEditorialFlows(shifted);
const rolled = await collectEditorialFlows({
  ...shifted,
  prior: full,
  now: start + 800,
});
assert.equal(rolled.items.length, 1);
assert.equal(rolled.items[0].entry.transactions.length, 2);
assert.equal(rolled.diagnostics.found, 0);
const partial = await collectEditorialFlows({
  ...input,
  read: async (p) => ({ ...(await input.read(p)), nextCursor: "more" }),
});
assert.equal(partial.status, "partial");
assert.equal(partial.diagnostics.overlappingPages, 2);
assert.equal(partial.items.length, 0);
const failed = await collectEditorialFlows({
  ...input,
  prior: second,
  read: async () => {
    throw Error("offline");
  },
});
assert.equal(failed.items.length, 1);
assert.equal(failed.status, "unavailable");
assert.equal((await readEditorialFlows(null)).status, "unavailable");
console.log(
  "Editorial flow reconstruction, exclusions, source timing and recovery passed",
);
