import type { Pool, PoolClient } from "@hunch/infra";
import { tx } from "@hunch/infra";
import { limitPositionStatement } from "../lib/pg-statement-budget.js";
import {
  parsePolymarketAssetContext,
  type PolymarketAssetContext,
} from "@hunch/shared";
import {
  positionAssetKey,
  positionStorageContract,
} from "../lib/position-asset-context.js";
import {
  EFFECTIVE_PNL_SQL,
  POSITION_MARKET_JOIN_SQL,
  RESOLVED_MARKET_SQL,
  UNREALIZED_PNL_COMPONENT_SQL,
} from "../lib/pnl-sql.js";
import { normalizeLimitlessScopedTokenId } from "../lib/limitless-token.js";
import { MIN_POSITION_SIZE } from "../lib/positions-constants.js";
import {
  isEvmAddress,
  normalizeWalletForStorage,
} from "../lib/wallet-address.js";
import type { Position } from "../order-types.js";
import type { PgParams } from "../server-types.js";
import {
  listLimitlessProjectionScopes,
  wakeLimitlessPositionProjection,
} from "./limitless-position-projection-repo.js";

type PositionRow = {
  id: string;
  user_id: string;
  wallet_address: string | null;
  venue: string;
  token_id: string;
  position_contract?: string;
  asset_context?: unknown;
  side: string;
  size: string;
  average_price: string | null;
  unrealized_pnl: string | null;
  realized_pnl: string | null;
  is_hidden: boolean | null;
  hidden_reason: string | null;
  hidden_at: Date | null;
  last_updated_at: Date;
  created_at: Date;
  updated_at: Date;
};

type PositionPnlSummaryRow = {
  open_positions_count: string;
  positions_count: string;
  total_pnl_all_time: string | null;
  unrealized_cost_basis_current: string | null;
  unrealized_pnl_current: string | null;
};

export type PositionPnlSummary = {
  openPositionsCount: number;
  positionsCount: number;
  realizedPnlAllTime: number;
  unrealizedCostBasisCurrent: number;
  unrealizedPnlCurrent: number;
  unrealizedPnlPercentCurrent: number | null;
};

export type PositionReadScopeInput = {
  userId: string;
  walletAddresses: string[];
  venue?: string;
  venues?: string[];
};

export type ResolvedPositionReadScope = {
  walletAddresses: string[];
  venueList?: string[];
};

export type PositionPnlScopeInput = PositionReadScopeInput;
export type ResolvedPositionPnlScope = ResolvedPositionReadScope;

type PositionMutationLockInput = {
  userId: string;
  venue: Position["venue"];
};

const SUPPORTED_POSITION_READ_VENUES: Position["venue"][] = [
  "polymarket",
  "kalshi",
  "limitless",
  "world",
];
const SUPPORTED_POSITION_READ_VENUE_SET = new Set<string>(
  SUPPORTED_POSITION_READ_VENUES,
);

export type PositionMetricsInput = {
  userId: string;
  walletAddress: string;
  venue: Position["venue"];
  metrics: Array<{
    tokenId: string;
    positionContract?: string;
    averagePrice: number | null;
    realizedPnl: number;
    unrealizedPnl: number;
  }>;
};

const MATERIALIZABLE_RESOLVED_POSITION_SQL = `
  p.average_price is not null
  and ${RESOLVED_MARKET_SQL}
`;

const RESOLVED_FLAT_POSITION_SQL = `
  (p.side = 'FLAT' or p.size <= 0)
  and ${RESOLVED_MARKET_SQL}
  and (
    (
      p.venue = 'kalshi'
      and (
        abs(coalesce(p.realized_pnl, 0)) > 0.000001
        or p.is_hidden = true
      )
    )
    or (
      p.venue='world' and exists (select 1 from world_wallet_events we where we.user_id=p.user_id and we.wallet_address=p.wallet_address and we.outcome_id=p.token_id)
    ) or (
      p.venue not in ('kalshi','world')
      and (
        exists (
          select 1
          from notifications n
          where n.user_id = p.user_id
            and n.type = 'redemption_completed'
            and n.data->>'venue' = p.venue
            and n.data->>'tokenId' = p.token_id
            and lower(coalesce(n.data->>'walletAddress', '')) = lower(coalesce(p.wallet_address, ''))
        )
        or (
          abs(coalesce(p.realized_pnl, 0)) > 0.000001
          and exists (
            select 1
            from notifications n
            where n.user_id = p.user_id
              and n.type = 'redemption_completed'
              and n.data->>'venue' = p.venue
              and n.data->>'marketId' = m.id
              and lower(coalesce(n.data->>'walletAddress', '')) = lower(coalesce(p.wallet_address, ''))
              and n.created_at between
                p.last_updated_at - interval '10 minutes'
                and p.last_updated_at + interval '10 minutes'
          )
        )
      )
    )
  )
`;

function isEthAddress(address: string | null | undefined): address is string {
  return isEvmAddress(address);
}

function normalizeWalletKey(address: string): string {
  return normalizeWalletForStorage(address);
}

function splitWalletAddressesForRead(walletAddresses: string[]): {
  exactWalletAddresses: string[];
  evmWalletAddresses: string[];
} {
  const exactWalletAddresses = new Map<string, string>();
  const evmWalletAddresses = new Set<string>();

  for (const walletAddress of walletAddresses) {
    const normalized = normalizeWalletForStorage(walletAddress);
    if (!normalized) continue;
    if (isEthAddress(normalized)) {
      evmWalletAddresses.add(normalized.toLowerCase());
    } else {
      exactWalletAddresses.set(normalized, normalized);
    }
  }

  return {
    exactWalletAddresses: Array.from(exactWalletAddresses.values()),
    evmWalletAddresses: Array.from(evmWalletAddresses.values()),
  };
}

