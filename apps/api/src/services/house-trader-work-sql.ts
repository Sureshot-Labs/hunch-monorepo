// Selection and the final pre-claim check share the same wallet-nonce conflicts.
function conflicts(pending: string, kind: string, token: string) {
  return `(${pending}.kind='setup' or
    (${pending}.kind='withdraw' and (${kind}='withdraw' or coalesce(${pending}.result->>'phase','')<>'sweep')) or
    (${pending}.kind='redeem' and ${kind} in ('setup','withdraw','redeem')) or
    ${pending}.token_id=${token})`;
}
export const houseQueuedWorkSql = `select queued.* from house_trader_actions queued
 where queued.account_user_id=$1 and queued.state='queued'
 and ($2::boolean or queued.kind not in ('buy','sell'))
 and not exists(select 1 from house_trader_actions pending_row
   where pending_row.account_user_id=queued.account_user_id and pending_row.state in ('submitting','submitted')
   and ${conflicts("pending_row", "queued.kind", "queued.token_id")})
 order by case when queued.kind='setup' then -1 when queued.kind='buy' then 1 else 0 end,queued.created_at,queued.id limit 6`;
export const houseClaimConflictSql = `select 1 from house_trader_actions pending_row where pending_row.account_user_id=$1
 and pending_row.state in ('submitting','submitted') and ${conflicts("pending_row", "$2", "$3")} limit 1`;
export const housePositionMarketSql =
  "select title,status,resolved_outcome,coalesce(close_time,expiration_time)<=now() as past_close from unified_markets where id=$1";
