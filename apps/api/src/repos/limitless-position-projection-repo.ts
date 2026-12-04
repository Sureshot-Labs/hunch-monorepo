import type { PoolClient } from "@hunch/infra";

/** Same transaction as recording the fill. No RPC or position mutation here. */
export async function enqueueLimitlessPositionProjection(
  client: Pick<PoolClient, "query">,
  orderId: string,
): Promise<void> {
  await client.query(
    `insert into limitless_position_projection_jobs (order_id)
     values ($1) on conflict (order_id) do nothing`,
    [orderId],
  );
}

export async function wakeLimitlessPositionProjection(
  client: Pick<PoolClient, "query">,
  ids: string[],
  options: { historyEvidence?: boolean } = {},
): Promise<void> {
  if (!ids.length) return;
  await client.query(
    `update limitless_position_projection_jobs
       set due_at=case when lease_token is null then now() else due_at end,
           attempts=case when due_at is null then 0 else attempts end,
           wake_generation=wake_generation+1
       where order_id=any($1::uuid[]) and
         (case when $2::boolean then last_error_code in ('legacy_sell_waiting_for_history','legacy_sell_receipt_pending') or lease_token is not null
               else due_at is null or due_at>now() end)`,
    [ids, options.historyEvidence === true],
  );
}

export async function advanceLimitlessPositionWatermark(
  client: Pick<PoolClient, "query">,
  scope: { userId: string; wallet: string; tokenId: string; block: number },
): Promise<void> {
  await client.query(
    `update limitless_position_projection_jobs job_row
       set observed_block=greatest(job_row.observed_block,$4::bigint)
       from orders scope_order
       where scope_order.id=job_row.order_id and scope_order.user_id=$1
         and scope_order.venue='limitless' and lower(scope_order.wallet_address)=lower($2)
         and scope_order.token_id=$3 and (job_row.observed_block is null or job_row.observed_block<$4)`,
    [scope.userId, scope.wallet, scope.tokenId, scope.block],
  );
}

export async function listLimitlessProjectionScopes(
  client: Pick<PoolClient, "query">,
  scope: { userId: string; wallet: string; tokenIds: readonly string[] },
): Promise<{ token_id: string; order_id: string; observed_block: string }[]> {
  if (!scope.tokenIds.length) return [];
  const { rows } = await client.query<{
    token_id: string;
    order_id: string;
    observed_block: string;
  }>(
    `select distinct on (scope_order.token_id) scope_order.token_id,
             job_row.order_id, job_row.observed_block::text
       from orders scope_order
       join limitless_position_projection_jobs job_row on job_row.order_id=scope_order.id
       where scope_order.user_id=$1 and scope_order.venue='limitless'
         and lower(scope_order.wallet_address)=lower($2)
         and scope_order.token_id=any($3::text[])
         and job_row.observed_block is not null
       order by scope_order.token_id, job_row.observed_block desc, job_row.order_id`,
    [scope.userId, scope.wallet, scope.tokenIds],
  );
  return rows;
}

export async function usesLimitlessExactPositionProjection(
  client: Pick<PoolClient, "query">,
  scope: { userId: string; wallet: string; tokenId: string; orderId: string },
): Promise<boolean> {
  const { rows } = await client.query<{ exact_projection: boolean }>(
    `select exists(
       select 1 from orders scope_order
       join limitless_position_projection_jobs job_row on job_row.order_id=scope_order.id
       where scope_order.user_id=$1 and scope_order.venue='limitless'
         and lower(scope_order.wallet_address)=lower($2)
         and scope_order.token_id=$3
         and (scope_order.id=$4 or job_row.observed_block is not null)
     ) as exact_projection`,
    [scope.userId, scope.wallet, scope.tokenId, scope.orderId],
  );
  return rows[0]?.exact_projection === true;
}