function appendWalletAddressReadFilter(
  params: PgParams,
  walletAddresses: string[],
): string {
  const { exactWalletAddresses, evmWalletAddresses } =
    splitWalletAddressesForRead(walletAddresses);
  params.push(exactWalletAddresses);
  const exactParam = params.length;
  params.push(evmWalletAddresses);
  const evmParam = params.length;

  return `(
    p.wallet_address = any($${exactParam}::text[])
    or lower(p.wallet_address) = any($${evmParam}::text[])
  )`;
}

const POSITION_WALLET_CASE_RANK_SQL = `
  row_number() over (
    partition by
      p.user_id,
      p.venue,
      p.position_scope,
      p.token_id,
      p.position_contract,
      case
        when p.wallet_address ~* '^0x[0-9a-f]{40}$' then lower(p.wallet_address)
        else coalesce(p.wallet_address, '')
      end
    order by
      (p.side <> 'FLAT' and p.size > 0) desc,
      p.last_updated_at desc nulls last,
      p.updated_at desc nulls last,
      p.created_at desc nulls last,
      (
        p.wallet_address ~ '^0x[0-9a-f]{40}$'
        and p.wallet_address = lower(p.wallet_address)
      ) desc,
      p.id desc
  ) as wallet_case_rank
`;

const POSITION_ORDER_ACTIVITY_JOIN_SQL = `
  left join lateral (
    select max(coalesce(o.filled_at, o.posted_at, o.last_update)) as latest_order_at
    from orders o
    where o.user_id = p.user_id
      and o.venue = p.venue
      and o.token_id = p.token_id
      and (
        o.wallet_address = p.wallet_address
        or o.signer_address = p.wallet_address
        or (
          p.wallet_address ~* '^0x[0-9a-f]{40}$'
          and (
            lower(o.wallet_address) = lower(p.wallet_address)
            or lower(o.signer_address) = lower(p.wallet_address)
          )
        )
      )
  ) position_order_activity on true
`;

function normalizeTokenIdsForLookup(
  tokenIds: string[],
  venueList: string[] | null | undefined,
): string[] {
  if (venueList?.length === 1 && venueList[0] === "limitless") {
    const variants = new Map<string, string>();
    for (const tokenId of tokenIds) {
      if (!tokenId) continue;
      variants.set(tokenId, tokenId);
      const scopedTokenId = normalizeLimitlessScopedTokenId(tokenId);
      if (scopedTokenId) {
        variants.set(scopedTokenId, scopedTokenId);
      }
      if (tokenId.startsWith("limitless:")) {
        const rawTokenId = tokenId.slice("limitless:".length);
        if (rawTokenId) {
          variants.set(rawTokenId, rawTokenId);
        }
      }
    }
    return Array.from(variants.values());
  }

  return tokenIds;
}

export async function expandPolymarketWallets(
  pool: Pick<Pool, "query">,
  inputs: { userId: string; walletAddresses: string[] },
): Promise<string[]> {
  if (inputs.walletAddresses.length === 0) return [];
  const evmWallets = inputs.walletAddresses
    .filter(isEthAddress)
    .map((address) => normalizeWalletForStorage(address));
  if (evmWallets.length === 0) {
    return Array.from(
      new Map(
        inputs.walletAddresses.map((address) => [
          normalizeWalletKey(address),
          address,
        ]),
      ).values(),
    );
  }
  const { rows } = await pool.query<{
    funder_address: string | null;
    order_wallet: string | null;
  }>(
    `
      with current_funders as (
        select distinct funder_address
        from user_venue_credentials
        where user_id = $1
          and lower(wallet_address) = any($2::text[])
          and venue = 'polymarket'
          and is_active = true
          and funder_address is not null
      ),
      historical_order_wallets as (
        select distinct wallet_address as order_wallet
        from orders
        where user_id = $1
          and venue = 'polymarket'
          and lower(signer_address) = any($2::text[])
          and wallet_address is not null
      )
      select
        current_funders.funder_address,
        null::text as order_wallet
      from current_funders
      union all
      select
        null::text as funder_address,
        historical_order_wallets.order_wallet
      from historical_order_wallets
    `,
    [inputs.userId, evmWallets],
  );

  const merged = new Map<string, string>();
  for (const address of inputs.walletAddresses) {
    const key = normalizeWalletKey(address);
    if (key) merged.set(key, key);
  }
  for (const row of rows) {
    const funder = row.funder_address;
    if (!isEthAddress(funder)) continue;
    const key = normalizeWalletKey(funder);
    if (key) merged.set(key, key);
  }
  for (const row of rows) {
    const orderWallet = row.order_wallet;
    if (!isEthAddress(orderWallet)) continue;
    const key = normalizeWalletKey(orderWallet);
    if (key) merged.set(key, key);
  }
  return Array.from(merged.values());
}

