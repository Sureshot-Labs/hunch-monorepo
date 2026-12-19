import type { DbQuery } from "../db.js";
import { limitlessHistoryProviderIdSql } from "../repos/limitless-history-receipt-locators.js";
import {
  decodeSocialCursor,
  encodeSocialCursor,
  SocialError,
} from "./social-primitives.js";
import { SOCIAL_NO_BLOCK, SOCIAL_PUBLIC_AUTHOR } from "./social-visibility.js";
import { outcomeLabelOrSide } from "./wallet-intel-helpers.js";

type TradeRow = {
  execution_id: string | null;
  venue: "polymarket" | "limitless" | "world";
  market_id: string;
  event_id: string | null;
  market_title: string;
  outcomes: unknown;
  token_id: string;
  outcome_side: "YES" | "NO";
  trade_side: "BUY" | "SELL";
  price: string;
  shares: string;
  executed_at: string;
};

// Stream exact market lookups in page order, stopping once the page is full.
// Missing mappings are skipped, not returned as non-navigable executions.
// Keep the profile, block and hide checks in the same snapshot.
// Wallet intel holding deltas are not executions and are never substituted.
export const socialProfileTradesSql = `
  with visible_profile as materialized (
    select u.id from users u
    where u.id=$2::uuid and ${SOCIAL_PUBLIC_AUTHOR} and ${SOCIAL_NO_BLOCK}
  ),
  linked_addresses as materialized (
    select distinct lower(w.wallet_address) as address
    from user_wallets w join visible_profile vp on vp.id=w.user_id
    where w.is_verified and w.wallet_type='ethereum'
  ),
  visible_orders as materialized (
    select o.id, o.user_id, o.venue, o.token_id, o.side, o.status,
      o.filled_at, o.filled_size, o.average_fill_price,
      o.size, o.price, o.venue_order_id, o.order_hash, o.order_payload,
      lower(o.wallet_address) as settlement_address,
      lower(o.signer_address) as signer_address
    from visible_profile vp join orders o on o.user_id=vp.id
    where o.venue in ('polymarket','limitless') and o.token_id is not null
      and exists (select 1 from linked_addresses a
        where a.address in (lower(o.wallet_address),lower(o.signer_address)))
      and not exists (
        select 1 from positions hidden
        where hidden.user_id=o.user_id and hidden.position_scope='own'
          and hidden.venue=o.venue and hidden.token_id=o.token_id
          and hidden.is_hidden and hidden.hidden_reason is distinct from 'auto_lost'
          and (nullif(hidden.wallet_address,'') is null
            or lower(hidden.wallet_address) in (lower(o.wallet_address),lower(o.signer_address)))
      )
  ),
  detected_executions as (
    -- Solana ownership is case-sensitive. Only a journalled venue fill is public:
    -- never a balance delta, a conversion, or a submitted attempt.
    select wo.id as execution_id,wo.venue,wo.token_id,wo.side as trade_side,
      wo.average_fill_price as price,wo.filled_size as shares,wo.filled_at as executed_at,0 as precedence
    from visible_profile vp join orders wo on wo.user_id=vp.id and wo.venue='world'
    join world_trade_attempts wa on wa.tx_signature=wo.venue_order_id and wa.trade_state='filled'
      and wa.user_id=wo.user_id and wa.wallet_address=wo.wallet_address
      and 'world:'||wa.outcome_mint=wo.token_id and not (wa.attempt_data->'terms' ? 'cashConversion')
    where wo.status='filled' and wo.filled_at is not null
      and exists (select 1 from user_wallets sw where sw.user_id=vp.id and sw.is_verified
        and sw.wallet_type='solana' and sw.wallet_address=wo.wallet_address)
      and not exists (select 1 from positions hp where hp.user_id=vp.id and hp.position_scope='own'
        and hp.venue='world' and hp.token_id=wo.token_id and hp.is_hidden and hp.hidden_reason is distinct from 'auto_lost'
        and (nullif(hp.wallet_address,'') is null or hp.wallet_address=wo.wallet_address))
    union all
    select f.id as execution_id, o.venue, o.token_id,
      f.fill_side as trade_side, f.fill_price as price, f.fill_size as shares,
      f.filled_at as executed_at, 0 as precedence
    from visible_orders o join order_fills f on f.order_id=o.id
    where o.venue='polymarket'
      and (f.provider_status in ('MINED','CONFIRMED')
        or (f.provider_status is null and f.venue_trade_id is not null
          and o.status in ('filled','partially_filled')))
    union all
    select md5(jsonb_build_array(
        'limitless', o.user_id, o.settlement_address, o.token_id, o.side,
        case when o.venue_order_id like 'history:%'
          then coalesce(nullif(${limitlessHistoryProviderIdSql("o.order_payload")},''),o.venue_order_id)
          else coalesce(nullif(o.venue_order_id,''),o.id::text) end
      )::text)::uuid as execution_id, o.venue, o.token_id,
      o.side as trade_side,
      case when o.venue_order_id like 'history:%' then coalesce(o.average_fill_price,o.price)
        else o.average_fill_price end as price,
      case when o.venue_order_id like 'history:%' then coalesce(nullif(o.filled_size,0),o.size)
        else o.filled_size end as shares,
      o.filled_at as executed_at,
      case when o.venue_order_id like 'history:%' then 1 else 0 end as precedence
    from visible_orders o
    where o.venue='limitless' and o.filled_at is not null
      and o.status in ('filled','partially_filled','cancelled')
      and (o.venue_order_id not like 'history:%'
        or (o.status='filled' and o.order_hash ~* '^0x[0-9a-f]{64}$'))
  ),
  distinct_executions as (
    select distinct on (execution_id) execution_id, venue, token_id,
      trade_side, price, shares, executed_at
    from detected_executions
    where trade_side in ('BUY','SELL') and price>0 and price<=1
      and shares>0 and shares<'Infinity'::numeric
    order by execution_id, precedence, executed_at desc, price, shares
  )
  select page.execution_id, page.venue, page.market_id, page.event_id,
    page.market_title, page.outcomes, page.token_id, page.outcome_side,
    page.trade_side, page.price::text, page.shares::text,
    to_char(page.executed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as executed_at
  from visible_profile vp
  left join lateral (
    select e.*, mapped.*
    from (
      select * from distinct_executions d
      where ($3::timestamptz is null or (d.executed_at,d.execution_id)<($3::timestamptz,$4::uuid))
      order by d.executed_at desc, d.execution_id desc
      offset 0
    ) e
    join lateral (
      select m.id as market_id, m.event_id, m.title as market_title,
        m.outcomes, t.outcome_side
      from unified_market_tokens t join unified_markets m on m.id=t.market_id
      where t.token_id=e.token_id and t.venue=e.venue and m.venue=e.venue
        and t.outcome_side in ('YES','NO')
      limit 1
    ) mapped on true
    order by e.executed_at desc, e.execution_id desc
    limit $5
  ) page on true
  order by page.executed_at desc, page.execution_id desc
`;

