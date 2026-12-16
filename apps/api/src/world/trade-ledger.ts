import type { PoolClient } from "@hunch/infra";
import { ensure } from "./trade-contract.js";
import type { Attempt, Scope } from "./trade-store.js";
import type { activityRows, portfolio } from "./trade-portfolio.js";

// Written once, in the same transaction as the first verified fill.
// Amounts in executions are base units; positions/orders are decimal shares.
export async function publishFill(
  db: PoolClient,
  s: Scope,
  row: Attempt,
  holding: string,
) {
  const t = row.ticket.terms;
  ensure(
    row.state === "filled" && row.signature && row.actualOutput,
    "invalid_world_fill",
  );
  const buy = t.side === "BUY";
  const shares = buy ? row.actualOutput : t.amountRaw;
  const cash = buy ? t.amountRaw : row.actualOutput;
  const key = [s.userId, s.wallet, row.signature];
  const stored = await db.query(
    `insert into orders
   (user_id,wallet_address,venue,venue_order_id,token_id,side,order_type,price,size,status,filled_size,average_fill_price,filled_at,posted_at,last_update,order_payload)
   values ($1,$2,'world',$3,$4,$5,'FOK',case when $6::numeric <= $7::numeric then $6::numeric/$7 end,
     $7::numeric/1000000,'filled',$7::numeric/1000000,$6::numeric/$7,now(),now(),now(),$8)
   on conflict(user_id,wallet_address,venue_order_id) where venue='world' do nothing returning id`,
    [
      ...key,
      t.tokenId,
      t.side,
      cash,
      shares,
      {
        marketId: t.marketId,
        outcome: t.outcome,
        currency: t.currency,
        txSignature: row.signature,
        amountRaw: cash,
      },
    ],
  );
  if (!stored.rowCount) return;
  await db.query(
    `insert into executions(user_id,wallet_address,venue,tx_signature,venue_order_id,unified_market_id,side,outcome,input_mint,output_mint,amount_in,amount_out,input_decimals,output_decimals,status)
 values ($1,$2,'world',$3,$3,$4,$5,$6,$7,$8,$9,$10,6,6,'filled')`,
    [
      ...key,
      t.marketId,
      t.side,
      t.outcome,
      t.inputMint,
      t.outputMint,
      t.amountRaw,
      row.actualOutput,
    ],
  );

  await db.query(
    `insert into positions(user_id,wallet_address,venue,token_id,side,size,average_price,last_updated_at)
 values ($1,$2,'world',$3,case when $7::numeric>0 then 'LONG' else 'FLAT' end,
   $7::numeric/1000000,case when $4 and $7::numeric=$5::numeric then $6::numeric/$5 else null end,now())
 on conflict on constraint positions_user_id_wallet_address_venue_token_id_key do update set
  size=excluded.size,side=excluded.side,
  average_price=case when not $4 then positions.average_price when excluded.size=$5::numeric/1000000 then excluded.average_price
    when excluded.size=positions.size+$5::numeric/1000000 and excluded.size>0
    then (positions.size*positions.average_price+$6::numeric/1000000)/excluded.size else positions.average_price end,
  realized_pnl=case when not $4 and positions.average_price is not null
    then coalesce(positions.realized_pnl,0)+($6::numeric-$5::numeric*positions.average_price)/1000000 else positions.realized_pnl end,
  last_updated_at=now(),updated_at=now()`,
    [s.userId, s.wallet, t.tokenId, buy, shares, cash, holding],
  );
}
type Snapshot = Awaited<ReturnType<typeof portfolio>>;
type Activity = ReturnType<typeof activityRows>["items"][number];

export async function publishBalances(
  db: PoolClient,
  s: Scope,
  positions: Snapshot["positions"],
  events: Activity[],
) {
  // No implicit zero on missing account evidence. Authoritative zeroes must be explicit.
  for (const p of positions) {
    await db.query(
      `insert into positions(user_id,wallet_address,venue,token_id,side,size,average_price,unrealized_pnl,last_updated_at)
     values ($1,$2,'world',$3,case when $4::numeric>0 then 'LONG' else 'FLAT' end,$4::numeric/1000000,$5,$6::numeric/1000000,now())
     on conflict on constraint positions_user_id_wallet_address_venue_token_id_key do update set
      side=excluded.side,size=excluded.size,average_price=coalesce(excluded.average_price,positions.average_price),
      unrealized_pnl=excluded.unrealized_pnl,last_updated_at=now(),updated_at=now()
      where positions.size is distinct from excluded.size or positions.unrealized_pnl is distinct from excluded.unrealized_pnl
        or (excluded.average_price is not null and positions.average_price is distinct from excluded.average_price)`,
      [
        s.userId,
        s.wallet,
        p.tokenId,
        p.sizeRaw,
        p.averagePrice,
        p.unrealizedPnlRaw,
      ],
    );
  }

  for (const ev of events) {
    if (ev.kind === "swap") continue;
    const credited =
      ev.kind === "burn"
        ? "0"
        : ev.receiver === s.wallet
          ? ev.settlementRaw
          : null;
    const accounted = credited === null ? null : ev.realizedPnlRaw;
    const saved = await db.query(
      `insert into world_wallet_events(user_id,wallet_address,event_key,activity_kind,outcome_id,quantity_raw,credited_raw,receiver_address,observed_at,accounted_pnl_raw)
      values ($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9),$10)
      on conflict(user_id,wallet_address,event_key) do update set
       credited_raw=coalesce(world_wallet_events.credited_raw,excluded.credited_raw),
       receiver_address=coalesce(world_wallet_events.receiver_address,excluded.receiver_address),
       accounted_pnl_raw=excluded.accounted_pnl_raw
       where world_wallet_events.accounted_pnl_raw is null
         and (world_wallet_events.receiver_address is null or world_wallet_events.receiver_address=excluded.receiver_address)
         and world_wallet_events.outcome_id=excluded.outcome_id and world_wallet_events.quantity_raw=excluded.quantity_raw
         and world_wallet_events.activity_kind=excluded.activity_kind returning event_key`,
      [
        s.userId,
        s.wallet,
        ev.id,
        ev.kind,
        ev.tokenId,
        ev.sharesRaw,
        credited,
        ev.receiver,
        ev.at,
        accounted,
      ],
    );
    if (saved.rowCount && accounted !== null)
      await db.query(
        `update positions set realized_pnl=coalesce(realized_pnl,0)+$4::numeric/1000000
      where user_id=$1 and wallet_address=$2 and venue='world' and token_id=$3 and position_scope='own'`,
        [s.userId, s.wallet, ev.tokenId, ev.realizedPnlRaw],
      );
  }
}
