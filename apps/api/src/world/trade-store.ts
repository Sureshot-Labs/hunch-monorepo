import { consumeWorldBuyFunding } from "../funding/persistence/funding-evidence-repository.js";
import { buildFundingTradeConsumerIntent } from "../funding/persistence/funding-trade-consumer-intent.js";
import { stableWalletAssetLocationIdentity } from "../account-value/canonical.js";
import { fundingReservationHoldSql } from "../funding/persistence/source-reservation-hold.js";
import { SOLANA_NATIVE } from "../funding-providers/relay/rehearsal.js";
import { publishFill, publishBalances } from "./trade-ledger.js";
import { tx, type Pool, type PoolClient } from "@hunch/infra";
import type { WalletBudget } from "./trade-policy.js";
import { ensure, type Terms, WorldError } from "./trade-contract.js";

export type Ticket = {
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
  | { state: "filled"; amount: string };

const cols = `attempt_data as ticket, trade_state as state, tx_signature as signature, actual_output::text as "actualOutput"`;
const where = "user_id=$1 and wallet_address=$2 and request_id=$3";
const args = (s: Scope, id: string) => [s.userId, s.wallet, id];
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
  return {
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
    async expire(s: Scope, id: string) {
      await pool.query(
        `update world_trade_attempts set trade_state='expired',updated_at=now(),attempt_data=attempt_data-'transaction'
       where ${where} and trade_state='prepared'`,
        args(s, id),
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
          ensure(
            (await revision(s, client)) === available.revision,
            "world_budget_changed",
          );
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
          const debitLocations = [t.inputMint, SOLANA_NATIVE]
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
          for (const debit of debitLocations)
            await client.query(
              "select pg_advisory_xact_lock(hashtextextended($1,0))",
              [debit.key],
            );
          const locationIds = debitLocations.map((d) => d.locationId);
          if (t.fundingOperationId && t.fundingReservationId) {
            const locationId = debitLocations.find(
              (d) => d.assetId === t.inputMint,
            )!.locationId;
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
          const holds = await client.query<{
            asset_id: string;
            held_raw: string;
          }>(
            `select asset_id,sum(raw_amount::numeric)::text as held_raw
            from balance_reservations
            where user_id=$1 and location_id=any($2::text[]) and network_id='solana:mainnet'
              and mode in ('subtract_available','settled_for_consumer') and state='active' and ${fundingReservationHoldSql("balance_reservations")}
            group by asset_id`,
            [s.userId, locationIds],
          );
          const external = (mint: string) =>
            BigInt(holds.rows.find((r) => r.asset_id === mint)?.held_raw ?? 0);
          // Serialize debits from the same wallet even across different outcomes.
          // Finalized balances already include any settled (review) transaction.
          const {
            rows: [held],
          } = await client.query<{ token_raw: string; sol_raw: string }>(
            `
           select coalesce(sum((attempt_data->'terms'->>'amountRaw')::numeric)
                  filter(where attempt_data->'terms'->>'inputMint'=$2),0)::text as token_raw,
                  coalesce(sum((attempt_data->>'heldLamports')::numeric),0)::text as sol_raw
           from world_trade_attempts where wallet_address=$1 and trade_state='submitted'
              and not (request_id=$3 and user_id=$4)`,
            [s.wallet, t.inputMint, id, s.userId],
          );
          ensure(
            available.spendableRaw -
              external(t.inputMint) -
              BigInt(held.token_raw) >=
              BigInt(t.amountRaw),
            "insufficient_balance",
          );
          ensure(
            available.availableLamports -
              external(SOLANA_NATIVE) -
              BigInt(held.sol_raw) >=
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
              locationIds,
            ],
          );
          if (t.fundingOperationId)
            ensure(claimed.rowCount === 1, "funding_conflict");
          return claimed;
        });
        return result.rowCount === 1;
      } catch (e) {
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
          await publishFill(client, s, row, snapshot.holding);
        return updated;
      });
      return result.rows[0] ?? (await find(s, id));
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
