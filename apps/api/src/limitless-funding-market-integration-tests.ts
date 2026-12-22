// @api-integration
import assert from "node:assert/strict";

import { createIntegrationTestPool } from "./test-database-target.js";
import {
  checkFundedAmmBuy,
  resolveLimitlessFundingMarketId,
} from "./services/limitless-trading-execution-service.js";
import { embeddedEvmSponsorshipTestHooks } from "./services/embedded-evm-sponsorship.js";

const db = await createIntegrationTestPool({ max: 1 });
try {
  await db.query("begin");
  await db.query(`
    create temporary table unified_events (id text primary key, venue text, metadata jsonb);
    create temporary table unified_markets (id text primary key, venue text, slug text, event_id text, condition_id text, metadata jsonb);
    create temporary table unified_tokens (token_id text primary key, market_id text, venue text);
    insert into unified_events values
      ('e','limitless','{"venueExchange":"0x2222222222222222222222222222222222222222","venueAdapter":"0x3333333333333333333333333333333333333333"}');
    insert into unified_markets values
      ('limitless:1','limitless','first','e','c','{"address":" 0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa "}'),
      ('limitless:2','limitless','second','e','d','{"exchange":"0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}'),
      ('limitless:3','limitless','duplicate',null,null,'{}'),
      ('limitless:4','limitless','duplicate',null,null,'{}'),
      ('world:5','world','first','e','c','{"address":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}');
    insert into unified_tokens values
      ('limitless:100','limitless:1','limitless'),
      ('limitless:200','limitless:2','limitless'),
      ('limitless:300','world:5','limitless'),
      ('limitless:400','limitless:2','world');
  `);
  const resolve = (marketSlug: string | null, tokenId: string) =>
    resolveLimitlessFundingMarketId(db, { marketSlug, tokenId });
  assert.equal(await resolve(" first ", "limitless:100"), "limitless:1");
  assert.equal(await resolve(null, "100"), "limitless:1");
  assert.equal(await resolve("second", "999"), "limitless:2");
  assert.equal(await resolve("first", "200"), null);
  assert.equal(await resolve("duplicate", "999"), null);
  for (const tokenId of ["300", "400", "999"]) {
    assert.equal(await resolve(null, tokenId), null);
  }
  const { isKnownLimitlessMarket, isKnownLimitlessNegRiskAdapter } =
    embeddedEvmSponsorshipTestHooks;
  const amm = "0x" + "A".repeat(40);
  const signer = "0x" + "1".repeat(40);
  const data = "0x" + "12".repeat(100);
  const buy = {
    marketAddress: amm,
    submission: { signer, receiveRaw: "2" },
    data,
  };
  const passed = await checkFundedAmmBuy(buy, async (request) => {
    assert.equal(request.from, signer);
    assert.equal(request.to, amm);
    assert.equal(request.data, data);
    assert.equal(request.maxAttempts, 1);
    return "0x" + "2".padStart(64, "0");
  });
  assert.equal(passed, undefined);
  for (const result of ["0x1", "0x00", "0x" + "1".padStart(64, "0"), "0x"]) {
    assert.ok(
      await checkFundedAmmBuy(
        buy,
        async () => result,
        async () => "0x",
      ),
    );
  }
  assert.equal(
    await checkFundedAmmBuy(
      buy,
      async () => "0x",
      async () => "0x6010",
    ),
    undefined,
  );
  for (const invalid of [
    { ...buy, submission: null },
    { ...buy, data: data + "11" },
  ]) {
    let simulated = false;
    assert.ok(
      await checkFundedAmmBuy(invalid, async () => {
        simulated = true;
        return "0x";
      }),
    );
    assert.equal(simulated, false);
  }
  const reverted = await checkFundedAmmBuy(buy, async () => {
    throw Error("not for disclosure");
  });
  assert.ok(reverted);
  assert.match(reverted.message, /No order was sent/);
  assert.doesNotMatch(reverted.message, /disclosure/);
  const exchange = "0x" + "2".repeat(40);
  const adapter = "0x" + "3".repeat(40);
  assert.equal(await isKnownLimitlessMarket(db, amm, "limitless:1"), true);
  assert.equal(await isKnownLimitlessMarket(db, amm, "limitless:2"), false);
  assert.equal(await isKnownLimitlessMarket(db, amm, "world:5"), false);
  assert.equal(await isKnownLimitlessMarket(db, exchange, "limitless:1"), true);
  assert.equal(
    await isKnownLimitlessMarket(db, exchange, "limitless:2"),
    false,
  );
  assert.equal(await isKnownLimitlessMarket(db, adapter, "limitless:1"), false);
  assert.equal(
    await isKnownLimitlessNegRiskAdapter(db, adapter, "limitless:1"),
    true,
  );
  assert.equal(
    await isKnownLimitlessNegRiskAdapter(db, adapter, "limitless:3"),
    false,
  );
  assert.equal(await isKnownLimitlessMarket(db, amm), true);
  console.log("Limitless indexed funding and contract lookup checks passed");
} finally {
  await db.query("rollback");
  await db.end();
}
