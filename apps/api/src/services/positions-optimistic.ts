import type { Pool, PoolClient } from "@hunch/infra";
import type { PolymarketAssetContext } from "@hunch/shared";
import { positionStorageContract } from "../lib/position-asset-context.js";
import { readPolymarketStoredOrderContext } from "./polymarket-asset-context.js";
import { MIN_POSITION_SIZE } from "../lib/positions-constants.js";
import {
  isEvmAddress,
  normalizeWalletForStorage,
} from "../lib/wallet-address.js";
import {
  markPositionFlatByIdInTx,
  withPositionMutationLock,
} from "../repos/positions-repo.js";
import {
  inheritLimitlessPositionDeltaFromOrderAlias,
  positionDeltaAppliedSqlExpression,
} from "../repos/orders-repo.js";
import { recomputePositionMetricsForWallet } from "./positions-metrics.js";
import {
  enqueueLimitlessPositionProjection,
  listLimitlessProjectionScopes,
  usesLimitlessExactPositionProjection,
  wakeLimitlessPositionProjection,
} from "../repos/limitless-position-projection-repo.js";

type SupportedVenue = "polymarket" | "kalshi" | "limitless";
type TradeSide = "BUY" | "SELL";

type PositionRow = {
  id: string;
  side: string;
  size: string;
  average_price: string | null;
  realized_pnl: string | null;
};

export type OptimisticPositionTradeInput = {
  userId: string;
  walletAddress: string;
  venue: SupportedVenue;
  tokenId: string;
  assetContext?: PolymarketAssetContext;
  side: TradeSide;
  shares: number;
  notionalUsd: number;
};

export type OptimisticPositionTradeOnceInput = OptimisticPositionTradeInput & {
  appliedAt?: Date;
  orderId: string;
};

export type OptimisticPositionTradeResult = {
  applied: boolean;
  reason?: string;
};

export type ReconcileExactPositionBalanceInput = {
  userId: string;
  walletAddress: string;
  venue: SupportedVenue;
  tokenId: string;
  assetContext?: PolymarketAssetContext;
  size: number;
  averagePrice?: number | null;
};

