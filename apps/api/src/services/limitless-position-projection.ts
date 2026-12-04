import type { Pool } from "@hunch/infra";
import { Interface } from "ethers";
import { normalizeLimitlessRawTokenId } from "../lib/limitless-token.js";
import { isRecord } from "../lib/type-guards.js";
import {
  markOrderPositionDeltaApplied,
  retainLimitlessFeeReceiptLocators,
  updateOrderFromHistory,
} from "../repos/orders-repo.js";
import {
  advanceLimitlessPositionWatermark,
  enqueueLimitlessPositionProjection,
  listLimitlessProjectionScopes,
} from "../repos/limitless-position-projection-repo.js";
import { withPositionMutationLock } from "../repos/positions-repo.js";
import { createEvmRpcProvider } from "./rpc-client-factory.js";
import { reconcileExactPositionBalanceInTransaction } from "./positions-optimistic.js";
import { recomputePositionMetricsForWalletInTx } from "./positions-metrics.js";
import {
  limitlessClobFrozenContext,
  limitlessClobSubmittedOrder,
  limitlessClobSubmittedPayloads,
  normalizeLimitlessReceiptLocatorHashes,
  readLimitlessHistoryTxHashes,
  readRetainedLimitlessClobSubmission,
  type RetainedLimitlessClobSubmission,
} from "./limitless-clob-evidence-identity.js";
import { readExactLimitlessExchangeFill } from "./limitless-collateral-history-proof.js";
import {
  readCanonicalRecentBuyReceipt,
  readCopyExecutionReceipt,
} from "./verified-buy-evm-receipt.js";
import {
  canonicalLimitlessTransactionHash,
  isLimitlessPendingOrderStatus,
  isLimitlessTerminalRejectedStatus,
  parseLimitlessOrderResult,
} from "./limitless-order-result.js";
import { buildOrderNotification } from "./notifications.js";

const abi = new Interface([
  "function balanceOf(address owner, uint256 tokenId) view returns (uint256)",
  "event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)",
  "event TransferBatch(address indexed operator,address indexed from,address indexed to,uint256[] ids,uint256[] values)",
]);

export type LimitlessProjectionEvidence = {
  userId: string;
  wallet: string;
  token: string;
  hashes: string[];
  side: "BUY" | "SELL";
  frozen: RetainedLimitlessClobSubmission;
  requireSafeReceipt?: boolean;
};

export type ReadLimitlessPositionEvidence = (
  input: LimitlessProjectionEvidence,
) => Promise<
  | {
      balance: bigint;
      block: number;
      fill: bigint;
      price?: number;
      txHash?: string;
      filledAt?: Date;
    }
  | "retry"
  | "inconsistent"
>;

type BalanceProvider = Pick<
  ReturnType<typeof createEvmRpcProvider>,
  "getBlock" | "call"
>;
type BalanceSnapshot = { balance: bigint; block: number };
type ReadLimitlessPositionBalance = (
  wallet: string,
  token: string,
) => Promise<BalanceSnapshot | null>;

async function readCanonicalBalanceAt(
  provider: BalanceProvider,
  contract: string,
  wallet: string,
  token: string,
  head: { hash: string | null; number: number },
  beforeRead = () => {},
): Promise<BalanceSnapshot | null> {
  if (!head.hash || !Number.isSafeInteger(head.number) || head.number < 0)
    return null;
  beforeRead();
  const response = await provider.call({
    to: contract,
    data: abi.encodeFunctionData("balanceOf", [wallet, token]),
    blockTag: head.number,
  });
  beforeRead();
  const canonicalHead = await provider.getBlock(head.number);
  if (canonicalHead?.hash !== head.hash) return null;
  return {
    balance: abi.decodeFunctionResult("balanceOf", response)[0] as bigint,
    block: head.number,
  };
}

