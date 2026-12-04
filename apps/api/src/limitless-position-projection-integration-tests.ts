// @integration
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createIntegrationTestPool } from "./test-database-target.js";
import {
  projectLimitlessPositionForOrder,
  refreshLimitlessRedeemedPosition,
  runLimitlessPositionProjectionBatch,
} from "./services/limitless-position-projection.js";
import {
  enqueueLimitlessPositionProjection,
  wakeLimitlessPositionProjection,
} from "./repos/limitless-position-projection-repo.js";
import {
  fetchPositionsForUserWallet,
  syncWalletPositionsFromTokenBalances,
} from "./repos/positions-repo.js";
import { applyOptimisticPositionTradeOnce } from "./services/positions-optimistic.js";
import { buildLimitlessClobSubmissionContext } from "./services/limitless-clob-evidence-identity.js";
import {
  expireStaleLimitlessFokOrders,
  findLimitlessHistoryMatch,
  storeOrder,
  updateOrderFromHistory,
} from "./repos/orders-repo.js";
import { resolveLimitlessSellHistoryAlias } from "./services/limitless-history.js";

const pool = await createIntegrationTestPool({ max: 3 });
const userId = randomUUID();
const wallet = `0x${userId.replaceAll("-", "")}${"a".repeat(8)}`;
const tokenRaw = BigInt("0x" + userId.replaceAll("-", "")).toString();
const token = `limitless:${tokenRaw}`;
const market = `limitless:position-projection-${userId}`;
const hash = `0x${"b".repeat(64)}`;
const buy = randomUUID();
const sell = randomUUID();
const insertOrder = (id: string, side: "BUY" | "SELL", status = "filled") => {
  const order = {
    salt: String(BigInt("0x" + id.replaceAll("-", ""))),
    maker: wallet,
    signer: wallet,
    taker: `0x${"0".repeat(40)}`,
    tokenId: tokenRaw,
    makerAmount: side === "BUY" ? "9000000" : "100000000",
    takerAmount: "1",
    expiration: "0",
    nonce: "0",
    feeRateBps: "0",
    side: side === "BUY" ? "0" : "1",
    signatureType: "0",
  };
  const payload = {
    order,
    _hunchLimitlessClob: buildLimitlessClobSubmissionContext(
      `0x${"c".repeat(40)}`,
      order,
    ),
  };
  return pool.query(
    `insert into orders (id,user_id,venue,venue_order_id,token_id,wallet_address,
       side,order_type,price,size,status,order_hash,posted_at,order_payload)
     values ($1,$2,'limitless',$3,$4,$5,$6,'FOK',0.09,100,$7,$8,now(),$9::jsonb)`,
    [
      id,
      userId,
      `fixture-${id}`,
      token,
      wallet,
      side,
      status,
      hash,
      JSON.stringify(payload),
    ],
  );
};

async function openPositions() {
  return fetchPositionsForUserWallet(pool, {
    userId,
    walletAddresses: [wallet],
    venue: "limitless",
    minSize: 0.01,
  });
}