function mapPositionRow(row: PositionRow): Position {
  const size = parseFloat(row.size);
  const averagePrice =
    row.average_price != null ? parseFloat(row.average_price) : undefined;
  const estimatedPayout = Number.isFinite(size) && size > 0 ? size : 0;
  const estimatedProfit =
    averagePrice != null && Number.isFinite(size)
      ? estimatedPayout - averagePrice * size
      : undefined;

  return {
    id: row.id,
    userId: row.user_id,
    walletAddress: row.wallet_address,
    venue: row.venue as Position["venue"],
    tokenId: row.token_id,
    positionContract: row.position_contract || undefined,
    assetContext: parsePolymarketAssetContext(row.asset_context) ?? undefined,
    side: row.side as Position["side"],
    size,
    sizeRaw: row.size,
    averagePrice,
    averagePriceRaw: row.average_price ?? undefined,
    unrealizedPnl: parseFloat(row.unrealized_pnl ?? "0"),
    realizedPnl: parseFloat(row.realized_pnl ?? "0"),
    estimatedPayout,
    estimatedProfit,
    isHidden: row.is_hidden ?? false,
    hiddenReason: row.hidden_reason ?? undefined,
    hiddenAt: row.hidden_at ?? undefined,
    lastUpdatedAt: row.last_updated_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseNumeric(value: string | null | undefined): number {
  if (value == null) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getPgErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function isTransientPgWriteConflict(error: unknown): boolean {
  const code = getPgErrorCode(error);
  return code === "40P01" || code === "40001";
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithPositionWriteRetry<T>(
  label: string,
  fn: () => Promise<T>,
): Promise<T> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isTransientPgWriteConflict(error) || attempt >= maxAttempts) {
        throw error;
      }
      const delayMs = 50 * attempt + Math.floor(Math.random() * 75);
      console.warn("[positions] retry after transient write conflict", {
        label,
        attempt,
        maxAttempts,
        delayMs,
        code: getPgErrorCode(error),
      });
      await sleep(delayMs);
    }
  }
  throw new Error("position write retry exhausted");
}

function sortTokenIds(tokenIds: string[]): string[] {
  return Array.from(new Set(tokenIds)).sort((a, b) => a.localeCompare(b));
}

function sortTokenBalances(
  balances: WalletTokenBalance[],
): WalletTokenBalance[] {
  return [...balances].sort((a, b) =>
    positionAssetKey(
      a.tokenId,
      a.assetContext?.assetKind === "position_manager"
        ? a.assetContext.positionContract
        : "",
    ).localeCompare(
      positionAssetKey(
        b.tokenId,
        b.assetContext?.assetKind === "position_manager"
          ? b.assetContext.positionContract
          : "",
      ),
    ),
  );
}

function sortPositionMetrics(
  metrics: PositionMetricsInput["metrics"],
): PositionMetricsInput["metrics"] {
  const byToken = new Map<string, PositionMetricsInput["metrics"][number]>();
  for (const metric of metrics) {
    byToken.set(
      positionAssetKey(metric.tokenId, metric.positionContract),
      metric,
    );
  }
  return [...byToken.values()].sort((a, b) =>
    a.tokenId.localeCompare(b.tokenId),
  );
}

export async function acquirePositionMutationLock(
  client: PoolClient,
  inputs: PositionMutationLockInput,
): Promise<void> {
  await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `positions:${inputs.userId}:${inputs.venue}`,
  ]);
}

export async function withPositionMutationLock<T>(
  pool: Pool,
  inputs: PositionMutationLockInput,
  fn: (client: PoolClient) => Promise<T>,
  guard?: { beforeAttempt: () => void; remainingMs: () => number },
): Promise<T> {
  return runWithPositionWriteRetry(`positions:${inputs.venue}`, () => {
    guard?.beforeAttempt();
    return tx(pool, async (client: PoolClient) => {
      if (guard) await limitPositionStatement(client, guard.remainingMs);
      await acquirePositionMutationLock(client, inputs);
      return fn(client);
    });
  });
}

function resolveVenueList(inputs: {
  venue?: string;
  venues?: string[];
}): string[] {
  const requested = inputs.venues?.length
    ? Array.from(new Set(inputs.venues))
    : inputs.venue
      ? [inputs.venue]
      : SUPPORTED_POSITION_READ_VENUES;
  return requested.filter((venue) =>
    SUPPORTED_POSITION_READ_VENUE_SET.has(venue),
  );
}

export async function resolvePositionReadScope(
  pool: Pool,
  inputs: PositionReadScopeInput,
): Promise<ResolvedPositionReadScope> {
  const venueList = resolveVenueList(inputs);
  const shouldExpandFunders = venueList.includes("polymarket");
  const walletAddresses = shouldExpandFunders
    ? await expandPolymarketWallets(pool, {
        userId: inputs.userId,
        walletAddresses: inputs.walletAddresses,
      })
    : inputs.walletAddresses.map((address) =>
        normalizeWalletForStorage(address),
      );

  return { walletAddresses, venueList };
}

export const resolvePositionPnlScope = resolvePositionReadScope;