export function createLimitlessPositionBalanceReader(
  input: { rpcUrl: string; contract: string; timeoutMs: number },
  provider: BalanceProvider = createEvmRpcProvider(
    input.rpcUrl,
    8453,
    undefined,
    {
      timeoutMs: input.timeoutMs,
      disableReadCache: true,
    },
  ),
): ReadLimitlessPositionBalance {
  return async (wallet, token) => {
    const head = await provider.getBlock("latest");
    return head
      ? readCanonicalBalanceAt(provider, input.contract, wallet, token, head)
      : null;
  };
}

/** Reads only successful Base receipts and the current balance on that ledger. */
export function createLimitlessPositionEvidenceReader(
  input: { rpcUrl: string; contract: string; timeoutMs: number },
  provider: Pick<
    ReturnType<typeof createEvmRpcProvider>,
    "getTransactionReceipt" | "getBlock" | "call"
  > = createEvmRpcProvider(input.rpcUrl, 8453, undefined, {
    timeoutMs: input.timeoutMs,
    disableReadCache: true,
  }),
): ReadLimitlessPositionEvidence {
  return async ({
    wallet,
    token,
    hashes,
    side,
    frozen,
    requireSafeReceipt,
  }) => {
    // A bounded read budget per job. A missing/orphaned receipt is not
    // evidence of failure; later locators can still prove the exact order.
    let remainingReads = 12;
    const countRead = () => {
      if (remainingReads-- <= 0)
        throw new Error("Limitless projection read budget exhausted");
    };
    let unsettled = false;
    for (const hash of hashes.slice(0, 3)) {
      if (remainingReads < 6) break;
      const observed = await (
        requireSafeReceipt
          ? readCopyExecutionReceipt(provider, hash, countRead)
          : readCanonicalRecentBuyReceipt(provider, hash, countRead)
      ).catch(() => null);
      if (!observed) {
        unsettled = true;
        continue;
      }
      if ("safe" in observed && !observed.safe) {
        unsettled = true;
        continue;
      }
      if (observed.receipt.status !== 1) continue;
      const exchangeFill = readExactLimitlessExchangeFill(
        observed.receipt.logs,
        frozen,
        side,
      );
      if (!exchangeFill) continue;
      let net = 0n;
      for (const log of observed.receipt.logs) {
        if (log.address.toLowerCase() !== input.contract.toLowerCase())
          continue;
        let event;
        try {
          event = abi.parseLog(log);
        } catch {
          continue;
        }
        if (!event || !["TransferSingle", "TransferBatch"].includes(event.name))
          continue;
        const direction =
          (String(event.args[2]).toLowerCase() === wallet ? 1n : 0n) -
          (String(event.args[1]).toLowerCase() === wallet ? 1n : 0n);
        if (direction === 0n) continue;
        const ids: readonly bigint[] =
          event.name === "TransferSingle" ? [event.args[3]] : event.args[3];
        const values: readonly bigint[] =
          event.name === "TransferSingle" ? [event.args[4]] : event.args[4];
        for (let i = 0; i < ids.length; i++)
          if (String(ids[i]) === token) net += direction * (values[i] ?? 0n);
      }
      const fill = side === "BUY" ? net : -net;
      if (fill <= 0n || fill > BigInt(exchangeFill.shares)) continue;
      // Positions, unlike settlement, may reflect the current canonical head.
      // Verify the same head again after balanceOf so a reorg can't mix chains.
      if (!("head" in observed)) countRead();
      const head =
        "head" in observed ? observed.head : await provider.getBlock("latest");
      if (!head || head.number < observed.canonicalBlock.number) return "retry";
      const snapshot = await readCanonicalBalanceAt(
        provider,
        input.contract,
        wallet,
        token,
        head,
        countRead,
      );
      if (!snapshot) return "retry";
      return {
        ...snapshot,
        fill,
        price: exchangeFill.usd / exchangeFill.shares,
        txHash: hash,
        filledAt: new Date(observed.timestamp),
      };
    }
    return unsettled ? "retry" : "inconsistent";
  };
}

type Source = {
  user_id: string;
  wallet: string;
  token_id: string;
  order_hash: string | null;
  status: string;
  venue_order_id: string;
  order_type: string | null;
  incomplete_fill: boolean;
  posted_at: Date;
  side: "BUY" | "SELL";
  order_payload: unknown;
  position_version: string | null;
};