try {
  await pool.query(
    "insert into users (id,email,is_active,is_verified) values ($1,$2,true,true)",
    [userId, `position-projection-${userId}@example.com`],
  );
  await pool.query(
    `insert into user_wallets (user_id,wallet_type,wallet_address,is_verified)
     values ($1,'ethereum',$2,true)`,
    [userId, wallet],
  );
  await pool.query(
    `insert into unified_events(id,venue,venue_event_id,title,status)
      values($1,'limitless',$1,'Limitless projection fixture','ACTIVE')`,
    [market],
  );
  await pool.query(
    `insert into unified_markets(id,venue,venue_market_id,event_id,title,status,market_type,outcomes)
      values($1,'limitless',$1,$1,'Limitless projection fixture','ACTIVE','binary','["YES","NO"]')`,
    [market],
  );
  await pool.query(
    "insert into unified_tokens(token_id,venue,market_id,side) values($1,'limitless',$2,'YES')",
    [token, market],
  );
  await insertOrder(buy, "BUY");
  const balance = {
    balance: 100_000_000n,
    block: 100,
    fill: 100_000_000n,
    price: 0.09,
  };
  const readBuy = async (input: {
    wallet: string;
    token: string;
    side: string;
  }) => {
    assert.deepEqual(
      [input.wallet, input.token, input.side],
      [wallet, tokenRaw, "BUY"],
    );
    return balance;
  };
  assert.deepEqual(
    await projectLimitlessPositionForOrder(pool, buy, readBuy, {
      dryRun: true,
    }),
    { status: "dry_run", shares: 100 },
  );
  assert.equal((await openPositions()).length, 0);
  await enqueueLimitlessPositionProjection(pool, buy);
  await enqueueLimitlessPositionProjection(pool, buy);
  const optimistic = {
    orderId: buy,
    userId,
    walletAddress: wallet,
    venue: "limitless",
    tokenId: token,
    side: "BUY",
    shares: 100,
    notionalUsd: 9,
  } as const;
  assert.equal(
    (await applyOptimisticPositionTradeOnce(pool, optimistic)).reason,
    "position_delta_needs_wallet_sync",
  );
  assert.deepEqual(
    await runLimitlessPositionProjectionBatch(pool, async () => {
      throw new Error("RPC down");
    }),
    { claimed: 1, applied: 0, retried: 1, skipped: 0 },
  );
  assert.equal((await openPositions()).length, 0);
  assert.deepEqual(await runLimitlessPositionProjectionBatch(pool, readBuy), {
    claimed: 0,
    applied: 0,
    retried: 0,
    skipped: 0,
  });
  await pool.query(
    "update limitless_position_projection_jobs set due_at=now() where order_id=$1",
    [buy],
  );
  assert.deepEqual(await runLimitlessPositionProjectionBatch(pool, readBuy), {
    claimed: 1,
    applied: 1,
    retried: 0,
    skipped: 0,
  });
  const [holding] = await openPositions();
  assert.equal(Number(holding?.size), 100);
  assert.equal(Number(holding?.averagePrice), 0.09);
  await pool.query(
    "update limitless_position_projection_jobs set lease_token=gen_random_uuid(),due_at=now()-interval '1 second' where order_id=$1",
    [buy],
  );
  assert.deepEqual(await projectLimitlessPositionForOrder(pool, buy, readBuy), {
    status: "applied",
    shares: 100,
  });
  assert.equal(Number((await openPositions())[0]?.size), 100);
  assert.equal(
    (await applyOptimisticPositionTradeOnce(pool, optimistic)).reason,
    "position_delta_already_applied",
  );

  // Chain has already applied a newer ordinary fill but its database effect
  // was delayed until after recovery wrote the absolute balance.
  const newer = randomUUID();
  await insertOrder(newer, "BUY");
  await pool.query(
    "update orders set order_payload=null,order_type='GTC' where id=$1",
    [newer],
  );
  await projectLimitlessPositionForOrder(pool, buy, async () => ({
    ...balance,
    block: 102,
    balance: 150_000_000n,
  }));
  assert.equal(
    (
      await applyOptimisticPositionTradeOnce(pool, {
        ...optimistic,
        orderId: newer,
        shares: 50,
      })
    ).reason,
    "position_delta_needs_wallet_sync",
  );
  assert.equal(Number((await openPositions())[0]?.size), 150);
  assert.deepEqual(
    await runLimitlessPositionProjectionBatch(
      pool,
      async () => {
        assert.fail(
          "History-only GTC has no frozen receipt; use Base without claiming proof",
        );
      },
      async () => ({ balance: 150_000_000n, block: 102 }),
    ),
    { claimed: 1, applied: 1, retried: 0, skipped: 0 },
  );
  assert.equal(Number((await openPositions())[0]?.size), 150);
  assert.deepEqual(
    (
      await pool.query(
        "select observed_block::int,due_at is not null as waiting,last_error_code from limitless_position_projection_jobs where order_id=$1",
        [newer],
      )
    ).rows[0],
    { observed_block: 102, waiting: true, last_error_code: "balance_only" },
  );
  assert.equal(
    (
      await pool.query(
        "select order_payload ? '_hunchPositionDeltaAppliedAt' as completed from orders where id=$1",
        [newer],
      )
    ).rows[0]?.completed,
    null,
  );
  assert.deepEqual(await projectLimitlessPositionForOrder(pool, buy, readBuy), {
    status: "retry",
    reason: "rpc_head_lagging",
  });

  assert.deepEqual(
    await projectLimitlessPositionForOrder(pool, buy, async () => {
      await pool.query(
        "update positions set size=80 where user_id=$1 and token_id=$2",
        [userId, token],
      );
      return balance;
    }),
    { status: "retry" },
  );
  assert.equal(Number((await openPositions())[0]?.size), 80);
  await insertOrder(sell, "SELL", "submitted");
  let reads = 0;
  const readSell = async () => {
    reads++;
    return { balance: 0n, block: 104, fill: 80_000_000n };
  };
  assert.deepEqual(
    await projectLimitlessPositionForOrder(pool, sell, readSell),
    { status: "retry" },
  );
  assert.equal(reads, 0);
  await pool.query("update orders set status='filled' where id=$1", [sell]);
  await pool.query(
    `insert into positions(user_id,wallet_address,venue,position_scope,token_id,side,size)
       values ($1,$2,'limitless','own',$3,'LONG',50)`,
    [userId, "0x" + wallet.slice(2).toUpperCase(), token],
  );
  assert.deepEqual(
    await projectLimitlessPositionForOrder(pool, sell, readSell),
    { status: "applied", shares: 0 },
  );
  assert.equal((await openPositions()).length, 0);
  // A slow generic wallet sync (even one that sampled Base before the SELL)
  // is not allowed to restore a stale positive holding.
  assert.equal(
    (
      await syncWalletPositionsFromTokenBalances(pool, {
        userId,
        walletAddress: wallet,
        venue: "limitless",
        tokenBalances: [{ tokenId: token, size: "80" }],
        flattenMissingTokenIds: [token],
      })
    ).upsertedPositions,
    0,
  );
  assert.equal((await openPositions()).length, 0);
  assert.equal(
    (
      await pool.query(
        "select due_at is not null as woke from limitless_position_projection_jobs where order_id=$1",
        [sell],
      )
    ).rows[0]?.woke,
    true,
  );
  assert.equal(
    (
      await pool.query(
        "select side from positions where user_id=$1 and token_id=$2",
        [userId, token],
      )
    ).rows[0]?.side,
    "FLAT",
  );
  // A new wake during an active exact observation is retained. It must not
  // be cleared by the worker that sampled an older chain head.
  await pool.query(
    "update limitless_position_projection_jobs set due_at=null where order_id=$1",
    [newer],
  );
  assert.deepEqual(
    await runLimitlessPositionProjectionBatch(pool, async () => {
      await wakeLimitlessPositionProjection(pool, [sell]);
      return { balance: 80_000_000n, block: 106, fill: 80_000_000n };
    }),
    { claimed: 1, applied: 1, retried: 0, skipped: 0 },
  );
  assert.equal(
    (
      await pool.query(
        "select due_at <= now() as due from limitless_position_projection_jobs where order_id=$1",
        [sell],
      )
    ).rows[0]?.due,
    true,
  );
  assert.equal((await openPositions())[0]?.size, 80);

  assert.deepEqual(
    await runLimitlessPositionProjectionBatch(pool, async () => {
      // Receipt-block lookup and the owner position are refreshed during a
      // paused older sample, not deferred to the job currently holding a lease.
      await assert.rejects(
        refreshLimitlessRedeemedPosition(
          pool,
          {
            userId,
            walletAddress: wallet,
            tokenId: token,
            receiptBlock: 108,
          },
          async () => ({ balance: 0n, block: 107 }),
        ),
        /balance is unavailable/,
      );
      await refreshLimitlessRedeemedPosition(
        pool,
        {
          userId,
          walletAddress: wallet,
          tokenId: token,
          receiptBlock: 108,
        },
        async () => ({ balance: 0n, block: 108 }),
      );
      assert.equal(
        (await openPositions()).length,
        0,
        "REDEEM sees the synchronous update",
      );
      return { balance: 80_000_000n, block: 107, fill: 80_000_000n };
    }),
    { claimed: 1, applied: 0, retried: 1, skipped: 0 },
  );
  assert.equal((await openPositions()).length, 0);
  const providerOrderId = randomUUID();
  const legacyHash = `0x${"d".repeat(64)}`;
  const alreadySeen = randomUUID();
  await pool.query(
    `insert into orders (id,user_id,venue,venue_order_id,token_id,wallet_address,side,order_type,status,posted_at,order_payload)
       values ($1,$2,'limitless',$3,null,$4,null,'GTC','pending',now()-interval '3 minutes','{"from":"user-orders"}')`,
    [alreadySeen, userId, providerOrderId, wallet],
  );
  const legacyOrder = {
    salt: "9475163",
    maker: wallet,
    signer: wallet,
    taker: `0x${"0".repeat(40)}`,
    tokenId: tokenRaw,
    makerAmount: "8430000",
    takerAmount: "1",
    expiration: "0",
    nonce: "0",
    feeRateBps: "300",
    side: "1",
    signatureType: "0",
  };
  const owned = await storeOrder(pool, {
    userId,
    walletAddress: wallet,
    venue: "limitless",
    venueOrderId: providerOrderId,
    tokenId: token,
    side: "SELL",
    orderType: "FOK",
    price: null,
    size: 8.43,
    status: "submitted",
    rawError: null,
    errorMessage: null,
    observeLimitlessDelayedSell: true,
    orderPayload: {
      order: legacyOrder,
      marketSlug: "minnesota-wild",
      ownerId: 7,
      clientOrderId: "original-sell",
      _hunchUpstream: {
        order: { id: providerOrderId },
        execution: { settlementStatus: "DELAYED", matched: false },
      },
    },
    limitlessClobSubmissionContext: buildLimitlessClobSubmissionContext(
      `0x${"c".repeat(40)}`,
      legacyOrder,
    ),
  });
  assert.equal(owned.order.id, alreadySeen);
  assert.equal(
    await expireStaleLimitlessFokOrders(pool, {
      userId,
      walletAddress: wallet,
      marketSlug: "minnesota-wild",
      activeVenueOrderIds: [],
    }),
    0,
    "an accepted DELAYED order with an active job is not expired by open-order absence",
  );
  const readStoredSell = async () =>
    (
      await pool.query(
        "select status,filled_size::text,order_hash from orders where id=$1",
        [owned.order.id],
      )
    ).rows[0];
  let historyHasLocator = true;
  const locate: NonNullable<
    Parameters<typeof runLimitlessPositionProjectionBatch>[3]
  >["readHashes"] = async (scope) => {
    assert.equal(scope.providerOrderId, providerOrderId);
    assert.equal(scope.clientOrderId, "original-sell");
    assert.equal(scope.ownerId, 7);
    assert.equal(scope.tokenId, token);
    return historyHasLocator ? [legacyHash] : [];
  };
  const sellProof = {
    balance: 0n,
    block: 110,
    fill: 8_430_000n,
    txHash: legacyHash,
    filledAt: new Date(),
    price: 0.09,
  };
  const step = (partial: boolean) =>
    runLimitlessPositionProjectionBatch(
      pool,
      async (scope) => {
        assert.equal(scope.requireSafeReceipt, true);
        assert.ok(scope.hashes.includes(legacyHash));
        return partial ? { ...sellProof, fill: 1n } : sellProof;
      },
      undefined,
      { readHashes: locate },
    );
  await pool.query(
    "update limitless_position_projection_jobs set due_at=null where order_id<>$1 and order_id=any($2::uuid[])",
    [owned.order.id, [buy, sell]],
  );
  assert.equal((await step(true)).retried, 1);
  assert.equal((await readStoredSell()).status, "pending");
  historyHasLocator = false;
  await wakeLimitlessPositionProjection(pool, [owned.order.id]);
  assert.equal((await step(false)).applied, 1);
  assert.deepEqual(await readStoredSell(), {
    status: "filled",
    filled_size: "8.43",
    order_hash: legacyHash,
  });
  assert.equal((await step(false)).claimed, 0, "don't replay a settled sell");
  const lateHistory = {
    userId,
    walletAddress: wallet,
    tokenId: token,
    orderHash: legacyHash.toUpperCase(),
    side: "SELL" as const,
    orderType: "FOK" as const,
    postedAt: new Date(),
  };
  const noDuplicate = await resolveLimitlessSellHistoryAlias(
    pool,
    lateHistory,
    {
      ...lateHistory,
      venue: "limitless",
      venueOrderId: `history:${legacyHash}`,
      status: "filled",
      price: 0.09,
      size: 8.43,
      errorMessage: null,
      rawError: null,
    },
  );
  assert.equal(noDuplicate.stored, null);
  assert.equal(noDuplicate.match?.id, owned.order.id);
  assert.equal(
    await findLimitlessHistoryMatch(pool, {
      ...lateHistory,
      venueOrderId: randomUUID(),
      exactOnly: true,
    }),
    null,
  );
  await updateOrderFromHistory(pool, {
    id: owned.order.id,
    status: "filled",
    size: 9,
    price: 0.13,
    lastUpdate: new Date(),
    filledAt: new Date(),
    orderHash: legacyHash,
  });
  assert.equal(
    (await readStoredSell()).filled_size,
    "8.43",
    "later history cannot overwrite the exact receipt",
  );
  // Real history arrives during the final observation, with no price or size.
  await pool.query(
    "update orders set status='pending',order_hash=null,filled_size=0,average_fill_price=null,order_payload=order_payload - '_hunchLimitlessReceiptLocatorHashes' - '_hunchLimitlessLegacySellReceipt' where id=$1",
    [owned.order.id],
  );
  await pool.query(
    "update limitless_position_projection_jobs set attempts=6,due_at=now() where order_id=$1",
    [owned.order.id],
  );
  const concurrent = await runLimitlessPositionProjectionBatch(
    pool,
    async () => "retry",
    undefined,
    {
      readHashes: async () => {
        await updateOrderFromHistory(pool, {
          id: owned.order.id,
          status: "filled",
          price: null,
          size: null,
          filledAt: null,
          lastUpdate: new Date(),
          orderHash: legacyHash,
          orderPayload: {
            orderId: providerOrderId,
            clientOrderId: "original-sell",
          },
        });
        await wakeLimitlessPositionProjection(pool, [owned.order.id], {
          historyEvidence: true,
        });
        return [];
      },
    },
  );
  assert.equal(concurrent.skipped, 1);
  const {
    rows: [job],
  } = await pool.query(
    "select due_at<=now() as due from limitless_position_projection_jobs where order_id=$1",
    [owned.order.id],
  );
  assert.equal(
    job.due,
    true,
    "new history wins over parking the previous lease",
  );
  assert.equal(
    (await step(false)).applied,
    1,
    "the next lease repairs a history-first fill without size",
  );
  assert.equal((await readStoredSell()).filled_size, "8.43");
  assert.equal(
    (
      await findLimitlessHistoryMatch(pool, {
        ...lateHistory,
        venueOrderId: providerOrderId,
        clientOrderId: "original-sell",
      })
    )?.id,
    owned.order.id,
  );
  assert.deepEqual(
    await projectLimitlessPositionForOrder(pool, buy, async () => {
      await pool.query(
        "update user_wallets set is_verified=false where user_id=$1",
        [userId],
      );
      return balance;
    }),
    { status: "skipped", reason: "ownership" },
  );
  assert.equal((await openPositions()).length, 0);
  console.log(
    "ok - bounded durable Limitless repair, RPC retry, absolute balance, replay, concurrent write, zero SELL, exact ownership",
  );
} finally {
  await pool.query("delete from users where id=$1", [userId]);
  await pool.query("delete from unified_tokens where market_id=$1", [market]);
  await pool.query("delete from unified_markets where id=$1", [market]);
  await pool.query("delete from unified_events where id=$1", [market]);
  await pool.end();
}
