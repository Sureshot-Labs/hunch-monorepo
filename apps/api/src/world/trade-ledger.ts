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
  blockTime?: number,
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
     $7::numeric/1000000,'filled',$7::numeric/1000000,$6::numeric/$7,to_timestamp($9),now(),now(),$8)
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
      blockTime ?? null,
    ],
  );
  if (!stored.rowCount) return;
  await db.query(
    `update world_trade_attempts set fill_delivery_due_at=now()
    where user_id=$1 and wallet_address=$2 and tx_signature=$3 and trade_state='filled'`,
    key,
  );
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

  // The generic observer cannot interpret Solana orders. This transaction
  // has already validated the exact World fill, including both token legs.
  if (buy) {
    await db.query(
      "update orders set verified_buy_due_at=null where venue='world' and user_id=$1 and wallet_address=$2 and venue_order_id=$3",
      key,
    );
    await db.query(
      "update executions set verified_buy_due_at=null where venue='world' and user_id=$1 and wallet_address=$2 and tx_signature=$3",
      key,
    );
  }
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
export type Payout = Pick<
  Activity,
  | "kind"
  | "id"
  | "tokenId"
  | "sharesRaw"
  | "receiver"
  | "at"
  | "creditedRaw"
  | "realizedPnlRaw"
>;

// A receipt proves a wallet delta, not how to split it between several events.
async function rejectAmbiguousCredits(
  db: PoolClient,
  s: Scope,
  events: Payout[],
) {
  const credited = events.filter(
    (ev) => ev.kind === "redeem" && ev.creditedRaw !== null,
  );
  if (!credited.length) return;
  const { rows } = await db.query<{ event_key: string }>(
    `
    select event_key from world_wallet_events
    where user_id=$1 and wallet_address=$2 and activity_kind='redeem'
      and split_part(event_key,':',2)=any($3::text[])
  `,
    [s.userId, s.wallet, credited.map((ev) => ev.id.split(":")[1])],
  );
  const keys = new Set([
    ...rows.map((r) => r.event_key),
    ...events.filter((e) => e.kind === "redeem").map((e) => e.id),
  ]);
  for (const row of credited) {
    if (
      [...keys].some(
        (id) => id !== row.id && id.split(":")[1] === row.id.split(":")[1],
      )
    )
      row.creditedRaw = null;
  }
}
export async function publishBalances(
  db: PoolClient,
  s: Scope,
  positions: Snapshot["positions"],
  events: Payout[],
) {
  await rejectAmbiguousCredits(db, s, events);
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

  // A provisional P&L belongs to that exact payout, not to an older
  // quantity/recipient that happened to have the same provider event key.
  const verifiedPnlSql = `coalesce(excluded.pending_pnl_raw,case
    when world_wallet_events.quantity_raw=excluded.quantity_raw
     and world_wallet_events.receiver_address is not distinct from excluded.receiver_address
    then world_wallet_events.pending_pnl_raw end)`;
  for (const ev of events) {
    if (ev.kind === "swap") continue;
    const credited =
      ev.kind === "burn"
        ? "0"
        : ev.receiver === s.wallet
          ? ev.creditedRaw
          : null;
    const accounted = credited === null ? null : ev.realizedPnlRaw;
    const saved = await db.query(
      `insert into world_wallet_events(user_id,wallet_address,event_key,activity_kind,outcome_id,quantity_raw,credited_raw,receiver_address,observed_at,accounted_pnl_raw,pending_pnl_raw)
      values ($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9),$10,$11)
      on conflict(user_id,wallet_address,event_key) do update set
       credited_raw=coalesce(world_wallet_events.credited_raw,excluded.credited_raw),
       quantity_raw=excluded.quantity_raw,
       receiver_address=coalesce(excluded.receiver_address,world_wallet_events.receiver_address),
       pending_pnl_raw=${verifiedPnlSql},
       accounted_pnl_raw=case when excluded.credited_raw is not null then ${verifiedPnlSql} end
       where world_wallet_events.accounted_pnl_raw is null
         and world_wallet_events.outcome_id=excluded.outcome_id
         and (((world_wallet_events.receiver_address is null or world_wallet_events.receiver_address=excluded.receiver_address)
                and world_wallet_events.quantity_raw=excluded.quantity_raw)
              or (excluded.activity_kind='redeem' and excluded.credited_raw is not null
                and world_wallet_events.credited_raw is null and excluded.receiver_address=excluded.wallet_address))
         and world_wallet_events.activity_kind=excluded.activity_kind returning accounted_pnl_raw`,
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
        ev.realizedPnlRaw,
      ],
    );
    const realized = saved.rows[0]?.accounted_pnl_raw;
    if (realized != null)
      await db.query(
        `update positions set realized_pnl=coalesce(realized_pnl,0)+$4::numeric/1000000
      where user_id=$1 and wallet_address=$2 and venue='world' and token_id=$3 and position_scope='own'`,
        [s.userId, s.wallet, ev.tokenId, realized],
      );
  }
}