function loadSource(db: Pick<Pool, "query">, orderId: string) {
  return db
    .query<Source>(
      `select src.user_id, lower(src.wallet_address) as wallet, src.token_id,
       src.order_hash, src.status, src.side, src.venue_order_id,src.order_type,src.posted_at,
       (coalesce(src.filled_size,0)<=0 or coalesce(src.average_fill_price,0)<=0) as incomplete_fill,
       src.order_payload,
       current_position.version_text as position_version
     from orders src
     left join lateral (
       select string_agg(concat_ws(':',p.id,p.updated_at,p.size,p.side),',' order by p.id) as version_text
       from positions p
       where p.user_id=src.user_id and p.venue='limitless' and p.position_scope='own'
         and lower(p.wallet_address)=lower(src.wallet_address)
         and p.token_id=src.token_id and p.position_contract=''
     ) current_position on true
     where src.id=$1 and src.venue='limitless'
       and src.side in ('BUY','SELL')
       and src.wallet_address ~* '^0x[0-9a-f]{40}$'
       and exists (
         select 1 from user_wallets uw where uw.user_id=src.user_id
           and uw.wallet_type='ethereum' and uw.wallet_address_norm=lower(src.wallet_address)
           and (uw.is_verified or uw.is_internal_wallet)
       )
       and exists (
         select 1 from users u where u.id=src.user_id and u.is_active
           and u.financial_deactivated_at is null
       )`,
      [orderId],
    )
    .then((r) => r.rows[0]);
}

type ProjectionResult =
  | { status: "applied" | "dry_run"; shares: number }
  | { status: "retry" | "skipped" | "lease_lost"; reason?: string };

async function lockLimitlessPositionOwner(
  client: Pick<Pool, "query">,
  userId: string,
  wallet: string,
): Promise<boolean> {
  const owner = await client.query(
    `select uw.id from user_wallets uw join users u on u.id=uw.user_id
      where uw.user_id=$1 and uw.wallet_type='ethereum' and uw.wallet_address_norm=$2
        and (uw.is_verified or uw.is_internal_wallet) and u.is_active
        and u.financial_deactivated_at is null for share of u,uw`,
    [userId, wallet],
  );
  return (owner.rowCount ?? 0) > 0;
}

/** Called only after the redemption receipt and payout are proven. Do not
 * wait for the BUY/SELL queue to satisfy the synchronous REDEEM postcondition. */
export async function refreshLimitlessRedeemedPosition(
  pool: Pool,
  input: {
    userId: string;
    walletAddress: string;
    tokenId: string;
    receiptBlock: number;
  },
  readBalance: ReadLimitlessPositionBalance,
): Promise<void> {
  const token = normalizeLimitlessRawTokenId(input.tokenId);
  const wallet = input.walletAddress.toLowerCase();
  if (
    !token ||
    !Number.isSafeInteger(input.receiptBlock) ||
    input.receiptBlock < 0
  )
    throw new Error("Limitless redemption scope is unavailable");
  const tokenId = `limitless:${token}`;
  const snapshot = await readBalance(wallet, token);
  if (
    !snapshot ||
    snapshot.block < input.receiptBlock ||
    snapshot.balance < 0n ||
    snapshot.balance > BigInt(Number.MAX_SAFE_INTEGER)
  )
    throw new Error("Limitless redemption balance is unavailable");
  await withPositionMutationLock(
    pool,
    { userId: input.userId, venue: "limitless" },
    async (client) => {
      if (!(await lockLimitlessPositionOwner(client, input.userId, wallet)))
        throw new Error("Limitless redemption wallet is unavailable");
      const [previous] = await listLimitlessProjectionScopes(client, {
        userId: input.userId,
        wallet,
        tokenIds: [tokenId],
      });
      if (previous && Number(previous.observed_block) > snapshot.block)
        throw new Error("Limitless redemption snapshot was superseded");
      await reconcileExactPositionBalanceInTransaction(client, {
        userId: input.userId,
        walletAddress: wallet,
        tokenId,
        venue: "limitless",
        size: Number(snapshot.balance) / 1_000_000,
      });
      await advanceLimitlessPositionWatermark(client, {
        userId: input.userId,
        wallet,
        tokenId,
        block: snapshot.block,
      });
    },
  );
}

