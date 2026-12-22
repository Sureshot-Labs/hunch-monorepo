import {
  dueWorldCopies,
  retainWorldCopy,
  finishWorldCopy,
  failWorldCopy,
} from "./trade-copy.js";
import { FundingPersistenceError } from "../funding/persistence/funding-operation-repository.js";
import { consumeWorldBuyFunding } from "../funding/persistence/funding-evidence-repository.js";
import { buildFundingTradeConsumerIntent } from "../funding/persistence/funding-trade-consumer-intent.js";
import { stableWalletAssetLocationIdentity } from "../account-value/canonical.js";
import { fundingReservationHoldSql } from "../funding/persistence/source-reservation-hold.js";
import { SOLANA_NATIVE } from "../funding-providers/relay/rehearsal.js";
import { publishFill, publishBalances, type Payout } from "./trade-ledger.js";
import { tx, type Pool, type PoolClient } from "@hunch/infra";
import type { WalletBudget } from "./trade-policy.js";
import { ensure, type Terms, WorldError } from "./trade-contract.js";

export type Ticket = {
  // Only for retired, never-dispatched attempts. Do not persist provider errors.
  stopReason?: "quote_expired" | "simulation_not_ready" | "preflight_failed";
  terms: Terms;
  transaction: string;
  messageHash: string;
  lastValidBlockHeight: number;
  minOutAmount: string;
  outAmount: string;
  cashLeg?: string;
  contextSlot?: number;
  requiredLamports?: string;
  userIndex: number;
};
export type Attempt = {
  signature: string | null;
  actualOutput: string | null;
} & (
  | { state: "prepared"; ticket: Ticket }
  | {
      state:
        | "submitted"
        | "filled"
        | "failed"
        | "expired"
        | "review"
        | "reviewed";
      ticket: Omit<Ticket, "transaction"> & { transaction?: never };
    }
);
export type Scope = { userId: string; wallet: string };
export type Outcome =
  | { state: "failed" | "review" }
  | { state: "filled"; amount: string; blockTime?: number };

const cols = `attempt_data as ticket, trade_state as state, tx_signature as signature, actual_output::text as "actualOutput"`;
const where = "user_id=$1 and wallet_address=$2 and request_id=$3";
const args = (s: Scope, id: string) => [s.userId, s.wallet, id];
const unsignedPreparation = `trade_state='prepared' and tx_signature is null
  and jsonb_typeof(attempt_data->'lastValidBlockHeight')='number'`;