export async function fetchPositionPnlSummaryForResolvedScope(
  pool: Pool,
  inputs: {
    userId: string;
    walletAddresses: string[];
    venueList?: string[];
  },
): Promise<PositionPnlSummary> {
  if (inputs.walletAddresses.length === 0 || inputs.venueList?.length === 0) {
    return {
      openPositionsCount: 0,
      positionsCount: 0,
      realizedPnlAllTime: 0,
      unrealizedCostBasisCurrent: 0,
      unrealizedPnlCurrent: 0,
      unrealizedPnlPercentCurrent: null,
    };
  }

  const params: PgParams = [inputs.userId];
  let whereClause = `where p.user_id = $1
    and ${appendWalletAddressReadFilter(params, inputs.walletAddresses)}
    and p.position_scope = 'own'`;
  let paramCount = params.length;

  if (inputs.venueList?.length) {
    paramCount += 1;
    whereClause += ` and p.venue = any($${paramCount}::text[])`;
    params.push(inputs.venueList);
  }

  const { rows } = await pool.query<PositionPnlSummaryRow>(
    `
      select
        count(*)::text as positions_count,
        count(*) filter (
          where p.side <> 'FLAT'
            and p.size > 0
            and not (${RESOLVED_MARKET_SQL})
        )::text as open_positions_count,
        coalesce(sum(${EFFECTIVE_PNL_SQL}), 0)::text as total_pnl_all_time,
        coalesce(sum(case
          when p.side <> 'FLAT'
            and p.size > 0
            and m.resolved_outcome is null
            and m.resolved_outcome_pct is null
            then ${UNREALIZED_PNL_COMPONENT_SQL}
          else 0
        end), 0)::text as unrealized_pnl_current,
        coalesce(sum(case
          when p.side <> 'FLAT'
            and p.size > 0
            and m.resolved_outcome is null
            and m.resolved_outcome_pct is null
            and p.average_price is not null
            then p.average_price * p.size
          else 0
        end), 0)::text as unrealized_cost_basis_current
      from (
        select p.*, ${POSITION_WALLET_CASE_RANK_SQL}
        from positions p
        ${whereClause}
      ) p
      ${POSITION_MARKET_JOIN_SQL}
      where p.wallet_case_rank = 1
    `,
    params,
  );

  const row = rows[0];
  const totalPnlAllTime = parseNumeric(row?.total_pnl_all_time);
  const unrealizedPnlCurrent = parseNumeric(row?.unrealized_pnl_current);
  const unrealizedCostBasisCurrent = parseNumeric(
    row?.unrealized_cost_basis_current,
  );
  const realizedPnlAllTime = totalPnlAllTime - unrealizedPnlCurrent;
  const unrealizedPnlPercentCurrent =
    unrealizedCostBasisCurrent > 0
      ? (unrealizedPnlCurrent / unrealizedCostBasisCurrent) * 100
      : null;

  return {
    openPositionsCount: parseNumeric(row?.open_positions_count),
    positionsCount: parseNumeric(row?.positions_count),
    realizedPnlAllTime,
    unrealizedCostBasisCurrent,
    unrealizedPnlCurrent,
    unrealizedPnlPercentCurrent:
      unrealizedPnlPercentCurrent != null &&
      Number.isFinite(unrealizedPnlPercentCurrent)
        ? unrealizedPnlPercentCurrent
        : null,
  };
}

export async function fetchPositionPnlSummaryForUserWallet(
  pool: Pool,
  inputs: PositionPnlScopeInput,
): Promise<PositionPnlSummary> {
  const scope = await resolvePositionReadScope(pool, inputs);
  return fetchPositionPnlSummaryForResolvedScope(pool, {
    userId: inputs.userId,
    walletAddresses: scope.walletAddresses,
    venueList: scope.venueList,
  });
}

export async function fetchPositionsForUserWallet(
  pool: Pool,
  inputs: {
    userId: string;
    walletAddresses: string[];
    venue?: string;
    venues?: string[];
    marketId?: string;
    eventId?: string;
    includeHidden?: boolean;
    includeResolved?: boolean;
    minSize?: number;
  },
): Promise<Position[]> {
  const { walletAddresses, venueList } = await resolvePositionReadScope(
    pool,
    inputs,
  );
  if (walletAddresses.length === 0 || venueList?.length === 0) return [];

  const params: PgParams = [inputs.userId];
  let whereClause = `where p.user_id = $1
    and ${appendWalletAddressReadFilter(params, walletAddresses)}
    and p.position_scope = 'own'`;
  let paramCount = params.length;
  const includeResolved = inputs.includeResolved === true;

  if (!inputs.includeHidden) {
    whereClause += " and (p.is_hidden is null or p.is_hidden = false)";
  }

  if (!includeResolved) {
    whereClause += "\n    and p.side <> 'FLAT'\n    and p.size > 0";
  }

  if (!includeResolved && inputs.minSize != null) {
    paramCount += 1;
    whereClause += ` and p.size >= $${paramCount}`;
    params.push(inputs.minSize);
  }

  if (venueList?.length) {
    paramCount += 1;
    whereClause += ` and p.venue = any($${paramCount}::text[])`;
    params.push(venueList);
  }

  let activePositionSql = "p.side <> 'FLAT' and p.size > 0";
  if (includeResolved && inputs.minSize != null) {
    paramCount += 1;
    activePositionSql += ` and p.size >= $${paramCount}`;
    params.push(inputs.minSize);
  }
  const positionReadFilterSql = includeResolved
    ? `and ((${activePositionSql}) or (${RESOLVED_FLAT_POSITION_SQL}))`
    : "";

  // Resolve filters against the holding's durable market join, not replaceable
  // token projections. Numeric IDs can be shared by different asset ledgers.
  let marketReadFilterSql = "";
  if (inputs.marketId) {
    params.push(inputs.marketId);
    marketReadFilterSql = `and m.id = $${params.length}`;
  } else if (inputs.eventId) {
    params.push(inputs.eventId);
    marketReadFilterSql = `and m.event_id = $${params.length}`;
  }

  const { rows } = await pool.query<PositionRow>(
    `
      select
        p.id,
        p.user_id,
        p.wallet_address,
        p.venue,
        p.token_id,
        p.position_contract,
        p.asset_context,
        p.side,
        p.size,
        p.average_price,
        case
          when ${RESOLVED_MARKET_SQL} then 0
          else coalesce(p.unrealized_pnl, 0)
        end::text as unrealized_pnl,
        case
          when ${RESOLVED_MARKET_SQL} then ${EFFECTIVE_PNL_SQL}
          else coalesce(p.realized_pnl, 0)
        end::text as realized_pnl,
        p.is_hidden,
        p.hidden_reason,
        p.hidden_at,
        p.last_updated_at,
        p.created_at,
        p.updated_at
      from (
        select p.*, ${POSITION_WALLET_CASE_RANK_SQL}
        from positions p
        ${whereClause}
      ) p
      ${POSITION_ORDER_ACTIVITY_JOIN_SQL}
      ${POSITION_MARKET_JOIN_SQL}
      where p.wallet_case_rank = 1
        ${positionReadFilterSql}
        ${marketReadFilterSql}
      order by
        position_order_activity.latest_order_at desc nulls last,
        p.last_updated_at desc nulls last,
        p.created_at desc nulls last,
        p.venue asc,
        p.token_id asc,
        p.wallet_address asc,
        p.id asc
    `,
    params,
  );

  return rows.map((row) => mapPositionRow(row));
}