function isFilledStatus(status: string) {
  return status === "filled" || status === "matched";
}

function projectionHashes(source: Source) {
  return normalizeLimitlessReceiptLocatorHashes([
    source.order_hash,
    ...readLimitlessHistoryTxHashes(source.order_payload).reverse(),
  ]);
}

type DelayedSellScope = {
  ownerId: number;
  clientOrderId: string;
  providerOrderId: string;
  postedAt: Date;
  marketSlug: string;
  tokenId: string;
  side: "SELL";
  ackTxHash: string | null;
};
type ReadDelayedSellHashes = (
  scope: DelayedSellScope,
) => Promise<readonly string[]>;
type DelayedSellObserver = {
  readHashes: ReadDelayedSellHashes;
  notifyFill?: (
    notification: ReturnType<typeof buildOrderNotification>,
  ) => void;
};
const DELAYED_SELL_FAST_ATTEMPTS = 7;

function delayedSellScope(
  source: Source,
  frozen: RetainedLimitlessClobSubmission | null,
): DelayedSellScope | null {
  if (
    (!isLimitlessPendingOrderStatus(source.status) &&
      source.status !== "expired" &&
      !(isFilledStatus(source.status) && source.incomplete_fill)) ||
    source.side !== "SELL" ||
    source.order_type !== "FOK" ||
    !frozen ||
    frozen.context.collateralFeeModule ||
    frozen.order.takerAmount !== "1" ||
    !isRecord(source.order_payload) ||
    !/^[\w-]{1,256}$/.test(source.venue_order_id)
  )
    return null;
  const submitted = limitlessClobSubmittedPayloads(source.order_payload).find(
    (record) => isRecord(record._hunchUpstream),
  );
  if (
    !submitted ||
    typeof submitted.ownerId !== "number" ||
    !Number.isSafeInteger(submitted.ownerId) ||
    submitted.ownerId <= 0 ||
    typeof submitted.marketSlug !== "string" ||
    !submitted.marketSlug ||
    typeof submitted.clientOrderId !== "string" ||
    !submitted.clientOrderId
  )
    return null;
  const ack = parseLimitlessOrderResult(submitted._hunchUpstream);
  if (
    ack.settlementStatus !== "delayed" ||
    ack.venueOrderId !== source.venue_order_id ||
    ack.hasConflictingMatch ||
    ack.explicitNoFill ||
    isLimitlessTerminalRejectedStatus(ack.status)
  )
    return null;
  return {
    ownerId: submitted.ownerId,
    clientOrderId: submitted.clientOrderId,
    providerOrderId: source.venue_order_id,
    postedAt: source.posted_at,
    marketSlug: submitted.marketSlug,
    tokenId: source.token_id,
    side: "SELL",
    ackTxHash: canonicalLimitlessTransactionHash(ack.txHash),
  };
}

/** The manual path requires exact receipt proof. Automatic holdings refresh
 * can still project Base custody without classifying any order as executed. */