function locations(s: Scope, mints: string[]) {
  return mints
    .map((assetId) => {
      const asset = {
        assetId,
        networkId: "solana:mainnet",
        decimals: assetId === SOLANA_NATIVE ? 9 : 6,
      };
      const { locationId } = stableWalletAssetLocationIdentity({
        accountId: s.userId,
        address: s.wallet,
        asset,
        balanceClass: "wallet",
      });
      return {
        assetId,
        locationId,
        key: [
          "funding-source-reservation",
          s.userId,
          locationId,
          asset.networkId,
          assetId,
        ].join(":"),
      };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}
export async function lockWorldPrincipal(
  client: Pick<PoolClient, "query">,
  s: Scope,
) {
  // Same ordering as funding commit: actor/verified wallet before
  // source locks. A revoked wallet can never cross the dispatch fence.
  const principal = await client.query(
    `select linked.id from users owner_row
            join user_wallets linked on linked.user_id=owner_row.id
            where owner_row.id=$1 and owner_row.is_active and linked.wallet_type='solana'
              and linked.is_verified and linked.wallet_address=$2
            for update of owner_row,linked`,
    [s.userId, s.wallet],
  );
  ensure(principal.rows.length === 1, "not_allowed");
}
export async function lockWorldSources(
  client: Pick<PoolClient, "query">,
  s: Scope,
  mints: string[],
) {
  const sources = locations(s, mints);
  for (const source of sources)
    await client.query(
      "select pg_advisory_xact_lock(hashtextextended($1, 0))",
      [source.key],
    );
  return sources;
}
export async function worldReservedBalances(
  s: Scope,
  mints: string[],
  client: Pick<PoolClient, "query">,
  own?: Terms,
) {
  const locationIds = locations(s, mints).map((d) => d.locationId);
  const { rows } = await client.query<{ asset_id: string; held_raw: string }>(
    `
       select asset_id, sum(raw_amount::numeric)::text as held_raw
       from balance_reservations
       where user_id=$1 and location_id=any($2::text[]) and network_id='solana:mainnet'
          and mode in ('subtract_available','settled_for_consumer') and state='active'
          and ${fundingReservationHoldSql("balance_reservations")}
          and not (mode='settled_for_consumer' and $3::uuid is not null and id=$3 and operation_id=$4)
       group by asset_id
       union all
       select source_mint,source_raw::text from world_network_payments
       where wallet_address=$5 and payment_state='pending'
       union all
       select $6::text,fee_lamports::text from world_network_payments
       where wallet_address=$5 and payment_state='pending'
       union all
       select attempt_data->'terms'->>'inputMint',sum((attempt_data->'terms'->>'amountRaw')::numeric)::text
       from world_trade_attempts where wallet_address=$5 and trade_state='submitted'
       group by attempt_data->'terms'->>'inputMint'
       union all
       select $6::text,coalesce(sum((attempt_data->>'heldLamports')::numeric),0)::text
       from world_trade_attempts where wallet_address=$5 and trade_state='submitted'
    `,
    [
      s.userId,
      locationIds,
      own?.fundingReservationId ?? null,
      own?.fundingOperationId ?? null,
      s.wallet,
      SOLANA_NATIVE,
    ],
  );
  const totals = new Map<string, bigint>();
  for (const row of rows)
    totals.set(
      row.asset_id,
      (totals.get(row.asset_id) ?? 0n) + BigInt(row.held_raw),
    );
  return (mint: string) => totals.get(mint) ?? 0n;
}

export function tradeStore(pool: Pool) {
  // Separate statements under READ COMMITTED: never authorize using a snapshot
  // taken before a concurrent review release, even across linked user accounts.
  function locked<T>(s: Scope, fn: (client: PoolClient) => Promise<T>) {
    return tx(pool, async (client) => {
      await client.query(
        "select pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["world:" + s.wallet],
      );
      return fn(client);
    });
  }
  async function revision(s: Scope, db: Pick<PoolClient, "query"> = pool) {
    const { rows } = await db.query<{ revision_value: string }>(
      `select greatest((select debit_revision from world_trade_attempts where wallet_address=$1 and debit_revision is not null order by debit_revision desc limit 1),(select sync_revision from world_wallet_sync where wallet_address=$1))::text as revision_value`,
      [s.wallet],
    );
    return rows[0]?.revision_value ?? "0";
  }
  async function find(s: Scope, id: string) {
    const { rows } = await pool.query<Attempt>(
      `select ${cols} from world_trade_attempts where ${where}`,
      args(s, id),
    );
    return rows[0] ?? null;
  }
  const held = (
    s: Scope,
    mints: string[],
    client: Pick<PoolClient, "query"> = pool,
    own?: Terms,
  ) => worldReservedBalances(s, mints, client, own);
  return {
    held,
    find,
    revision,
    async pending(s: Scope, mint: string) {
      const result = await pool.query<{ id: string }>(
        `select request_id as id from world_trade_attempts where
       user_id=$1 and wallet_address=$2 and outcome_mint=$3 and trade_state in ('submitted','review')`,
        [s.userId, s.wallet, mint],
      );
      return result.rows[0]?.id ?? null;
    },
    async save(s: Scope, ticket: Ticket) {
      const t = ticket.terms;
      ensure(t.wallet === s.wallet, "wallet_mismatch");
      const result = await pool.query<Attempt>(
        `insert into world_trade_attempts
       (user_id,wallet_address,request_id,market_id,outcome_mint,attempt_data)
       values ($1,$2,$3,$4,$5,$6) on conflict (user_id,request_id) do nothing returning ${cols}`,
        [
          ...args(s, t.requestId),
          t.marketId,
          t.tokenId.slice(6),
          JSON.stringify(ticket),
        ],
      );
      const row = result.rows[0] ?? (await find(s, t.requestId));
      ensure(row, "request_conflict");
      return row;
    },
    async hasUnsignedPreparations() {
      const result = await pool.query(
        `select 1 from world_trade_attempts where ${unsignedPreparation} limit 1`,
      );
      return result.rows.length > 0;
    },
    async expireUnsignedBefore(finalizedHeight: number) {
      if (!Number.isSafeInteger(finalizedHeight) || finalizedHeight <= 0)
        throw new Error("Invalid finalized block height");
      // Same row lock as claim(). Never wait on, or modify, an in-flight submit.
      const result = await pool.query(
        `with expired_preparations as (
           select user_id,request_id from world_trade_attempts
           where ${unsignedPreparation}
             and attempt_data->'lastValidBlockHeight' < to_jsonb($1::bigint)
           order by attempt_data->'lastValidBlockHeight',user_id,request_id
           limit 50 for update skip locked
         )
         update world_trade_attempts wa set trade_state='expired',updated_at=now(),
           attempt_data=(wa.attempt_data-'transaction') || '{"stopReason":"quote_expired"}'::jsonb
         from expired_preparations ep
         where wa.user_id=ep.user_id and wa.request_id=ep.request_id
           and wa.trade_state='prepared' and wa.tx_signature is null`,
        [finalizedHeight],
      );
      return result.rowCount ?? 0;
    },
    async expire(
      s: Scope,
      id: string,
      reason: NonNullable<Ticket["stopReason"]>,
    ) {
      await pool.query(
        `update world_trade_attempts set trade_state='expired',updated_at=now(),
         attempt_data=(attempt_data-'transaction') || jsonb_build_object('stopReason',$4::text)
       where ${where} and trade_state='prepared'`,
        [...args(s, id), reason],
      );
    },
    async acknowledge(s: Scope, id: string) {
      await locked(s, async (client) => {
        await client.query(
          `update world_trade_attempts set trade_state='reviewed',review_released_at=clock_timestamp(),updated_at=now()
         where ${where} and trade_state='review'`,
          args(s, id),
        );
      });
    },
    async claim(
      s: Scope,
      id: string,
      signature: string,
      hash: string,
      t: Terms,
      available: WalletBudget & { revision: string; approvedUntil: number },
    ) {
      try {
        const result = await locked(s, async (client) => {
          const attempt = await client.query(
            `select 1 from world_trade_attempts where ${where} and trade_state='prepared' for update`,
            args(s, id),
          );
          if (!attempt.rowCount) return { rowCount: 0 };
          ensure(
            (await revision(s, client)) === available.revision,
            "world_budget_changed",
          );
          await lockWorldPrincipal(client, s);
          const debitLocations = await lockWorldSources(client, s, [
            t.inputMint,
            SOLANA_NATIVE,
          ]);

          if (t.fundingOperationId && t.fundingReservationId) {
            const locationId = debitLocations.find(
              (d) => d.assetId === t.inputMint,
            )?.locationId;
            ensure(locationId, "world_budget_changed");
            await consumeWorldBuyFunding(client, {
              ...s,
              locationId,
              requestId: id,
              link: {
                operationId: t.fundingOperationId,
                reservationId: t.fundingReservationId,
              },
              intent: buildFundingTradeConsumerIntent({
                venueId: "world",
                marketId: t.marketId,
                marketContextId: t.tokenId.slice(6),
                spend: {
                  raw: t.amountRaw,
                  asset: {
                    networkId: "solana:mainnet",
                    assetId: t.inputMint,
                    decimals: 6,
                  },
                },
              }),
            });
          }
          // Own reservation was consumed above. Read remaining holds again under the debit locks.
          const reserved = await held(s, [t.inputMint, SOLANA_NATIVE], client);
          ensure(
            available.spendableRaw - reserved(t.inputMint) >=
              BigInt(t.amountRaw),
            "insufficient_balance",
          );
          ensure(
            available.availableLamports - reserved(SOLANA_NATIVE) >=
              available.requiredLamports,
            "insufficient_gas",
          );
          const claimed = await client.query(
            `update world_trade_attempts set trade_state='submitted',tx_signature=$4,updated_at=now(),
         attempt_data=(attempt_data-'transaction')||jsonb_build_object('heldLamports',$6::text,'heldLocations',to_jsonb($8::text[]))
         where ${where} and trade_state='prepared' and attempt_data->>'messageHash'=$5
           and extract(epoch from clock_timestamp())*1000 < $7::numeric
         and not exists (select 1 from world_trade_attempts prior_attempt
           where prior_attempt.wallet_address=$2 and prior_attempt.outcome_mint=world_trade_attempts.outcome_mint
             and prior_attempt.review_released_at >= world_trade_attempts.created_at)
`,
            [
              ...args(s, id),
              signature,
              hash,
              available.requiredLamports.toString(),
              available.approvedUntil,
              debitLocations.map((d) => d.locationId),
            ],
          );
          if (t.fundingOperationId)
            ensure(claimed.rowCount === 1, "funding_conflict");
          if (claimed.rowCount && t.handoffId) {
            const { claimWorldHandoff } = await import("./telegram-claim.js");
            await claimWorldHandoff(client, s, t, signature);
          }
          if (claimed.rowCount && t.sourceRef)
            await retainWorldCopy(client, s, t, signature, hash);
          return claimed;
        });
        return result.rowCount === 1;
      } catch (e) {
        if (e instanceof FundingPersistenceError && t.fundingOperationId)
          throw new WorldError("funding_conflict");
        if (e && typeof e === "object" && "code" in e && e.code === "23505")
          throw new WorldError("attempt_in_progress");
        throw e;
      }
    },
    async observe(
      s: Scope,
      id: string,
      signature: string,
      outcome: Outcome | null,
      snapshot?: { version: string; holding: string },
    ) {
      const result = await locked(s, async (client) => {
        if (
          outcome?.state === "filled" &&
          (!snapshot || (await revision(s, client)) !== snapshot.version)
        ) {
          const existing = await client.query<Attempt>(
            `select ${cols} from world_trade_attempts where ${where} and trade_state in ('filled','failed')`,
            args(s, id),
          );
          ensure(existing.rowCount, "world_budget_changed");
          return existing;
        }
        const updated = await client.query<Attempt>(
          `update world_trade_attempts
       set debit_revision=case when $5::text is not null and trade_state<>$5 and not (trade_state='reviewed' and $5='review')
            then nextval('world_trade_debit_revision') else debit_revision end,
           trade_state=case when trade_state='reviewed' and $5='review' then trade_state
            else coalesce($5,trade_state) end,actual_output=$6,updated_at=now()
       where ${where} and tx_signature=$4 and trade_state in ('submitted','review','reviewed')
       returning ${cols}`,
          [
            ...args(s, id),
            signature,
            outcome?.state ?? null,
            outcome?.state === "filled" ? outcome.amount : null,
          ],
        );
        const row = updated.rows[0];
        if (
          row?.state === "filled" &&
          snapshot &&
          !row.ticket.terms.cashConversion
        )
          await publishFill(
            client,
            s,
            row,
            snapshot.holding,
            outcome?.state === "filled" ? outcome.blockTime : undefined,
          );
        if (
          row?.ticket.terms.handoffId &&
          (row.state === "filled" || row.state === "failed")
        ) {
          const { finishWorldHandoff } = await import("./telegram-claim.js");
          await finishWorldHandoff(
            client,
            s,
            row.ticket.terms.handoffId,
            signature,
            row.state,
          );
        }
        if (row?.ticket.terms.sourceRef) {
          if (row.state === "filled" && outcome?.state === "filled")
            await finishWorldCopy(client, s, signature, outcome.blockTime);
          if (row.state === "failed") await failWorldCopy(client, s, signature);
        }
        return updated;
      });
      return result.rows[0] ?? (await find(s, id));
    },

    async priorCredits(s: Scope, ids: string[]) {
      if (!ids.length) return [];
      const result = await pool.query<{
        id: string;
        tokenId: string;
        sharesRaw: string;
        creditedRaw: string;
      }>(
        `select event_key as id,outcome_id as "tokenId",quantity_raw::text as "sharesRaw",credited_raw::text as "creditedRaw"
         from world_wallet_events ev where user_id=$1 and wallet_address=$2 and event_key=any($3::text[])
         and activity_kind='redeem' and receiver_address=wallet_address and credited_raw is not null
         and not exists (select 1 from world_wallet_events sibling where sibling.user_id=ev.user_id
           and sibling.wallet_address=ev.wallet_address and sibling.activity_kind='redeem'
           and split_part(sibling.event_key,':',2)=split_part(ev.event_key,':',2) and sibling.event_key<>ev.event_key)`,
        [s.userId, s.wallet, ids],
      );
      return result.rows;
    },
    async duePayouts() {
      // Only claim a receipt lookup. No transaction or user operation is resumed.
      const result = await pool.query<Scope & Payout & { signature: string }>(`
        with receipt_batch as (
          select user_id,wallet_address,event_key from world_wallet_events
          where activity_kind='redeem' and credited_raw is null and receiver_address=wallet_address
            and (receipt_retry_at is null or receipt_retry_at<=now())
          order by receipt_retry_at nulls first,user_id,wallet_address,event_key
          limit 4 for update skip locked
        ), scheduled_receipts as (
          update world_wallet_events ev set receipt_retry_at=now()+interval '2 minutes'
          from receipt_batch batch where ev.user_id=batch.user_id and ev.wallet_address=batch.wallet_address
            and ev.event_key=batch.event_key
          returning ev.*
        )
        select ev.user_id as "userId",ev.wallet_address as wallet,ev.event_key as id,
          split_part(ev.event_key,':',2) as signature,ev.outcome_id as "tokenId",ev.quantity_raw::text as "sharesRaw",
          ev.receiver_address as receiver,ev.activity_kind as kind,extract(epoch from ev.observed_at)::float8 as "at",
          ev.pending_pnl_raw::text as "realizedPnlRaw",ev.credited_raw::text as "creditedRaw"
        from scheduled_receipts ev where not exists (
          select 1 from world_wallet_events sibling where sibling.user_id=ev.user_id
            and sibling.wallet_address=ev.wallet_address and sibling.activity_kind='redeem'
            and split_part(sibling.event_key,':',2)=split_part(ev.event_key,':',2) and sibling.event_key<>ev.event_key
        )`);
      return result.rows;
    },
    async saveCredit(s: Scope, item: Payout) {
      await locked(s, async (client) => {
        const pending = await client.query(
          `select pending_pnl_raw::text as pending_pnl from world_wallet_events where user_id=$1 and wallet_address=$2
           and event_key=$3 and credited_raw is null and receiver_address=wallet_address and activity_kind='redeem'
           and not exists (select 1 from world_wallet_events sibling where sibling.user_id=$1 and sibling.wallet_address=$2
             and sibling.activity_kind='redeem' and split_part(sibling.event_key,':',2)=split_part($3,':',2) and sibling.event_key<>$3)
           for update`,
          [s.userId, s.wallet, item.id],
        );
        if (pending.rows[0])
          await publishBalances(
            client,
            s,
            [],
            [{ ...item, realizedPnlRaw: pending.rows[0].pending_pnl }],
          );
      });
    },
    async sync(
      s: Scope,
      version: string,
      ...data: [
        Parameters<typeof publishBalances>[2],
        Parameters<typeof publishBalances>[3],
      ]
    ) {
      return locked(s, async (client) => {
        ensure((await revision(s, client)) === version, "world_budget_changed");
        await publishBalances(client, s, ...data);
        await client.query(
          `insert into world_wallet_sync(wallet_address) values($1) on conflict(wallet_address) do update set sync_revision=excluded.sync_revision,updated_at=now()`,
          [s.wallet],
        );
      });
    },
    async markets(ids: string[]) {
      if (!ids.length) return [];
      const result = await pool.query<{
        marketId: string;
        eventId: string;
        tokenId: string;
        title: string;
        outcome: string;
      }>(
        `
       select id as "marketId",event_id as "eventId",title,token_yes as "tokenId",'YES' as outcome
       from unified_markets where venue='world' and token_yes=any($1::text[])
       union all
       select id as "marketId",event_id as "eventId",title,token_no as "tokenId",'NO' as outcome
       from unified_markets where venue='world' and token_no=any($1::text[])`,
        [ids],
      );
      return result.rows;
    },
    async recent(s: Scope) {
      const result = await pool.query<Attempt>(
        `select ${cols} from world_trade_attempts
       where user_id=$1 and wallet_address=$2 and trade_state in ('filled','submitted','review','reviewed')
       and (trade_state in ('submitted','review') or not (attempt_data->'terms' ? 'cashConversion'))
       order by (trade_state in ('submitted','review')) desc,updated_at desc,request_id limit 101`,
        [s.userId, s.wallet],
      );
      return result.rows;
    },
    dueCopies: () => dueWorldCopies(pool),
    async repairCopy(s: Scope, signature: string, observation: Outcome | null) {
      return locked(s, (db) =>
        observation?.state === "filled"
          ? finishWorldCopy(db, s, signature, observation.blockTime)
          : failWorldCopy(db, s, signature),
      );
    },
    async dueFillTimes() {
      const batch = await pool.query<
        Scope & { signature: string; id: string }
      >(`
        with missing_time as (
          select wa.user_id,wa.request_id from world_trade_attempts wa join orders wo
           on wo.user_id=wa.user_id and wo.wallet_address=wa.wallet_address and wo.venue='world'
           and wo.venue_order_id=wa.tx_signature
          where wa.fill_delivery_due_at<=now() and wo.filled_at is null
          order by wa.fill_delivery_due_at,wa.request_id limit 4 for update of wa skip locked
        ) update world_trade_attempts wa set fill_delivery_due_at=now()+interval '1 minute'
        from missing_time mt where wa.user_id=mt.user_id and wa.request_id=mt.request_id
        returning wa.user_id as "userId",wa.wallet_address as wallet,wa.request_id as id,wa.tx_signature as signature`);
      return batch.rows;
    },
    async saveFillTime(s: Scope, signature: string, blockTime: number) {
      await locked(s, async (db) => {
        const values = [s.userId, s.wallet, signature];
        await db.query(
          "update orders set filled_at=to_timestamp($4) where user_id=$1 and wallet_address=$2 and venue='world' and venue_order_id=$3 and filled_at is null",
          [...values, blockTime],
        );
        await db.query(
          "update world_trade_attempts set fill_delivery_due_at=now() where user_id=$1 and wallet_address=$2 and tx_signature=$3 and fill_delivery_due_at is not null",
          values,
        );
        await finishWorldCopy(db, s, signature, blockTime);
      });
    },
    async due() {
      const result = await pool.query<
        Scope & { id: string }
      >(`select user_id as "userId",wallet_address as wallet,request_id as id
       from world_trade_attempts where trade_state in ('submitted','review','reviewed')
        and (trade_state='submitted' or updated_at < now()-interval '30 seconds')
        and (trade_state <> 'reviewed' or review_released_at > now()-interval '1 day')
        order by updated_at,request_id limit 20`);
      return result.rows;
    },
  };
}
export type Store = ReturnType<typeof tradeStore>;
