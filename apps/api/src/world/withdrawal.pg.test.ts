import { RELAY_ROUTE_SPECS } from "../funding-providers/relay/mappings.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import bs58 from "bs58";
import { catalogPool } from "./sync.js";
import { USDC } from "./trade-contract.js";
import { classifyOwnedRouteCanonicalDestinationEvents } from "../funding/reconciliation/owned-route-destination-observer.js";
import { reconcileRelayDestinationReceipts } from "../funding/reconciliation/relay-destination-receipts.js";

const address = () => bs58.encode(randomBytes(32));
const signature = () => bs58.encode(randomBytes(64));
const fingerprint = (value: string) =>
  createHash("sha256").update(value).digest("hex");
test("PG16: World SOL conversion and Relay CASH withdrawal matches the exact debit, withdrawal target and refunds once", async (t) => {
  assert.ok(process.env.WORLD_CORE_TEST_DATABASE_URL);
  const url = new URL(process.env.WORLD_CORE_TEST_DATABASE_URL);
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.pathname, /^\/world_core_fixture[0-9]*$/);
  assert.equal(url.search, "");
  const db = catalogPool(url.toString());
  t.after(() => db.end());
  for (const routeId of [
    "solana-sol-to-solana-usdc",
    "solana-cash-to-solana-usdc",
    "solana-cash-to-base-usdc",
    "solana-cash-to-polygon-pusd",
  ]) {
    const route = RELAY_ROUTE_SPECS[routeId];
    assert.ok(route);
    const native = routeId === "solana-sol-to-solana-usdc";
    const evm = route.destinationVm === "evm";
    const userId = randomUUID(),
      recipientId = randomUUID();
    const controller = address(),
      recipient = evm ? "0x" + randomBytes(20).toString("hex") : controller;
    const usdc = route.destination;
    const source = { location: { details: { address: controller } } };
    const target = native
      ? {
          kind: "owned_location",
          location: {
            asset: usdc,
            details: { address: controller, venueId: "world" },
          },
        }
      : {
          kind: "external_recipient",
          recipient: {
            accountId: userId,
            recipientId,
            addressFingerprint: fingerprint(recipient),
            networkId: usdc.networkId,
            asset: usdc,
          },
        };
    await db.query("insert into users(id) values($1)", [userId]);
    await db.query(
      `insert into funding_withdrawal_destinations(id,user_id,network_id,asset_id,asset_decimals,address_ciphertext,address_lookup_hmac,lookup_key_version,validation_evidence,policy_version,expires_at)
  values($1,$2,$5,$3,6,'fixture',$4,1,'{}',1,now()+interval '1 hour')`,
      [
        recipientId,
        userId,
        usdc.assetId,
        fingerprint(recipient),
        usdc.networkId,
      ],
    );
    for (const kind of [
      "success",
      "refund",
      "partial",
      ...(evm ? ["destination_refund"] : []),
    ]) {
      const quoteId = randomUUID(),
        operationId = randomUUID(),
        segmentId = randomUUID(),
        stepId = randomUUID(),
        attemptId = randomUUID();
      const origin = signature(),
        destination =
          evm && (kind === "success" || kind === "destination_refund")
            ? "0x" + randomBytes(32).toString("hex")
            : signature();
      const refund = kind !== "success",
        hash = fingerprint(quoteId);
      await db.query(
        `insert into funding_quotes(id,user_id,discovery_projection_id,selected_source_option_snapshot,destination_option_snapshot,plan_snapshot,policy_version,policy_revision,canonical_request_hash,plan_hash,consent_token_hash,expires_at)
     values ($1,$2,'test','{}','{}','{}',1,'test',$3,$3,$3,now()+interval '1 hour')`,
        [quoteId, userId, hash],
      );
      const c = await db.connect();
      try {
        await c.query("begin");
        await c.query(
          `insert into funding_operations(id,user_id,quote_id,purpose,status,progress_stage,experience_mode,plan_kind,idempotency_key,commit_request_hash,plan_hash,policy_version,policy_revision,source_snapshot,destination_target_snapshot,external_recipient_id,placement_snapshot,quote_snapshot,consent_snapshot,original_subject_lookup_hmac,subject_lookup_key_version,expires_at,support_metadata,venue_id) values
    ($1,$2,$3,$9,'in_progress','committed','inline','wallet_route',$4,$4,$4,1,'test',$5,$6,$7,'{}','{}','{}',$4,1,now()+interval '1 hour',$8,$10)`,
          [
            operationId,
            userId,
            quoteId,
            hash,
            { source },
            target,
            native ? null : recipientId,
            { routeId },
            native ? "convert_asset" : "withdrawal",
            native ? "world" : null,
          ],
        );
        await c.query(
          `insert into funding_operation_segments(id,operation_id,ordinal,provider_id,adapter_id,adapter_version,segment_kind,status,source_snapshot,destination_target_snapshot,quoted_input,quoted_expected_output,quoted_min_output,lookup_key_version,quote_expires_at,refund_location_snapshot,raw_status,support_metadata)
    values ($1,$2,0,'relay','relay',1,'same_network_swap','settling',$3,$4,$5,$6,$7,1,now()+interval '1 hour',$8,$9,$10)`,
          [
            segmentId,
            operationId,
            source,
            target,
            { asset: route.source, raw: "2200000" },
            { asset: usdc, raw: "2123134" },
            { asset: usdc, raw: "2101902" },
            source.location,
            refund ? "refund" : "success",
            {
              destinationTransactionReferenceCount: 1,
              relayTransactionReferenceFingerprints: [origin, destination].map(
                fingerprint,
              ),
            },
          ],
        );
        await c.query(
          `insert into funding_operation_steps(id,operation_id,segment_id,ordinal,step_kind,action_fingerprint,executor_id,payer_requirement,normalized_action,action_validation_result)
      values ($1,$2,$3,0,'transaction',$4,'wallet_profile_svm_v1','user','{}','{}')`,
          [stepId, operationId, segmentId, hash],
        );
        await c.query(
          `insert into funding_operation_step_attempts(id,step_id,attempt_number,canonical_action_fingerprint,executor_id)
    values ($1,$2,1,$3,'wallet_profile_svm_v1')`,
          [attemptId, stepId, hash],
        );
        await c.query(
          `insert into funding_step_receipt_observations(operation_id,step_id,attempt_id,network_id,status,action_match,canonical,evidence,first_seen_at,observed_at,finalized_at)
    values ($1,$2,$3,'solana:mainnet','finalized',true,true,$4,now(),now(),now())`,
          [operationId, stepId, attemptId, { transactionSignature: origin }],
        );
        await c.query(
          `insert into balance_reservations(user_id,operation_id,segment_id,component_id,location_id,network_id,asset_id,asset_decimals,raw_amount,mode,expires_at)
     values ($1,$2,$3,$4,$4,'solana:mainnet',$5,$6,'2200000','subtract_available',now()+interval '1 hour')`,
          [
            userId,
            operationId,
            segmentId,
            hash,
            route.source.assetId,
            route.source.decimals,
          ],
        );
        await c.query("commit");
      } finally {
        c.release(true);
      }
      const now = new Date(),
        credit =
          refund && kind !== "destination_refund" ? controller : recipient;
      const run = (inputSig: string, toAddress: string) =>
        reconcileRelayDestinationReceipts(
          db,
          {
            operationId,
            segmentId,
            refund,
            sourceHashes: [inputSig],
            transactionHashes: [destination],
            now,
            referenceCodec: { fingerprint },
            withdrawalCodec: { fingerprint },
          },
          async ({ asset }) =>
            asset.assetId ===
            (kind === "destination_refund"
              ? route.solanaDirectDestination?.destinationRefundCurrency
              : kind === "refund"
                ? route.source.assetId
                : refund
                  ? USDC
                  : usdc.assetId)
              ? [
                  {
                    asset,
                    networkId: asset.networkId,
                    sourceAddress: address(),
                    destinationAddress: toAddress,
                    transactionHash: destination,
                    rawAmount: kind === "refund" ? "2200000" : "2123134",
                    eventIndex: "outer:0",
                    ledgerHeight: "1000",
                    blockHash: address(),
                    observedAt: now,
                  },
                ]
              : [],
        );
      const classify = async (hash: string) => {
        const events = await classifyOwnedRouteCanonicalDestinationEvents(db, {
          userId,
          referenceCodec: { fingerprint },
          events: [
            {
              asset:
                kind === "refund"
                  ? route.source
                  : { networkId: "solana:mainnet", assetId: USDC, decimals: 6 },
              networkId: "solana:mainnet",
              transactionHash: hash,
              destinationAddress: controller,
              sourceAddress: null,
              rawAmount: "2123134",
              eventIndex: "outer:0",
              observedAt: now,
              ledgerHeight: "1000",
              blockHash: address(),
            },
          ],
        });
        return Array.from(events.values())[0];
      };
      if (!evm || kind === "refund" || kind === "partial") {
        assert.deepEqual(await classify(destination), {
          kind: "recovery_required",
          reason: "internal_owned_route_destination_suppressed",
        });
        await db.query(
          "update funding_operation_segments set support_metadata='{}',raw_status='pending' where id=$1",
          [segmentId],
        );
        assert.deepEqual(await classify(destination), {
          kind: "recovery_required",
          reason: "owned_route_destination_correlation_pending",
        });
        await db.query(
          "update funding_operation_segments set support_metadata=$2,raw_status=$3 where id=$1",
          [
            segmentId,
            {
              relayTransactionReferenceFingerprints: [origin, destination].map(
                fingerprint,
              ),
              destinationTransactionReferenceCount: 1,
            },
            refund ? "refund" : "success",
          ],
        );
        assert.deepEqual(await classify(signature()), { kind: "external" });
      }
      const read = async () =>
        (
          await db.query(
            "select kind,metadata from funding_observations where operation_id=$1",
            [operationId],
          )
        ).rows;
      await run(signature(), credit);
      await run(origin, address());
      assert.deepEqual(await read(), []);
      await run(origin, credit);
      await run(origin, credit);
      const saved = await read();
      assert.equal(saved.length, 1);
      assert.equal(
        saved[0]?.kind,
        refund ? "refund_credit" : "destination_credit",
      );
      assert.equal(
        saved[0]?.metadata.partialRefund,
        kind === "partial" || kind === "destination_refund",
      );
    }
  }
});