export async function fetchPositionsForUserWalletByTokenIds(
  pool: Pool,
  inputs: {
    userId: string;
    walletAddresses: string[];
    tokenIds: string[];
    venue?: string;
    venues?: string[];
    includeHidden?: boolean;
    includeResolved?: boolean;
    minSize?: number;
  },
): Promise<Position[]> {
  if (inputs.tokenIds.length === 0) return [];
  const { walletAddresses, venueList } = await resolvePositionReadScope(
    pool,
    inputs,
  );
  if (venueList?.length === 0) return [];
  const tokenIds = normalizeTokenIdsForLookup(inputs.tokenIds, venueList);
  if (tokenIds.length === 0) return [];
  if (walletAddresses.length === 0) return [];

  const params: PgParams = [inputs.userId];
  let whereClause = `where p.user_id = $1
    and ${appendWalletAddressReadFilter(params, walletAddresses)}
    and p.position_scope = 'own'`;
  let paramCount = params.length;
  const includeResolved = inputs.includeResolved === true;

  paramCount += 1;
  whereClause += ` and p.token_id = any($${paramCount}::text[])`;
  params.push(tokenIds);

  if (!inputs.includeHidden) {
    whereClause += " and (p.is_hidden is null or p.is_hidden = false)";
  }

  if (!includeResolved) {
    whereClause += "\n    and p.side <> 'FLAT'\n    and p.size > 0";
  }

  if (!includeResolved && inputs.minSize != null) {
    paramCount += 1;
    whereClause += ` and p.size >= $${paramCount}`;
    params.push(inputs.minSize);
  }

  if (venueList?.length) {
    paramCount += 1;
    whereClause += ` and p.venue = any($${paramCount}::text[])`;
    params.push(venueList);
  }

  let activePositionSql = "p.side <> 'FLAT' and p.size > 0";
  if (includeResolved && inputs.minSize != null) {
    paramCount += 1;
    activePositionSql += ` and p.size >= $${paramCount}`;
    params.push(inputs.minSize);
  }
  const positionReadFilterSql = includeResolved
    ? `and ((${activePositionSql}) or (${RESOLVED_FLAT_POSITION_SQL}))`
    : "";

  const { rows } = await pool.query<PositionRow>(
    `
      select
        p.id,
        p.user_id,
        p.wallet_address,
        p.venue,
        p.token_id,
        p.position_contract,
        p.asset_context,
        p.side,
        p.size,
        p.average_price,
        case
          when ${RESOLVED_MARKET_SQL} then 0
          else coalesce(p.unrealized_pnl, 0)
        end::text as unrealized_pnl,
        case
          when ${RESOLVED_MARKET_SQL} then ${EFFECTIVE_PNL_SQL}
          else coalesce(p.realized_pnl, 0)
        end::text as realized_pnl,
        p.is_hidden,
        p.hidden_reason,
        p.hidden_at,
        p.last_updated_at,
        p.created_at,
        p.updated_at
      from (
        select p.*, ${POSITION_WALLET_CASE_RANK_SQL}
        from positions p
        ${whereClause}
      ) p
      ${POSITION_ORDER_ACTIVITY_JOIN_SQL}
      ${POSITION_MARKET_JOIN_SQL}
      where p.wallet_case_rank = 1
        ${positionReadFilterSql}
      order by
        position_order_activity.latest_order_at desc nulls last,
        p.last_updated_at desc nulls last,
        p.created_at desc nulls last,
        p.venue asc,
        p.token_id asc,
        p.wallet_address asc,
        p.id asc
    `,
    params,
  );

  return rows.map((row) => mapPositionRow(row));
}

export async function setPositionHidden(
  pool: Pool,
  inputs: {
    userId: string;
    walletAddress: string;
    venue: Position["venue"];
    tokenId: string;
    hidden: boolean;
    reason?: string | null;
    positionId?: string;
  },
): Promise<number> {
  const walletAddresses =
    inputs.venue === "polymarket"
      ? await expandPolymarketWallets(pool, {
          userId: inputs.userId,
          walletAddresses: [inputs.walletAddress],
        })
      : [normalizeWalletForStorage(inputs.walletAddress)];
  const exactWalletAddresses = walletAddresses.filter(
    (walletAddress) => !isEthAddress(walletAddress),
  );
  const evmWalletAddresses = walletAddresses
    .filter(isEthAddress)
    .map((walletAddress) => walletAddress.toLowerCase());

  return withPositionMutationLock(
    pool,
    { userId: inputs.userId, venue: inputs.venue },
    async (client) => {
      const result = await client.query<{ id: string }>(
        `
          with target as (
            select id
            from positions p
            where user_id = $3
              and venue = $4
              and token_id = $5
              and position_scope = 'own'
              and ($8::uuid is null or p.id = $8::uuid)
              and (
                p.wallet_address = any($6::text[])
                or lower(p.wallet_address) = any($7::text[])
              )
            order by token_id, id
            for update
          )
          update positions p
          set
            is_hidden = $1,
            hidden_reason = $2,
            hidden_at = case when $1 then now() else null end,
            updated_at = now()
          from target
          where p.id = target.id
          returning p.id::text as id
        `,
        [
          inputs.hidden,
          inputs.hidden ? (inputs.reason ?? "user") : null,
          inputs.userId,
          inputs.venue,
          inputs.tokenId,
          exactWalletAddresses,
          evmWalletAddresses,
          inputs.positionId ?? null,
        ],
      );

      if (inputs.hidden && (result.rowCount ?? 0) > 0) {
        const dedupeKeys = result.rows.map(
          (row) => `position_resolved:${row.id}`,
        );

        await client.query(
          `
            update notifications n
            set
              read_at = coalesce(n.read_at, now()),
              updated_at = now()
            where n.user_id = $1
              and n.type = 'position_resolved'
              and n.dedupe_key = any($2::text[])
          `,
          [inputs.userId, dedupeKeys],
        );
      }

      return result.rowCount ?? 0;
    },
  );
}