export async function listSocialProfileTrades(
  db: DbQuery,
  viewerId: string | null,
  profileId: string,
  input: { limit: number; cursor?: string },
) {
  const scope = `profile-trades:${profileId.toLowerCase()}`;
  const cursor = decodeSocialCursor(input.cursor, scope);
  if (cursor && cursor.kind !== "trade")
    throw new SocialError("invalid_cursor");
  const { rows } = await db.query<TradeRow>(socialProfileTradesSql, [
    viewerId,
    profileId,
    cursor?.timestamp ?? null,
    cursor?.id ?? null,
    input.limit + 1,
  ]);
  if (!rows.length) throw new SocialError("profile_not_found", 404);
  const items = rows
    .flatMap((row) =>
      row.execution_id === null
        ? []
        : [
            {
              id: row.execution_id,
              venue: row.venue,
              marketId: row.market_id,
              eventId: row.event_id,
              marketTitle: row.market_title,
              tokenId: row.token_id,
              outcomeSide: row.outcome_side,
              outcomeLabel: outcomeLabelOrSide(row.outcomes, row.outcome_side),
              side: row.trade_side,
              price: row.price,
              shares: row.shares,
              executedAt: row.executed_at,
            },
          ],
    )
    .slice(0, input.limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      last && rows.length > input.limit
        ? encodeSocialCursor({
            scope,
            kind: "trade",
            timestamp: last.executedAt,
            id: last.id,
          })
        : null,
    // Neither account cache promises full backfill of off-platform executions.
    coverage: {
      status: "partial" as const,
      basis: "detected_executions" as const,
    },
  };
}