export async function projectLimitlessPositionForOrder(
  pool: Pool,
  orderId: string,
  readEvidence: ReadLimitlessPositionEvidence,
  options: {
    dryRun?: boolean;
    leaseToken?: string;
    expectedUserId?: string;
    expectedShares?: number;
    readBalance?: ReadLimitlessPositionBalance;
    delayedSellObserver?: DelayedSellObserver;
    attempt?: number;
    wakeGeneration?: string;
  } = {},
): Promise<ProjectionResult> {
  const source = await loadSource(pool, orderId);
  if (
    !source ||
    (options.expectedUserId && source.user_id !== options.expectedUserId)
  )
    return { status: "skipped", reason: "ownership" };
  const token = normalizeLimitlessRawTokenId(source.token_id);
  if (!token || source.token_id !== `limitless:${token}`)
    return { status: "skipped" };
  const payload = source.order_payload;
  const frozen = isRecord(payload)
    ? readRetainedLimitlessClobSubmission(
        {
          order: limitlessClobSubmittedOrder(payload),
          context: limitlessClobFrozenContext(payload),
        },
        { walletAddress: source.wallet, tokenId: token, side: source.side },
      )
    : null;
  const pendingSell =
    options.leaseToken && options.delayedSellObserver
      ? delayedSellScope(source, frozen)
      : null;
  if (!isFilledStatus(source.status) && !pendingSell)
    return {
      status: [
        "no_fill",
        "failed",
        "cancelled",
        "canceled",
        "expired",
        "rejected",
        "unmatched",
      ].includes(source.status)
        ? "skipped"
        : "retry",
    };
  const existingHashes = projectionHashes(source);
  const discovered = pendingSell
    ? await options.delayedSellObserver!.readHashes(pendingSell).catch(() => [])
    : [];
  const hashes = normalizeLimitlessReceiptLocatorHashes([
    ...existingHashes,
    pendingSell?.ackTxHash,
    ...discovered,
  ]);
  // The persisted primary hash always gets a chance; rotate bounded windows
  // of additional history locators across leased attempts.
  const [primary, ...otherHashes] = hashes;
  const offset =
    otherHashes.length && options.attempt
      ? ((options.attempt - 1) * 2) % otherHashes.length
      : 0;
  const evidence =
    frozen && primary
      ? await readEvidence({
          userId: source.user_id,
          wallet: source.wallet,
          token,
          side: source.side,
          frozen,
          ...(pendingSell ? { requireSafeReceipt: true } : {}),
          hashes: [
            primary,
            ...otherHashes.slice(offset),
            ...otherHashes.slice(0, offset),
          ],
        }).catch((error: unknown) => {
          if (!pendingSell) throw error;
          return "retry" as const;
        })
      : "retry";
  const exact =
    typeof evidence !== "string" && evidence.fill > 0n ? evidence : null;
  const recoveredSell =
    pendingSell &&
    exact?.fill === BigInt(frozen!.order.makerAmount) &&
    exact.txHash &&
    hashes.includes(exact.txHash) &&
    exact.filledAt &&
    Number.isFinite(exact.filledAt.getTime()) &&
    exact.price != null &&
    Number.isFinite(exact.price) &&
    exact.price > 0 &&
    exact.price <= 1
      ? {
          txHash: exact.txHash,
          filledAt: exact.filledAt,
          price: exact.price,
          shares: Number(exact.fill) / 1_000_000,
        }
      : null;
  if (pendingSell && !recoveredSell) {
    if (discovered.some((hash) => !existingHashes.includes(hash)))
      await retainLimitlessFeeReceiptLocators(pool, {
        orderId,
        userId: source.user_id,
        venueOrderId: pendingSell.providerOrderId,
        hashes: discovered,
        legacyDelayedSell: true,
      });
    // A known receipt can reach safe later; give it two slower bounded reads.
    const attempts = DELAYED_SELL_FAST_ATTEMPTS + (hashes.length ? 2 : 0);
    return (options.attempt ?? 1) >= attempts
      ? { status: "skipped", reason: "legacy_sell_waiting_for_history" }
      : { status: "retry", reason: "legacy_sell_receipt_pending" };
  }
  const snapshot = exact ?? (await options.readBalance?.(source.wallet, token));
  if (!snapshot)
    return { status: "retry", reason: "position_evidence_pending" };
  if (
    snapshot.balance < 0n ||
    snapshot.balance > BigInt(Number.MAX_SAFE_INTEGER) ||
    !Number.isSafeInteger(snapshot.block) ||
    snapshot.block < 0
  )
    return { status: "skipped" };
  const shares = Number(snapshot.balance) / 1_000_000;
  if (options.expectedShares !== undefined && options.expectedShares !== shares)
    return { status: "retry", reason: "balance_changed" };
  if (options.dryRun) return { status: "dry_run", shares };
  const result = await withPositionMutationLock(
    pool,
    { userId: source.user_id, venue: "limitless" },
    async (client): Promise<ProjectionResult> => {
      if (
        !(await lockLimitlessPositionOwner(
          client,
          source.user_id,
          source.wallet,
        ))
      )
        return { status: "skipped", reason: "ownership" };
      // Position effects and order persistence both lock the exact order
      // before touching its queue row. Copy repair also locks the user first.
      const exactOrder = await client.query(
        "select 1 from orders where id=$1 for update",
        [orderId],
      );
      if (!exactOrder.rowCount) return { status: "skipped" };
      if (options.leaseToken) {
        const lease = await client.query(
          `select 1 from limitless_position_projection_jobs
           where order_id=$1 and lease_token=$2 and due_at > now() for update`,
          [orderId, options.leaseToken],
        );
        if (!lease.rowCount) return { status: "lease_lost" };
      } else {
        const lease = await client.query<{ active: boolean }>(
          `select lease_token is not null and coalesce(due_at > now(),false) as active
           from limitless_position_projection_jobs where order_id=$1 for update`,
          [orderId],
        );
        if (lease.rows[0]?.active) return { status: "lease_lost" };
      }
      const current = await loadSource(client, orderId);
      // Never overwrite a projection changed by a fill or wallet sync during RPC.
      if (
        !current ||
        current.user_id !== source.user_id ||
        current.wallet !== source.wallet ||
        current.token_id !== source.token_id ||
        (exact &&
          (JSON.stringify(projectionHashes(current)) !==
            JSON.stringify(existingHashes) ||
            !isRecord(current.order_payload) ||
            (
              limitlessClobFrozenContext(current.order_payload) as {
                orderHash?: string;
              } | null
            )?.orderHash !== frozen?.context.orderHash)) ||
        (recoveredSell
          ? current.venue_order_id !== pendingSell?.providerOrderId ||
            current.status !== source.status ||
            current.order_type !== source.order_type ||
            current.incomplete_fill !== source.incomplete_fill
          : !isFilledStatus(current.status)) ||
        current.side !== source.side ||
        current.position_version !== source.position_version
      )
        return { status: "retry" };
      const [previous] = await listLimitlessProjectionScopes(client, {
        userId: current.user_id,
        wallet: current.wallet,
        tokenIds: [current.token_id],
      });
      if (previous && Number(previous.observed_block) > snapshot.block)
        return { status: "retry", reason: "rpc_head_lagging" };
      if (recoveredSell) {
        // History may already have published this fill under a synthetic ID.
        // Let its normal merge own that case; don't count two SELLs in P&L.
        const alias = await client.query(
          `select 1 from orders where user_id=$1 and venue='limitless' and token_id=$2
             and side='SELL' and lower(wallet_address)=$3 and lower(order_hash)=$4
             and venue_order_id like 'history:%' and status='filled' limit 1`,
          [
            current.user_id,
            current.token_id,
            current.wallet,
            recoveredSell.txHash,
          ],
        );
        if (alias.rowCount)
          return {
            status: "skipped",
            reason: "legacy_sell_waiting_for_history",
          };
        await updateOrderFromHistory(client, {
          id: orderId,
          status: "filled",
          size: recoveredSell.shares,
          price: recoveredSell.price,
          filledAt: recoveredSell.filledAt,
          lastUpdate: new Date(),
          orderHash: recoveredSell.txHash,
          exactLegacySellReceipt: true,
        });
      }
      const seedAverage =
        current.side === "BUY" && exact && snapshot.balance === exact.fill
          ? (exact.price ?? null)
          : null;
      await reconcileExactPositionBalanceInTransaction(client, {
        userId: current.user_id,
        walletAddress: current.wallet,
        tokenId: current.token_id,
        venue: "limitless",
        size: shares,
        // One exact BUY can seed cost only when it accounts for this position.
        averagePrice: seedAverage,
      });
      if (seedAverage == null)
        await recomputePositionMetricsForWalletInTx(client, {
          userId: current.user_id,
          walletAddress: current.wallet,
          venue: "limitless",
          tokenId: current.token_id,
        });
      if (exact) await markOrderPositionDeltaApplied(client, { id: orderId });
      if (!options.leaseToken)
        await enqueueLimitlessPositionProjection(client, orderId);
      // Without exact settlement proof, re-read after short delays. Never
      // mark the order as applied or leave an endless polling job just for it.
      const followUp = !exact && (options.attempt ?? 1) < 4;
      await client.query(
        `update limitless_position_projection_jobs
           set due_at=case when $5::bigint is not null and wake_generation<>$5 then now()
                          when $3::int is null then null
                          else now()+($3::int * interval '1 second') end,
             lease_token=null, last_error_code=$4, observed_block=$2
           where order_id=$1`,
        [
          orderId,
          snapshot.block,
          followUp ? 15 * 2 ** ((options.attempt ?? 1) - 1) : null,
          exact ? null : "balance_only",
          options.wakeGeneration ?? null,
        ],
      );
      return { status: "applied", shares };
    },
  );
  if (
    result.status === "applied" &&
    recoveredSell &&
    pendingSell &&
    !isFilledStatus(source.status)
  ) {
    options.delayedSellObserver?.notifyFill?.(
      buildOrderNotification({
        userId: source.user_id,
        venue: "limitless",
        status: "filled",
        action: "SELL",
        size: recoveredSell.shares,
        price: recoveredSell.price,
        orderId: pendingSell.providerOrderId,
        tokenId: source.token_id,
        walletAddress: source.wallet,
      }),
    );
  }
  return result;
}