export type WalletTokenBalance = {
  tokenId: string;
  size: string;
  averagePrice?: string | null;
  assetContext?: PolymarketAssetContext;
};

type PositionScope = "own" | "followed";

export async function markPositionFlatByIdInTx(
  client: PoolClient,
  inputs: { positionId: string; clearAveragePrice?: boolean },
): Promise<number> {
  const result = await client.query(
    `
      with target as (
        select
          p.id,
          case
            when ${MATERIALIZABLE_RESOLVED_POSITION_SQL}
              then ${EFFECTIVE_PNL_SQL}
            else null
          end as resolved_realized_pnl
        from positions p
        ${POSITION_MARKET_JOIN_SQL}
        where p.id = $1
        order by p.token_id, p.id
        for update of p
      )
      update positions p
      set
        side = 'FLAT',
        size = 0,
        average_price = case
          when $2::boolean then null
          else p.average_price
        end,
        realized_pnl = coalesce(target.resolved_realized_pnl, p.realized_pnl),
        unrealized_pnl = case
          when target.resolved_realized_pnl is not null then 0
          else p.unrealized_pnl
        end,
        last_updated_at = now(),
        updated_at = now()
      from target
      where p.id = target.id
    `,
    [inputs.positionId, inputs.clearAveragePrice === true],
  );

  return result.rowCount ?? 0;
}

