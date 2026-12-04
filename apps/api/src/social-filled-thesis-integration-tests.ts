// @requires-db
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Pool } from "@hunch/infra";
import {
  buildPolymarketAssetContext,
  resolvePolymarketMarketAssets,
} from "@hunch/shared";
import { createIntegrationTestPool } from "./test-database-target.js";
import {
  socialEligibilitySchema,
  socialThesisSchema,
} from "./schemas/social.js";
import {
  socialBuySnapshotSchema,
  verifiedBuyFactsSchema,
} from "./schemas/social-trade.js";
import { SocialService } from "./services/social-service.js";
import { authorizeCopySource } from "./services/social-copy.js";
import { repairVerifiedBuys } from "./services/verified-buy.js";
import type { PreparedTrade } from "./services/trading-types.js";

const pool = await createIntegrationTestPool({ max: 1 });
const client = await pool.connect();
const query = async (sql: string, values: unknown[] = []) => {
  if (sql === "begin") return client.query("savepoint social_write");
  if (sql === "commit") return client.query("release savepoint social_write");
  if (sql === "rollback")
    return client.query("rollback to savepoint social_write");
  return client.query(sql, values);
};
const db = {
  query,
  connect: async () => ({ query, release() {} }),
} as unknown as Pool;
const owner = `0x${"1".repeat(40)}`;
const positionContract = `0x${"2".repeat(40)}`;
const service = new SocialService(db, async () => {}, {
  limitlessPositionContract: positionContract,
});
const author = randomUUID(),
  viewer = randomUUID();