export async function runLimitlessPositionProjectionBatch(
  pool: Pool,
  readEvidence: ReadLimitlessPositionEvidence,
  readBalance?: ReadLimitlessPositionBalance,
  delayedSellObserver?: DelayedSellObserver,
): Promise<{
  claimed: number;
  applied: number;
  retried: number;
  skipped: number;
}> {
  const { rows } = await pool.query<{
    order_id: string;
    lease_token: string;
    attempts: number;
    wake_generation: string;
  }>(
    `with due_jobs as (
      select order_id from limitless_position_projection_jobs
      where due_at <= now() order by due_at,order_id limit 2 for update skip locked
    )
    update limitless_position_projection_jobs job_row
    set due_at=now()+interval '90 seconds',lease_token=gen_random_uuid(),
        attempts=least(job_row.attempts+1,16)
    from due_jobs where job_row.order_id=due_jobs.order_id
    returning job_row.order_id,job_row.lease_token,job_row.attempts,job_row.wake_generation::text`,
  );
  const stats = { claimed: rows.length, applied: 0, retried: 0, skipped: 0 };
  await Promise.all(
    rows.map(async (row) => {
      const result = await projectLimitlessPositionForOrder(
        pool,
        row.order_id,
        readEvidence,
        {
          leaseToken: row.lease_token,
          readBalance,
          delayedSellObserver,
          attempt: row.attempts,
          wakeGeneration: row.wake_generation,
        },
      ).catch((): ProjectionResult => ({ status: "retry" }));
      if (result.status === "applied") {
        stats.applied++;
        console.info("[limitless-position] projected", {
          orderId: row.order_id,
        });
      } else if (result.status === "retry" || result.status === "skipped") {
        if (result.status === "skipped") stats.skipped++;
        else stats.retried++;
        await pool.query(
          `update limitless_position_projection_jobs
         set due_at=case when wake_generation<>$5::bigint then now()
                         when $3::int is null then null
                         else now()+($3::int * interval '1 second') end,
             lease_token=null,last_error_code=$4
         where order_id=$1 and lease_token=$2`,
          [
            row.order_id,
            row.lease_token,
            result.status === "skipped"
              ? null
              : Math.min(15 * 2 ** (row.attempts - 1), 900),
            result.reason ?? result.status,
            row.wake_generation,
          ],
        );
      }
    }),
  );
  return stats;
}