async function upsertLongPositionsInTx(
  client: PoolClient,
  inputs: {
    userId: string;
    walletAddress: string;
    venue: Position["venue"];
    positionScope: PositionScope;
    positions: WalletTokenBalance[];
    skipUnchangedFollowed?: boolean;
    protectRecentFlatsSec?: number;
  },
): Promise<number> {
  if (inputs.positions.length === 0) return 0;

  const walletAddress = normalizeWalletForStorage(inputs.walletAddress);
  const tokenIds = inputs.positions.map((p) => p.tokenId);
  const sizes = inputs.positions.map((p) => p.size);
  const averagePrices = inputs.positions.map((p) => p.averagePrice ?? null);
  const positionContracts = inputs.positions.map((p) =>
    positionStorageContract({ venue: inputs.venue, ...p }),
  );
  const assetContexts = inputs.positions.map((p) =>
    p.assetContext ? JSON.stringify(p.assetContext) : null,
  );
  const protectRecentFlatsSec =
    inputs.protectRecentFlatsSec != null &&
    Number.isFinite(inputs.protectRecentFlatsSec) &&
    inputs.protectRecentFlatsSec > 0
      ? Math.trunc(inputs.protectRecentFlatsSec)
      : 0;

  const result = await client.query(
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
        last_updated_at,
        created_at,
        updated_at
      )
      select
        gen_random_uuid(),
        $1,
        $2,
        $3,
        $4,
        v.token_id,
        v.position_contract,
        v.asset_context::jsonb,
        'LONG',
        v.size::numeric,
        v.average_price,
        0,
        0,
        now(),
        now(),
        now()
      from (
        select token_id, size, average_price, position_contract, asset_context
        from unnest($5::text[], $6::text[], $7::numeric[], $9::text[], $10::text[]) as v(token_id, size, average_price, position_contract, asset_context)
        order by token_id, position_contract
      ) as v
      on conflict on constraint positions_user_id_wallet_address_venue_token_id_key
      do update set
        side = 'LONG',
        size = excluded.size,
        asset_context = coalesce(positions.asset_context, excluded.asset_context),
        average_price = coalesce(excluded.average_price, positions.average_price),
        position_scope = case
          when positions.position_scope = 'own' or excluded.position_scope = 'own'
            then 'own'
          else 'followed'
        end,
        last_updated_at = case
          when positions.side is distinct from 'LONG'
            or positions.size is distinct from excluded.size
            then now()
          else positions.last_updated_at
        end,
        updated_at = now()
      where not (
        $8::int > 0
        and positions.last_updated_at > now() - ($8::int * interval '1 second')
        and (
          (
            positions.side = 'FLAT'
            and positions.size = 0
            and excluded.size > 0
          )
          or (
            positions.side = 'LONG'
            and positions.size > excluded.size
            and excluded.size > 0
          )
        )
      )
      and (
        not $11::boolean or positions.position_scope <> 'followed'
        or positions.side is distinct from 'LONG'
        or positions.size is distinct from excluded.size
        or (excluded.average_price is not null and positions.average_price is distinct from excluded.average_price)
        or (positions.asset_context is null and excluded.asset_context is not null)
      )
    `,
    [
      inputs.userId,
      walletAddress,
      inputs.venue,
      inputs.positionScope,
      tokenIds,
      sizes,
      averagePrices,
      protectRecentFlatsSec,
      positionContracts,
      assetContexts,
      inputs.skipUnchangedFollowed === true &&
        inputs.positionScope === "followed" &&
        inputs.venue === "polymarket",
    ],
  );

  return result.rowCount ?? 0;
}

async function markMissingPositionsFlatInTx(
  client: PoolClient,
  inputs: {
    userId: string;
    walletAddress: string;
    venue: Position["venue"];
    positionScope: PositionScope;
    heldTokenIds: string[];
    observedTokenIds?: readonly string[];
    positionContract?: string;
    tokenIdLike?: string;
    flattenGraceSec?: number;
  },
): Promise<number> {
  const walletAddress = normalizeWalletForStorage(inputs.walletAddress);
  const walletClause = isEthAddress(walletAddress)
    ? "lower(p.wallet_address) = lower($2)"
    : "p.wallet_address = $2";
  let whereClause = `where p.user_id = $1 and ${walletClause} and p.venue = $3`;
  const params: PgParams = [inputs.userId, walletAddress, inputs.venue];
  let paramCount = 3;
  params.push(inputs.positionContract ?? "");
  paramCount += 1;
  whereClause += ` and p.position_contract = $${paramCount}`;

  paramCount += 1;
  whereClause += ` and p.position_scope = $${paramCount}`;
  params.push(inputs.positionScope);

  if (inputs.tokenIdLike) {
    paramCount += 1;
    whereClause += ` and p.token_id like $${paramCount}`;
    params.push(inputs.tokenIdLike);
  }

  paramCount += 1;
  whereClause += ` and not (p.token_id = any($${paramCount}::text[]))`;
  params.push(inputs.heldTokenIds);

  if (inputs.observedTokenIds !== undefined) {
    paramCount += 1;
    whereClause += ` and p.token_id = any($${paramCount}::text[])`;
    params.push([...inputs.observedTokenIds]);
  }

  if (
    inputs.flattenGraceSec != null &&
    Number.isFinite(inputs.flattenGraceSec) &&
    inputs.flattenGraceSec > 0
  ) {
    paramCount += 1;
    whereClause += ` and p.last_updated_at < now() - ($${paramCount} * interval '1 second')`;
    params.push(Math.trunc(inputs.flattenGraceSec));
  }

  whereClause += " and (p.side <> 'FLAT' or p.size <> 0)";
  whereClause +=
    " and not (p.is_hidden = true and p.hidden_reason = 'auto_lost')";

  const result = await client.query(
    `
      with target as (
        select
          p.id,
          case
            when ${MATERIALIZABLE_RESOLVED_POSITION_SQL}
              then ${EFFECTIVE_PNL_SQL}
            else null
          end as resolved_realized_pnl
        from positions p
        ${POSITION_MARKET_JOIN_SQL}
        ${whereClause}
        order by p.token_id, p.id
        for update of p
      )
      update positions p
      set
        side = 'FLAT',
        size = 0,
        realized_pnl = coalesce(target.resolved_realized_pnl, p.realized_pnl),
        unrealized_pnl = case
          when target.resolved_realized_pnl is not null then 0
          else p.unrealized_pnl
        end,
        last_updated_at = now(),
        updated_at = now()
      from target
      where p.id = target.id
    `,
    params,
  );

  return result.rowCount ?? 0;
}

export type SyncWalletPositionsResult = {
  heldTokens: number;
  knownTokens: number;
  upsertedPositions: number;
  flattenedPositions: number;
};

async function readKnownPositionTokenIds(
  pool: Pool,
  venue: Position["venue"],
  ids: string[],
): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const { rows } = await pool.query<{ token_id: string }>(
    `select token_id from unified_tokens where venue = $1 and token_id = any($2::text[])
     union
     select asset_id as token_id from polymarket_asset_bindings where $1 = 'polymarket' and asset_id = any($2::text[])`,
    [venue, ids],
  );
  return new Set(rows.map((row) => row.token_id));
}

export async function syncWalletPositionsFromTokenBalances(
  pool: Pool,
  inputs: {
    userId: string;
    walletAddress: string;
    venue: Position["venue"];
    positionScope?: PositionScope;
    tokenBalances: WalletTokenBalance[];
    tokenIdLike?: string;
    flattenGraceSec?: number;
    protectRecentFlatsSec?: number;
    /** Partial reads may upsert known balances, but cannot prove missing holdings. */
    flattenMissing?: boolean;
    flattenMissingTokenIds?: readonly string[];
    /** From the current background pass, venue-scoped, not a balance cache. */
    followedCatalog?: {
      known: ReadonlySet<string>;
      stage: (name: string) => void;
      remainingMs?: () => number;
    };
    /** Exact ledger namespace whose complete RPC read permits flattening. */
    positionContract?: string;
  },
): Promise<SyncWalletPositionsResult> {
  const walletAddress = normalizeWalletForStorage(inputs.walletAddress);
  const positionScope: PositionScope = inputs.positionScope ?? "own";
  const filteredTokenBalances = inputs.tokenBalances.filter((balance) => {
    const parsed = Number(balance.size);
    return Number.isFinite(parsed) && parsed >= MIN_POSITION_SIZE;
  });
  const heldTokenIds = sortTokenIds(
    filteredTokenBalances.map((b) => b.tokenId),
  );

  const followed =
    positionScope === "followed" && inputs.venue === "polymarket"
      ? inputs.followedCatalog
      : undefined;
  const knownSet =
    followed?.known ??
    (await readKnownPositionTokenIds(pool, inputs.venue, heldTokenIds));
  const knownTokenBalances = sortTokenBalances(
    filteredTokenBalances.filter((b) => knownSet.has(b.tokenId)),
  );

  followed?.stage("portfolio_lock");
  const result = await withPositionMutationLock(
    pool,
    { userId: inputs.userId, venue: inputs.venue },
    async (client: PoolClient) => {
      const observed = inputs.flattenMissingTokenIds;
      const fenced =
        inputs.venue === "limitless" && positionScope === "own"
          ? await listLimitlessProjectionScopes(client, {
              userId: inputs.userId,
              wallet: walletAddress,
              tokenIds: Array.from(
                new Set([...heldTokenIds, ...(observed ?? [])]),
              ),
            })
          : [];
      const projected = new Set(fenced.map((scope) => scope.token_id));
      if (fenced.length && observed?.length) {
        // A provider snapshot can never downgrade a blockchain-backed scope.
        // A differing Base sample wakes the same canonical writer; it does not
        // write here, because this RPC ran outside the position lock.
        const observedSet = new Set(observed);
        const freshScopes = fenced.filter((scope) =>
          observedSet.has(scope.token_id),
        );
        const balances = new Map(
          filteredTokenBalances.map((item) => [
            item.tokenId,
            Number(item.size),
          ]),
        );
        const current = await client.query<{ token_id: string; size: string }>(
          `select token_id,size::text from positions
           where user_id=$1 and venue='limitless' and position_scope='own'
             and lower(wallet_address)=$2 and token_id=any($3::text[])`,
          [
            inputs.userId,
            walletAddress,
            freshScopes.map((scope) => scope.token_id),
          ],
        );
        const sizes = new Map(
          current.rows.map((item) => [item.token_id, Number(item.size)]),
        );
        await wakeLimitlessPositionProjection(
          client,
          freshScopes
            .filter(
              (scope) =>
                (sizes.get(scope.token_id) ?? 0) !==
                (balances.get(scope.token_id) ?? 0),
            )
            .map((scope) => scope.order_id),
        );
      }
      followed?.stage("portfolio_upsert");
      if (followed?.remainingMs)
        await limitPositionStatement(client, followed.remainingMs);
      const upsertedPositions = await upsertLongPositionsInTx(client, {
        userId: inputs.userId,
        walletAddress,
        venue: inputs.venue,
        positionScope,
        positions: knownTokenBalances.filter(
          (balance) => !projected.has(balance.tokenId),
        ),
        protectRecentFlatsSec: inputs.protectRecentFlatsSec,
        skipUnchangedFollowed: Boolean(followed),
      });

      followed?.stage("portfolio_flatten");
      if (followed?.remainingMs)
        await limitPositionStatement(client, followed.remainingMs);
      const heldSet = followed && observed ? new Set(heldTokenIds) : null;
      const missingObserved = heldSet
        ? observed?.filter((id) => !heldSet.has(id))
        : undefined;
      const flattenedPositions =
        inputs.flattenMissing === false || missingObserved?.length === 0
          ? 0
          : await markMissingPositionsFlatInTx(client, {
              userId: inputs.userId,
              walletAddress,
              venue: inputs.venue,
              positionScope,
              heldTokenIds: missingObserved ? [] : heldTokenIds,
              observedTokenIds:
                missingObserved ??
                observed?.filter((token) => !projected.has(token)),
              positionContract: inputs.positionContract,
              tokenIdLike: inputs.tokenIdLike,
              flattenGraceSec: inputs.flattenGraceSec,
            });

      followed?.stage("portfolio_commit");
      return { upsertedPositions, flattenedPositions };
    },
    followed?.remainingMs
      ? {
          beforeAttempt: () => followed.stage("portfolio_lock"),
          remainingMs: followed.remainingMs,
        }
      : undefined,
  );

  return {
    heldTokens: heldTokenIds.length,
    knownTokens: knownTokenBalances.length,
    upsertedPositions: result.upsertedPositions,
    flattenedPositions: result.flattenedPositions,
  };
}

export async function updatePositionMetrics(
  pool: Pool,
  inputs: PositionMetricsInput,
): Promise<void> {
  if (inputs.metrics.length === 0) return;
  const walletAddress = normalizeWalletForStorage(inputs.walletAddress);

  await withPositionMutationLock(
    pool,
    { userId: inputs.userId, venue: inputs.venue },
    async (client) =>
      updatePositionMetricsInTx(client, {
        ...inputs,
        walletAddress,
      }),
  );
}

export async function updatePositionMetricsInTx(
  client: Pick<PoolClient, "query">,
  inputs: PositionMetricsInput,
): Promise<void> {
  const metrics = sortPositionMetrics(inputs.metrics);
  if (metrics.length === 0) return;
  const walletAddress = normalizeWalletForStorage(inputs.walletAddress);

  const tokenIds = metrics.map((metric) => metric.tokenId);
  const averagePrices = metrics.map((metric) => metric.averagePrice);
  const realizedPnls = metrics.map((metric) => metric.realizedPnl);
  const unrealizedPnls = metrics.map((metric) => metric.unrealizedPnl);
  const positionContracts = metrics.map(
    (metric) => metric.positionContract ?? "",
  );

  await client.query(
    `
      with metric_values as (
        select
          token_id,
          average_price,
          realized_pnl,
          unrealized_pnl,
          position_contract
        from unnest(
          $1::text[],
          $2::numeric[],
          $3::numeric[],
          $4::numeric[],
          $8::text[]
        ) as v(token_id, average_price, realized_pnl, unrealized_pnl, position_contract)
        order by token_id
      ),
      target as (
        select
          p.id,
          v.average_price,
          v.realized_pnl,
          v.unrealized_pnl,
          (${RESOLVED_MARKET_SQL}) as resolved_position
        from positions p
        join metric_values v
          on v.token_id = p.token_id
         and v.position_contract = p.position_contract
        ${POSITION_MARKET_JOIN_SQL}
        where p.user_id = $5
          and (p.wallet_address is null or p.wallet_address = $6)
          and p.venue = $7
          and p.position_scope = 'own'
        order by p.token_id, p.id
        for update of p
      )
      update positions p
      set
        average_price = case
          when target.average_price is not null then target.average_price
          when p.size > 0 then p.average_price
          else null
        end,
        realized_pnl = case
          when p.side = 'FLAT'
            and p.size <= 0
            and target.resolved_position
            and coalesce(p.realized_pnl, 0) <> 0
            and coalesce(target.realized_pnl, 0) = 0
            then p.realized_pnl
          else target.realized_pnl
        end,
        unrealized_pnl = target.unrealized_pnl,
        updated_at = now()
      from target
      where p.id = target.id
    `,
    [
      tokenIds,
      averagePrices,
      realizedPnls,
      unrealizedPnls,
      inputs.userId,
      walletAddress,
      inputs.venue,
      positionContracts,
    ],
  );
}
