import assert from "node:assert/strict";
import { marketRepairValidationTestHooks as hooks } from "./market-active-status-repair.js";
import { SharedRateLimitBackoff } from "./services/shared-rate-limit-backoff.js";

const candidate = {
  market_id: "kalshi:EVENT-A",
  venue: "kalshi" as const,
  venue_market_id: "EVENT-A",
  slug: null,
  event_id: "kalshi:EVENT",
  title: "Test",
  terminal_at: new Date("2026-01-01"),
  cursor_terminal_at: "2026-01-01 00:00:00+00",
};
const originalFetch = globalThis.fetch;
try {
  const b = {
    ...candidate,
    market_id: "kalshi:EVENT-B",
    venue_market_id: "EVENT-B",
  };
  const c = {
    ...candidate,
    market_id: "kalshi:EVENT-C",
    venue_market_id: "EVENT-C",
  };
  const active = { ticker: "EVENT-A", status: "active" };
  const settled = { ticker: "EVENT-B", status: "finalized", result: "no" };
  const requests: string[] = [];
  let primary = () => new Response(null, { status: 403 });
  let current = () => Response.json({ markets: [settled] });
  let historical = () =>
    Response.json({
      markets: [{ ...active, status: "finalized", result: "yes" }],
    });
  globalThis.fetch = async (url, init) => {
    const endpoint = new URL(String(url));
    if (endpoint.pathname.endsWith("/markets/batch")) {
      requests.push("dflow");
      assert.equal(init?.method, "POST");
      return primary();
    }
    assert.equal(new Headers(init?.headers).has("x-api-key"), false);
    const archive = endpoint.pathname.includes("/historical/");
    requests.push(
      (archive ? "archive" : "live") +
        ":" +
        endpoint.searchParams.get("tickers"),
    );
    return archive ? historical() : current();
  };
  const page = await hooks.validateKalshiChunk([candidate, b, c], 1000);
  assert.deepEqual(requests, [
    "dflow",
    "live:EVENT-A,EVENT-B,EVENT-C",
    "archive:EVENT-A,EVENT-C",
  ]);
  assert.deepEqual(
    page.map((v) => [v.validation_state, v.target_status, v.resolved_outcome]),
    [
      ["verified", "SETTLED", "YES"],
      ["verified", "SETTLED", "NO"],
      ["deferred", null, null],
    ],
  );
  requests.length = 0;
  primary = () => Response.json({ markets: [settled, active] });
  current = () => Response.json({ markets: [active] });
  historical = () => new Response(null, { status: 503 });
  const partial = await hooks.validateKalshiChunk([candidate, b, c], 1000);
  assert.deepEqual(requests, [
    "dflow",
    "live:EVENT-A,EVENT-C",
    "archive:EVENT-C",
  ]);
  assert.deepEqual(
    partial.map((v) => [v.validation_state, v.target_status]),
    [
      ["verified", null],
      ["verified", "SETTLED"],
      ["error", null],
    ],
  );
  requests.length = 0;
  primary = () => Response.json({ markets: [settled] });
  await hooks.validateKalshiChunk([b], 1000);
  assert.deepEqual(requests, ["dflow"]);
  for (const bad of [
    {},
    { markets: [{}] },
    { markets: [{ ticker: "OTHER", status: "closed" }] },
    { markets: [active, active] },
    { markets: [{ ticker: "EVENT-A", status: "made_up" }] },
    { markets: [], cursor: "more" },
  ]) {
    primary = () => Response.json({ markets: [] });
    current = () => Response.json(bad);
    const [row] = await hooks.validateKalshiChunk([candidate], 1000);
    assert.equal(row.validation_state, "error");
    assert.equal(row.target_status, null);
  }
  primary = () => {
    throw new Error("upstream transport");
  };
  current = () => new Response(null, { status: 429 });
  const [unavailable] = await hooks.validateKalshiChunk([candidate], 1000);
  assert.equal(unavailable.validation_state, "error");
  assert.equal(unavailable.target_status, null);
  assert.equal(unavailable.reason, "kalshi_public_http_429");
  primary = () =>
    Response.json({ markets: [{ ...active, status: "unsupported" }] });
  current = () => Response.json({ markets: [] });
  historical = () => Response.json({ markets: [] });
  const [missing] = await hooks.validateKalshiChunk([candidate], 1000);
  assert.equal(missing.validation_state, "deferred");
  assert.equal(missing.target_status, null);
  assert.equal(missing.resolved_outcome, null);

  const limitless = {
    ...candidate,
    market_id: "limitless:123",
    venue: "limitless" as const,
    venue_market_id: "123",
    slug: "old-slug",
  };
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    return String(url).endsWith("old-slug")
      ? new Response("{}", { status: 404 })
      : Response.json({ id: 123, status: "RESOLVED" });
  };
  const backoff = new SharedRateLimitBackoff({
    label: "test",
    logPrefix: "test",
    baseBackoffMs: 0,
    jitterMs: 0,
  });
  const recovered = await hooks.validateLimitless(limitless, 1000, backoff);
  assert.equal(recovered.target_status, "SETTLED");
  assert.equal(calls, 2);
  calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("{}", { status: 429 });
  };
  const limited = await hooks.validateLimitless(limitless, 1000, backoff);
  assert.equal(limited.validation_state, "error");
  assert.equal(calls, 5); // existing shared retry bound; no ID retry on 429
} finally {
  globalThis.fetch = originalFetch;
}
console.log(
  "market repair provider tests passed (mock HTTP; no database or network)",
);