try {
  await client.query("begin");
  await client.query("set local statement_timeout='10s'");
  const migration = new URL(
    "../../../packages/db/migrations/0309_filled_order_theses.sql",
    import.meta.url,
  );
  const installed = await client.query(
    "select 1 from pg_constraint where conrelid='user_theses'::regclass and conname='user_theses_notional_or_filled_order_check'",
  );
  if (!installed.rows.length)
    await client.query(await readFile(migration, "utf8"));
  await client.query(
    "insert into users(id,display_name) values($1,'Author'),($2,'Reader')",
    [author, viewer],
  );

  for (const venue of ["limitless", "polymarket"] as const) {
    const key = randomUUID();
    const eventId = `${venue}:filled-thesis-event:${key}`;
    const marketId = `${venue}:filled-thesis-market:${key}`;
    const asset = BigInt(`0x${key.replaceAll("-", "")}`);
    const tokenId =
      venue === "polymarket" ? String(asset) : `limitless:${asset}`;
    const protocol =
      venue === "polymarket"
        ? resolvePolymarketMarketAssets({
            version: "v1",
            conditionId: `0x${"3".repeat(64)}`,
            clobTokenIds: [tokenId, String(asset + 1n)],
            outcomes: ["Yes", "No"],
            negRisk: false,
          })
        : null;
    const assetContext = protocol
      ? buildPolymarketAssetContext(marketId, protocol, tokenId)
      : undefined;
    const orderId = randomUUID(),
      delayed = randomUUID(),
      sell = randomUUID();
    await client.query(
      "insert into unified_events(id,venue,venue_event_id,title,status) values($1,$2,$1,'Publication fixture','ACTIVE')",
      [eventId, venue],
    );
    await client.query(
      `insert into unified_markets(id,venue,venue_market_id,event_id,title,status,market_type,outcomes,metadata)
      values($1,$2,$1,$3,'Publication fixture','ACTIVE','binary','["Yes","No"]',$4::jsonb)`,
      [
        marketId,
        venue,
        eventId,
        JSON.stringify(protocol ? { polymarketProtocol: protocol } : {}),
      ],
    );
    await client.query(
      "insert into unified_tokens(token_id,venue,market_id,side) values($1,$2,$3,'YES')",
      [tokenId, venue, marketId],
    );
    await client.query(
      `insert into orders(id,user_id,venue,side,status,token_id,wallet_address,order_payload,filled_size,average_fill_price,verified_buy_due_at,venue_order_id,price,size)
      values($1,$2,$3,'BUY',$4,$5,$6,$7::jsonb,$8::numeric,$9::numeric,now()+interval '1 day',$12,0.5,4),
            ($10::uuid,$2,$3,'BUY','delayed',$5,$6,$7::jsonb,null,null,now()+interval '1 day',$10::uuid::text,null,null),
            ($11::uuid,$2,$3,'SELL','filled',$5,$6,$7::jsonb,null,null,now()+interval '1 day',$11::uuid::text,null,null)`,
      [
        orderId,
        author,
        venue,
        venue === "limitless" ? " Matched " : "filled",
        tokenId,
        owner,
        JSON.stringify({ assetContext }),
        venue === "limitless" ? "4" : null,
        venue === "limitless" ? "0.5" : null,
        delayed,
        sell,
        venue === "limitless"
          ? randomUUID()
          : `0x${asset.toString(16).padStart(64, "0")}`,
      ],
    );

    const request = {
      purchaseRef: { kind: "order" as const, id: orderId },
      body: "This is the thesis text.",
      idempotencyKey: randomUUID(),
    };
    const eligible = socialEligibilitySchema.parse(
      await service.eligibility(author, request.purchaseRef),
    );
    assert.equal(eligible.eligible, true);
    assert.equal(eligible.reason, null);
    assert.equal(
      eligible.state,
      "verified",
      "legacy iOS does not open the editor for state=pending",
    );
    assert.equal(
      eligible.grossNotionalUsd,
      "2",
      "released iOS can select the Filled purchase from Positions",
    );
    await client.query(
      "update orders set verified_buy_due_at=now()+interval '1 day' where id=$1",
      [orderId],
    );
    assert.deepEqual(
      await service.refreshEligibility(author, request.purchaseRef),
      { ok: true },
    );
    assert.equal(
      (
        await client.query(
          "select verified_buy_due_at > now() as untouched from orders where id=$1",
          [orderId],
        )
      ).rows[0].untouched,
      true,
    );
    const expectRejected = async (userId: string, id: string) => {
      const purchaseRef = { kind: "order" as const, id };
      assert.equal(
        (await service.eligibility(userId, purchaseRef)).eligible,
        false,
      );
      await assert.rejects(() =>
        service.publish(userId, {
          ...request,
          purchaseRef,
          idempotencyKey: randomUUID(),
        }),
      );
    };
    await expectRejected(viewer, orderId);
    await expectRejected(author, delayed);
    await expectRejected(author, sell);
    if (venue === "limitless") {
      const txHash = `0x${asset.toString(16).padStart(64, "0")}`;
      const amm = randomUUID();
      await client.query(
        `insert into orders(id,user_id,venue,side,status,token_id,wallet_address,venue_order_id,order_hash,order_payload,verified_buy_due_at)
        values($1,$2,'limitless','BUY','filled',$3,$4,$5,$6,$7::jsonb,now()+interval '1 day')`,
        [
          amm,
          author,
          tokenId,
          owner,
          `amm:${txHash}:${tokenId}`,
          txHash,
          JSON.stringify({
            settlementMode: "legacy_assume_filled",
            onchainConfirmed: true,
            tokenId,
            txHash,
          }),
        ],
      );
      await expectRejected(author, amm);
      await client.query(
        "update orders set order_payload=jsonb_set(order_payload,'{settlementMode}','\"confirmed\"'::jsonb) where id=$1",
        [amm],
      );
      assert.equal(
        (await service.eligibility(author, { kind: "order", id: amm }))
          .eligible,
        true,
      );
    }

    const thesis = socialThesisSchema.parse(
      await service.publish(author, request),
    );
    assert.equal(thesis.body, request.body);
    assert.equal(
      thesis.grossNotionalUsd,
      venue === "limitless" ? "2" : "0",
      "the private order estimate is not a public fill amount",
    );
    assert.equal(
      thesis.position.pnlUsd,
      null,
      "unverified historical economics are not reported as P&L",
    );
    assert.equal((await service.publish(author, request)).id, thesis.id);
    assert.equal(
      (await service.eligibility(author, request.purchaseRef)).existingThesisId,
      thesis.id,
    );
    await assert.rejects(
      () =>
        service.publish(author, { ...request, idempotencyKey: randomUUID() }),
      /purchase_already_published/,
    );
    assert.equal((await service.getThesis(viewer, thesis.id)).canCopy, true);
    const prepared: PreparedTrade = {
      preparedId: randomUUID(),
      venue,
      quote: null,
      expiresAt: null,
      reconcileKeys: {},
      authorizationMode: "client_signed_order",
      authorizationRequests: [],
      venuePayload: { assetContext },
      intent: {
        sourceRef: { kind: "thesis", id: thesis.id },
        actor: { kind: "web_app", userId: viewer },
        venue,
        idempotencyKey: randomUUID(),
        walletAddress: `0x${"4".repeat(40)}`,
        amount: { type: "usd", value: "1" },
        action: "BUY",
        target: {
          venue,
          marketId,
          venueMarketId: marketId,
          tokenId,
          eventId,
          title: null,
          outcome: "YES",
        },
      },
    };
    assert.equal(
      (
        await authorizeCopySource(db, prepared, {
          limitlessPositionContract: positionContract,
        })
      ).instrument.tokenId,
      tokenId,
    );
    await assert.rejects(
      () =>
        authorizeCopySource(
          db,
          {
            ...prepared,
            intent: { ...prepared.intent, outcome: "NO" },
          },
          { limitlessPositionContract: positionContract },
        ),
      /copy_instrument_mismatch/,
    );
    const { rows } = await client.query(
      `select source_order.verified_buy_state,thesis_row.buy_snapshot,thesis_row.qualifying_notional
      from user_theses thesis_row join orders source_order on source_order.id=thesis_row.order_id where thesis_row.id=$1`,
      [thesis.id],
    );
    assert.equal(rows[0]?.verified_buy_state, "pending");
    assert.equal(rows[0]?.qualifying_notional, null);
    assert.equal(
      verifiedBuyFactsSchema.safeParse(rows[0]?.buy_snapshot).success,
      false,
    );
    const { basis, hasReportedFill, ...legacyFields } = rows[0].buy_snapshot;
    assert.equal(basis, "filled_order");
    if (assetContext)
      assert.equal(
        legacyFields.canonicalPurchaseKey,
        `polymarket:137:${assetContext.exchangeAddress.toLowerCase()}:0x${asset.toString(16).padStart(64, "0")}`,
      );
    assert.equal(hasReportedFill, venue === "limitless");
    assert.ok(
      socialBuySnapshotSchema.safeParse(legacyFields).success,
      "previous feed reader can still render the snapshot",
    );
    if (venue === "limitless") {
      const alias = randomUUID();
      await client.query(
        `insert into orders(id,user_id,venue,side,status,token_id,wallet_address,venue_order_id,verified_buy_due_at)
        values($1::uuid,$2,'limitless','BUY','filled',$3,$4,'history:alias:'||$1::uuid::text,now()+interval '1 day')`,
        [alias, author, tokenId, owner],
      );
      await expectRejected(author, alias);
      await client.query(
        `update orders set verified_buy_state='verified',verified_buy_facts=$2::jsonb where id=$1`,
        [
          alias,
          JSON.stringify({
            ...legacyFields,
            owner,
            evidenceIds: ["fixture"],
            evidenceRevision: "rev",
            verifiedAt: new Date().toISOString(),
          }),
        ],
      );
      assert.equal(
        (await service.eligibility(author, { kind: "order", id: alias }))
          .existingThesisId,
        thesis.id,
      );
    }

    // The existing finance worker can revoke proof without retroactively hiding an editorial thesis.
    await client.query(
      "update orders set verified_buy_due_at='1970-01-01' where id=$1",
      [orderId],
    );
    const repair = await repairVerifiedBuys(db, {
      batchSize: 1,
      leaseSeconds: 60,
      retrySeconds: 30,
      verifiedRecheckSeconds: 3600,
      observe: async ({ purchaseRef }) => {
        assert.equal(purchaseRef.id, orderId);
        return { state: "revoked", reason: "finalized_receipt_failed" };
      },
    });
    assert.equal(repair.revoked, 1);
    assert.equal(
      (await service.getThesis(viewer, thesis.id)).visibility,
      "public",
    );
    console.log(
      `ok - ${venue} filled BUY publishes and can Copy with no receipt, without promoting financial proof`,
    );
  }
} finally {
  await client.query("rollback");
  client.release();
  await pool.end();
}