function parseNumber(value: string | null | undefined): number {
  if (value == null) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function clampPositive(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  if (value <= 0) return null;
  return value;
}

function clampNonNegative(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  if (value < 0) return null;
  return value;
}

function isEthAddress(value: string): boolean {
  return isEvmAddress(value);
}

async function selectPositionRowsForUpdate(
  client: PoolClient,
  inputs: {
    userId: string;
    walletAddress: string;
    venue: SupportedVenue;
    tokenId: string;
    assetContext?: PolymarketAssetContext;
    preferCanonicalWallet?: boolean;
  },
): Promise<PositionRow[]> {
  const walletClause = isEthAddress(inputs.walletAddress)
    ? "lower(wallet_address) = lower($2)"
    : "wallet_address = $2";
  const { rows } = await client.query<PositionRow>(
    `
      select id, side, size::text, average_price::text, realized_pnl::text
      from positions
      where user_id = $1
        and ${walletClause}
        and venue = $3
        and token_id = $4
        and position_contract = $5
        and position_scope = 'own'
      order by token_id, ${inputs.preferCanonicalWallet ? "(wallet_address=$2) desc, " : ""}id
      for update
    `,
    [
      inputs.userId,
      inputs.walletAddress,
      inputs.venue,
      inputs.tokenId,
      positionStorageContract(inputs),
    ],
  );
  return rows;
}

async function selectPositionForUpdate(
  client: PoolClient,
  inputs: Parameters<typeof selectPositionRowsForUpdate>[1],
): Promise<PositionRow | null> {
  return (await selectPositionRowsForUpdate(client, inputs))[0] ?? null;
}

async function insertLongPosition(
  client: PoolClient,
  inputs: {
    userId: string;
    walletAddress: string;
    venue: SupportedVenue;
    tokenId: string;
    assetContext?: PolymarketAssetContext;
    size: number;
    averagePrice: number;
  },
): Promise<void> {
  await client.query(
    `
      insert into positions (
        id,
        user_id,
        wallet_address,
        venue,
        position_scope,
        token_id,
        position_contract,
        asset_context,
        side,
        size,
        average_price,
        unrealized_pnl,
        realized_pnl,
        is_hidden,
        hidden_reason,
        hidden_at,
        last_updated_at,
        created_at,
        updated_at
      )
      values (
        gen_random_uuid(),
        $1, $2, $3, 'own', $4, $7, $8::jsonb, 'LONG',
        $5, $6, 0, 0, false, null, null, now(), now(), now()
      )
      on conflict on constraint positions_user_id_wallet_address_venue_token_id_key
      do update set
        side = 'LONG',
        size = excluded.size,
        asset_context = coalesce(positions.asset_context, excluded.asset_context),
        average_price = excluded.average_price,
        is_hidden = false,
        hidden_reason = null,
        hidden_at = null,
        last_updated_at = now(),
        updated_at = now()
    `,
    [
      inputs.userId,
      inputs.walletAddress,
      inputs.venue,
      inputs.tokenId,
      inputs.size,
      inputs.averagePrice,
      positionStorageContract(inputs),
      inputs.assetContext ? JSON.stringify(inputs.assetContext) : null,
    ],
  );
}

async function applyBuy(
  client: PoolClient,
  inputs: OptimisticPositionTradeInput,
): Promise<OptimisticPositionTradeResult> {
  const current = await selectPositionForUpdate(client, inputs);
  const tradePrice = inputs.notionalUsd / inputs.shares;
  if (!Number.isFinite(tradePrice) || tradePrice <= 0) {
    return { applied: false, reason: "invalid_trade_price" };
  }

  if (!current) {
    await insertLongPosition(client, {
      userId: inputs.userId,
      walletAddress: inputs.walletAddress,
      venue: inputs.venue,
      tokenId: inputs.tokenId,
      assetContext: inputs.assetContext,
      size: inputs.shares,
      averagePrice: tradePrice,
    });
    return { applied: true };
  }

  const currentSize = parseNumber(current.size);
  const currentAverage = parseNumber(current.average_price);

  const baseSize = currentSize > 0 ? currentSize : 0;
  const nextSize = baseSize + inputs.shares;
  const nextAverage =
    baseSize > 0 && currentAverage > 0
      ? (baseSize * currentAverage + inputs.notionalUsd) / nextSize
      : tradePrice;

  await client.query(
    `
      update positions
      set
        side = 'LONG',
        size = $2,
        average_price = $3,
        is_hidden = false,
        hidden_reason = null,
        hidden_at = null,
        last_updated_at = now(),
        updated_at = now()
      where id = $1
    `,
    [current.id, nextSize, nextAverage],
  );

  return { applied: true };
}

async function applySell(
  client: PoolClient,
  inputs: OptimisticPositionTradeInput,
): Promise<OptimisticPositionTradeResult> {
  const current = await selectPositionForUpdate(client, inputs);
  if (!current) return { applied: false, reason: "position_not_found" };

  const currentSize = parseNumber(current.size);
  if (!Number.isFinite(currentSize) || currentSize <= 0) {
    return { applied: false, reason: "position_empty" };
  }

  const tradePrice = inputs.notionalUsd / inputs.shares;
  if (!Number.isFinite(tradePrice) || tradePrice <= 0) {
    return { applied: false, reason: "invalid_trade_price" };
  }

  const sellSize = Math.min(inputs.shares, currentSize);
  if (sellSize <= 0) return { applied: false, reason: "sell_size_zero" };

  const averagePriceRaw = parseNumber(current.average_price);
  const averagePrice = averagePriceRaw > 0 ? averagePriceRaw : tradePrice;
  const proceeds = sellSize * tradePrice;
  const realizedDelta = proceeds - sellSize * averagePrice;

  const currentRealized = parseNumber(current.realized_pnl);
  const nextRealized = currentRealized + realizedDelta;
  const remainingSize = Math.max(0, currentSize - sellSize);
  const nextSize = remainingSize < MIN_POSITION_SIZE ? 0 : remainingSize;
  const nextSide = nextSize > 0 ? "LONG" : "FLAT";
  const nextAveragePrice = nextSize > 0 ? averagePrice : null;

  await client.query(
    `
      update positions
      set
        side = $2,
        size = $3,
        average_price = $4,
        realized_pnl = $5,
        last_updated_at = now(),
        updated_at = now()
      where id = $1
    `,
    [current.id, nextSide, nextSize, nextAveragePrice, nextRealized],
  );

  return { applied: true };
}

function normalizeOptimisticPositionTradeInput(
  input: OptimisticPositionTradeInput,
):
  | { ok: true; tradeInput: OptimisticPositionTradeInput }
  | { ok: false; result: OptimisticPositionTradeResult } {
  const walletAddress = normalizeWalletForStorage(input.walletAddress);
  const tokenId = input.tokenId.trim();
  const shares = clampPositive(input.shares);
  const notionalUsd = clampPositive(input.notionalUsd);

  if (!walletAddress) {
    return { ok: false, result: { applied: false, reason: "wallet_missing" } };
  }
  if (!tokenId) {
    return { ok: false, result: { applied: false, reason: "token_missing" } };
  }
  if (shares == null) {
    return { ok: false, result: { applied: false, reason: "shares_invalid" } };
  }
  if (notionalUsd == null) {
    return {
      ok: false,
      result: { applied: false, reason: "notional_invalid" },
    };
  }

  return {
    ok: true,
    tradeInput: {
      ...input,
      walletAddress,
      tokenId,
      shares,
      notionalUsd,
    },
  };
}

async function applyPositionTradeDeltaInTx(
  client: PoolClient,
  tradeInput: OptimisticPositionTradeInput,
): Promise<OptimisticPositionTradeResult> {
  if (tradeInput.side === "BUY") {
    return applyBuy(client, tradeInput);
  }
  return applySell(client, tradeInput);
}

async function recomputeOptimisticPositionMetrics(
  pool: Pool,
  tradeInput: OptimisticPositionTradeInput,
): Promise<void> {
  try {
    await recomputePositionMetricsForWallet(pool, {
      userId: tradeInput.userId,
      walletAddress: tradeInput.walletAddress,
      venue: tradeInput.venue,
    });
  } catch (error) {
    console.error("Optimistic position metrics recompute failed", {
      error,
      userId: tradeInput.userId,
      walletAddress: tradeInput.walletAddress,
      venue: tradeInput.venue,
      tokenId: tradeInput.tokenId,
    });
  }
}

export async function applyOptimisticPositionTrade(
  pool: Pool,
  input: OptimisticPositionTradeInput,
): Promise<OptimisticPositionTradeResult> {
  return applyPositionTradeDelta(pool, input);
}

export async function applyOptimisticPositionTradeOnce(
  pool: Pool,
  input: OptimisticPositionTradeOnceInput,
): Promise<OptimisticPositionTradeResult> {
  const normalized = normalizeOptimisticPositionTradeInput(input);
  if (!normalized.ok) return normalized.result;
  const { tradeInput } = normalized;
  const appliedAt = (input.appliedAt ?? new Date()).toISOString();
  const walletAddress = normalizeWalletForStorage(tradeInput.walletAddress);

  const result = await withPositionMutationLock(
    pool,
    { userId: tradeInput.userId, venue: tradeInput.venue },
    async (client: PoolClient) => {
      const order = await client.query<{
        context_matches: boolean;
        position_delta_applied: boolean;
        order_payload: unknown;
      }>(
        `
          select
            order_payload,
            ${positionDeltaAppliedSqlExpression()} as position_delta_applied,
            coalesce((
              user_id = $2
              and venue = $3
              and token_id = $4
              and (
                (wallet_address is null and signer_address is null)
                or wallet_address = $5
                or signer_address = $5
                or lower(coalesce(wallet_address, '')) = lower($5)
                or lower(coalesce(signer_address, '')) = lower($5)
              )
            ), false) as context_matches
          from orders
          where id = $1
          for update
        `,
        [
          input.orderId,
          tradeInput.userId,
          tradeInput.venue,
          tradeInput.tokenId,
          walletAddress,
        ],
      );
      if (order.rows.length === 0) {
        return { applied: false, reason: "order_not_found" };
      }
      if (!order.rows[0].context_matches) {
        return { applied: false, reason: "order_context_mismatch" };
      }
      // The persisted order is authoritative even when an old caller omits
      // context. Never apply a V2 fill to the legacy CTF namespace.
      const storedContext =
        tradeInput.venue === "polymarket"
          ? readPolymarketStoredOrderContext(order.rows[0].order_payload)
          : null;
      if (storedContext) tradeInput.assetContext = storedContext;
      if (order.rows[0].position_delta_applied) {
        return {
          applied: false,
          reason: "position_delta_already_applied",
        };
      }
      if (tradeInput.venue === "limitless") {
        const aliasResolution =
          await inheritLimitlessPositionDeltaFromOrderAlias(
            client,
            input.orderId,
          );
        if (aliasResolution !== "none")
          return {
            applied: false,
            reason:
              aliasResolution === "inherited"
                ? "position_delta_already_applied"
                : "position_delta_needs_wallet_sync",
          };
        // Read after obtaining the order lock: an active recovery may have
        // committed its projection marker while the previous query waited.
        if (
          await usesLimitlessExactPositionProjection(client, {
            userId: tradeInput.userId,
            wallet: walletAddress,
            tokenId: tradeInput.tokenId,
            orderId: input.orderId,
          })
        ) {
          await enqueueLimitlessPositionProjection(client, input.orderId);
          return { applied: false, reason: "position_delta_needs_wallet_sync" };
        }
      }

      const applyResult = await applyPositionTradeDeltaInTx(client, tradeInput);
      if (!applyResult.applied) return applyResult;

      await client.query(
        `
          update orders
          set
            order_payload = case
              when order_payload is null then
                jsonb_build_object('_hunchPositionDeltaAppliedAt', $2::text)
              when jsonb_typeof(order_payload) = 'object' then
                (
                  order_payload
                  - '_hunchPositionDeltaApplyClaimId'
                  - '_hunchPositionDeltaApplyClaimedAt'
                ) || jsonb_build_object('_hunchPositionDeltaAppliedAt', $2::text)
              else
                jsonb_build_object(
                  'payload',
                  order_payload,
                  '_hunchPositionDeltaAppliedAt',
                  $2::text
                )
            end
          where id = $1
        `,
        [input.orderId, appliedAt],
      );

      return applyResult;
    },
  );

  if (result.applied) {
    await recomputeOptimisticPositionMetrics(pool, tradeInput);
  }
  return result;
}

export async function applyVenueConfirmedPositionTrade(
  pool: Pool,
  input: OptimisticPositionTradeInput,
): Promise<OptimisticPositionTradeResult> {
  return applyPositionTradeDelta(pool, input);
}

/** Caller holds the user/venue position-mutation lock. */
export async function reconcileExactPositionBalanceInTransaction(
  client: PoolClient,
  input: ReconcileExactPositionBalanceInput,
): Promise<OptimisticPositionTradeResult> {
  const walletAddress = normalizeWalletForStorage(input.walletAddress);
  const tokenId = input.tokenId.trim();
  const exactSize = clampNonNegative(input.size);
  const averagePrice =
    input.averagePrice != null ? clampPositive(input.averagePrice) : null;

  if (!walletAddress) return { applied: false, reason: "wallet_missing" };
  if (!tokenId) return { applied: false, reason: "token_missing" };
  if (exactSize == null) return { applied: false, reason: "size_invalid" };

  const [current, ...aliases] = await selectPositionRowsForUpdate(client, {
    userId: input.userId,
    walletAddress,
    venue: input.venue,
    tokenId,
    assetContext: input.assetContext,
    preferCanonicalWallet: input.venue === "limitless",
  });
  // Legacy case variants represent the same Limitless holding. Keeping an
  // active alias after a full SELL makes the portfolio still show shares.
  if (input.venue === "limitless")
    for (const alias of aliases) {
      if (alias.side !== "FLAT" || parseNumber(alias.size) > 0)
        await markPositionFlatByIdInTx(client, {
          positionId: alias.id,
          clearAveragePrice: true,
        });
    }

  if (exactSize < MIN_POSITION_SIZE) {
    if (!current) return { applied: false, reason: "position_not_found" };

    const currentSize = parseNumber(current.size);
    if (current.side === "FLAT" && currentSize <= 0) {
      return { applied: false, reason: "position_already_flat" };
    }

    await markPositionFlatByIdInTx(client, {
      positionId: current.id,
      clearAveragePrice: true,
    });
    return { applied: true };
  }

  if (!current) {
    await client.query(
      `
            insert into positions (
              id,
              user_id,
              wallet_address,
              venue,
              position_scope,
              token_id,
              position_contract,
              asset_context,
              side,
              size,
              average_price,
              unrealized_pnl,
              realized_pnl,
              is_hidden,
              hidden_reason,
              hidden_at,
              last_updated_at,
              created_at,
              updated_at
            )
            values (
              gen_random_uuid(),
              $1, $2, $3, 'own', $4, $7, $8::jsonb, 'LONG',
              $5, $6, 0, 0, false, null, null, now(), now(), now()
            )
            on conflict on constraint positions_user_id_wallet_address_venue_token_id_key
            do update set
              side = 'LONG',
              size = excluded.size,
              asset_context = coalesce(positions.asset_context, excluded.asset_context),
              average_price = coalesce(positions.average_price, excluded.average_price),
              is_hidden = case
                when positions.side = 'FLAT' or positions.size <= 0 then false
                else positions.is_hidden
              end,
              hidden_reason = case
                when positions.side = 'FLAT' or positions.size <= 0 then null
                else positions.hidden_reason
              end,
              hidden_at = case
                when positions.side = 'FLAT' or positions.size <= 0 then null
                else positions.hidden_at
              end,
              last_updated_at = case
                when positions.side is distinct from 'LONG'
                  or positions.size is distinct from excluded.size
                  then now()
                else positions.last_updated_at
              end,
              updated_at = now()
          `,
      [
        input.userId,
        walletAddress,
        input.venue,
        tokenId,
        exactSize,
        averagePrice,
        positionStorageContract(input),
        input.assetContext ? JSON.stringify(input.assetContext) : null,
      ],
    );
    return { applied: true };
  }

  await client.query(
    `
          update positions
          set
            side = 'LONG',
            size = $2,
            average_price = coalesce(positions.average_price, $3),
            is_hidden = case
              when positions.side = 'FLAT' or positions.size <= 0 then false
              else positions.is_hidden
            end,
            hidden_reason = case
              when positions.side = 'FLAT' or positions.size <= 0 then null
              else positions.hidden_reason
            end,
            hidden_at = case
              when positions.side = 'FLAT' or positions.size <= 0 then null
              else positions.hidden_at
            end,
            last_updated_at = case
              when positions.side is distinct from 'LONG'
                or positions.size is distinct from $2
                then now()
              else positions.last_updated_at
            end,
            updated_at = now()
          where id = $1
        `,
    [current.id, exactSize, averagePrice],
  );

  return { applied: true };
}

export async function reconcileExactPositionBalance(
  pool: Pool,
  input: ReconcileExactPositionBalanceInput,
): Promise<OptimisticPositionTradeResult> {
  const result = await withPositionMutationLock(
    pool,
    { userId: input.userId, venue: input.venue },
    async (client): Promise<OptimisticPositionTradeResult> => {
      if (input.venue === "limitless") {
        const fenced = await listLimitlessProjectionScopes(client, {
          userId: input.userId,
          wallet: input.walletAddress,
          tokenIds: [input.tokenId],
        });
        if (fenced.length) {
          await wakeLimitlessPositionProjection(
            client,
            fenced.map((scope) => scope.order_id),
          );
          return { applied: false, reason: "position_delta_needs_wallet_sync" };
        }
      }
      return reconcileExactPositionBalanceInTransaction(client, input);
    },
  );

  if (!result.applied) return result;

  const walletAddress = normalizeWalletForStorage(input.walletAddress);
  const tokenId = input.tokenId.trim();
  try {
    await recomputePositionMetricsForWallet(pool, {
      userId: input.userId,
      walletAddress,
      venue: input.venue,
    });
  } catch (error) {
    console.error("Exact position metrics recompute failed", {
      error,
      userId: input.userId,
      walletAddress,
      venue: input.venue,
      tokenId,
    });
  }

  return result;
}

async function applyPositionTradeDelta(
  pool: Pool,
  input: OptimisticPositionTradeInput,
): Promise<OptimisticPositionTradeResult> {
  const normalized = normalizeOptimisticPositionTradeInput(input);
  if (!normalized.ok) return normalized.result;
  const { tradeInput } = normalized;

  const result = await withPositionMutationLock(
    pool,
    { userId: tradeInput.userId, venue: tradeInput.venue },
    (client: PoolClient) => applyPositionTradeDeltaInTx(client, tradeInput),
  );

  if (!result.applied) return result;
  await recomputeOptimisticPositionMetrics(pool, tradeInput);
  return result;
}
