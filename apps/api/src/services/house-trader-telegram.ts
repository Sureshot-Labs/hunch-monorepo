import { randomUUID } from "node:crypto";
import { tx, type Pool } from "@hunch/infra";
import type { TelegramBotApiClient } from "./signal-bot-telegram-client.js";
import type { DbQuery } from "../db.js";
import {
  houseNotice,
  visibleHouseEvent,
  type JournalEntry,
  type NoticeFacts,
} from "./house-trader-notices.js";

export function houseChatRef(raw: string): string | null {
  const s = raw.trim();
  if (/^-?[1-9]\d{0,15}$/.test(s) && Number.isSafeInteger(Number(s))) return s;
  const name =
    /^(?:(?:https?:\/\/)?(?:t\.me|telegram\.me)\/|@)?([a-z][a-z\d_]{3,31})\/?$/i.exec(
      s,
    )?.[1];
  if (
    !name ||
    /^(joinchat|addlist|proxy|share|addstickers|login|boost)$/i.test(name)
  )
    return null;
  return "@" + name.toLowerCase();
}
export type HouseChat = { id: string; title: string; type: string };
export async function resolveHouseChat(
  token: string,
  ref: string,
  request: typeof fetch = fetch,
): Promise<HouseChat | null> {
  const handle = houseChatRef(ref);
  if (!handle || !token) return null;
  try {
    const r = await request(
      "https://api.telegram.org/bot" + token + "/getChat",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: handle }),
        signal: AbortSignal.timeout(4500),
        redirect: "error",
      },
    );
    if (!r.ok) return null;
    const { ok, result: c } = await r.json();
    if (
      !ok ||
      !c ||
      !Number.isSafeInteger(c.id) ||
      !["group", "supergroup", "channel", "private"].includes(c.type) ||
      (handle[0] === "@"
        ? !["supergroup", "channel"].includes(c.type)
        : String(c.id) !== handle)
    )
      return null;
    return {
      id: String(c.id),
      title: String(c.title || c.first_name || c.id).slice(0, 128),
      type: c.type,
    };
  } catch {
    return null;
  }
}
export const listHouseChats = (db: DbQuery) =>
  db.query<{
    id: string;
    title: string;
    status: string;
    last_report_at: Date | null;
    uncertain_count: number;
  }>(
    "select chat_id as id,chat_title as title,delivery_status as status,last_report_at,uncertain_count from house_telegram_destinations order by chat_title,chat_id",
  );
export async function addHouseChats(pool: Pool, chats: HouseChat[]) {
  return tx(pool, async (db) => {
    await db.query("select pg_advisory_xact_lock(1363429703)");
    const ids = new Set((await listHouseChats(db)).rows.map((x) => x.id));
    for (const c of chats) ids.add(c.id);
    if (ids.size > 12) return false;
    for (const c of chats)
      await db.query(
        "insert into house_telegram_destinations(chat_id,chat_title) values($1,$2) on conflict(chat_id) do update set chat_title=excluded.chat_title",
        [c.id, c.title],
      );
    return true;
  });
}

// Load only the actions in this delivery (or the five displayed open lots).
// Use the original signal, never a later note about the same match.
const safeUuid = (field: string) =>
  "case when (" +
  field +
  ") ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (" +
  field +
  ")::uuid end";
export const houseNoticeFactsSql = `select act.id,
    coalesce(note_row.metrics#>>'{telegramMarketIdentityV1,eventTitle}',event_row.title) as event_title,
    coalesce(mkt.title,note_row.metrics#>>'{telegramMarketIdentityV1,marketQuestion}') as market_title,
    note_row.metrics#>>'{telegramMarketIdentityV1,selectedSideLabel}' as side_label,
    case when token_row.token_id is not null then mkt.outcomes end as outcomes,
    left(note_row.title,180) as signal_title,
    act.result->>'decisionReason' as decision_reason,
    act.result->>'aiChargedRaw' as ai_cost,act.result->>'aiChoice' as ai_choice,
    lot.result->>'cashDeltaRaw' as entry_cash,lot.result->>'fillSharesRaw' as entry_shares
  from house_trader_actions act
  left join house_trader_actions lot on lot.id=case when act.kind='buy' then act.id
    when act.kind in ('redeem','sell') then ${safeUuid("act.request->>'positionId'")} end
    and lot.account_user_id=act.account_user_id and lot.kind='buy' and lot.market_id=act.market_id
    and lot.event_id=act.event_id and lot.token_id=act.token_id and lot.outcome=act.outcome
  left join unified_events event_row on event_row.id=act.event_id
  left join unified_markets mkt on mkt.id=act.market_id and mkt.event_id=act.event_id and mkt.venue='polymarket'
  left join unified_market_tokens token_row on token_row.token_id=act.token_id
    and token_row.market_id=mkt.id and token_row.outcome_side=act.outcome
  left join ai_notes note_row on note_row.id=${safeUuid("lot.request->>'noteId'")}
    and note_row.source_id=act.market_id and note_row.source_kind='market'
    and note_row.note_type='signal' and note_row.producer_type='holder_research'
    and note_row.lineage->>'revision_kind'='initial'
    and note_row.metrics#>>'{socialInstrumentV1,marketId}'=act.market_id
    and note_row.metrics#>>'{socialInstrumentV1,venue}'='polymarket'
    and note_row.metrics#>>'{socialInstrumentV1,tokenId}'=act.token_id
    and note_row.metrics#>>'{socialInstrumentV1,generation}'=lot.request->>'generation'
    and note_row.metrics#>>'{socialInstrumentV1,outcome}'=act.outcome
    and note_row.metrics#>>'{telegramMarketIdentityV1,version}'='1'
    and note_row.metrics#>>'{telegramMarketIdentityV1,venue}'='polymarket'
    and note_row.metrics#>>'{telegramMarketIdentityV1,marketId}'=act.market_id
    and note_row.metrics#>>'{telegramMarketIdentityV1,selectedSide}'=act.outcome
  where act.id=any($1::uuid[])`;

export async function deliverHouseJournal(
  pool: Pool,
  transport: Pick<TelegramBotApiClient, "sendMessage"> | null,
  cleanup = false,
) {
  if (cleanup)
    await pool.query(
      "delete from house_telegram_events where recorded_at<now()-interval '2 days'",
    );
  if (!transport) return;
  const dests = await pool.query<{
    subscription_id: string;
  }>(`select d.subscription_id from house_telegram_destinations d where d.next_attempt_at<=now()
    and (d.last_report_at is null or d.last_report_at<now()-interval '6 hours' or d.delivery_status='sending' or exists
      (select 1 from house_telegram_events e where e.subscription_id=d.subscription_id and e.delivery_attempt is null))
    order by d.next_attempt_at limit 12`);
  const completed = await Promise.allSettled(
    dests.rows.map(async (dest) => {
      const key = randomUUID();
      const item = await tx(pool, async (db) => {
        const {
          rows: [d],
        } = await db.query<{
          chat_id: string;
          due: boolean;
          delivery_status: string;
        }>(
          `select chat_id,(last_report_at is null or last_report_at<now()-interval '6 hours') as due,delivery_status
        from house_telegram_destinations where subscription_id=$1 and next_attempt_at<=now() for update skip locked`,
          [dest.subscription_id],
        );
        if (!d) return null;
        const events = (
          await db.query<JournalEntry>(
            `with chosen_events as (
        select journal_id from house_telegram_events where subscription_id=$1 and delivery_attempt is null order by journal_id limit 8
        ), claimed_events as (
        update house_telegram_events evt set delivery_attempt=$2 from chosen_events picks where picks.journal_id=evt.journal_id
        returning evt.*) select batch.recorded_at,batch.details,batch.action_id
        from claimed_events batch order by batch.journal_id`,
            [dest.subscription_id, key],
          )
        ).rows;
        const visible = events.filter(visibleHouseEvent);
        if (!visible.length && !d.due && d.delivery_status !== "sending") {
          // Acknowledge only this claim. No Telegram call, no reset of the
          // idle portfolio timer, and no noisy rows blocking later trades.
          if (events.length)
            await db.query(
              "delete from house_telegram_events where subscription_id=$1 and delivery_attempt=$2",
              [dest.subscription_id, key],
            );
          return null;
        }
        const {
          rows: [a],
        } = await db.query(
          "select snapshot,active from house_trader_account where singleton",
        );
        if (!a) throw new Error("account_not_ready");
        const ids = visible.length
          ? visible.flatMap((e) => (e.action_id ? [e.action_id] : []))
          : Array.isArray(a.snapshot?.positions)
            ? a.snapshot.positions
                .slice(0, 5)
                .flatMap((p: { id?: unknown } | null) =>
                  typeof p?.id === "string" &&
                  /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(p.id)
                    ? [p.id]
                    : [],
                )
            : [];
        const facts = ids.length
          ? (await db.query<NoticeFacts>(houseNoticeFactsSql, [ids])).rows
          : [];
        await db.query(
          `update house_telegram_destinations set delivery_status='sending',send_token=$2,uncertain_count=uncertain_count+case when delivery_status='sending' then 1 else 0 end,
        next_attempt_at=now()+interval '2 minutes' where subscription_id=$1`,
          [dest.subscription_id, key],
        );
        return {
          id: d.chat_id,
          ...houseNotice(
            visible,
            a.snapshot,
            a.active,
            new Map(facts.map((f) => [f.id, f])),
          ),
        };
      });
      if (!item) return;
      const exists = await pool.query(
        "select 1 from house_telegram_destinations where subscription_id=$1 and send_token=$2",
        [dest.subscription_id, key],
      );
      if (!exists.rowCount) return;
      const sent = await transport.sendMessage({
        chat_id: item.id,
        text: item.text,
        entities: item.entities,
        disable_web_page_preview: true,
      });
      const uncertain = !sent.ok && sent.error === "ambiguous";
      await tx(pool, async (db) => {
        if (
          !(
            await db.query(
              "select 1 from house_telegram_destinations where subscription_id=$1 and send_token=$2 for update",
              [dest.subscription_id, key],
            )
          ).rowCount
        )
          return;
        if (sent.ok || uncertain)
          await db.query(
            "delete from house_telegram_events where subscription_id=$1 and delivery_attempt=$2",
            [dest.subscription_id, key],
          );
        else
          await db.query(
            "update house_telegram_events set delivery_attempt=null where subscription_id=$1 and delivery_attempt=$2",
            [dest.subscription_id, key],
          );
        await db.query(
          `update house_telegram_destinations set delivery_status=$2,send_token=null,uncertain_count=uncertain_count+$3,
        last_report_at=case when $4 then now() else last_report_at end,next_attempt_at=now()+$5*interval '1 second' where subscription_id=$1`,
          [
            dest.subscription_id,
            sent.ok
              ? "sent"
              : uncertain
                ? "delivery_uncertain"
                : sent.retryAfterSec
                  ? "rate_limited"
                  : "check_bot_permissions",
            uncertain ? 1 : 0,
            sent.ok,
            sent.ok
              ? 0
              : !sent.ok && sent.retryAfterSec
                ? Math.max(1, sent.retryAfterSec)
                : 900,
          ],
        );
      });
    }),
  );
  if (completed.some((x) => x.status === "rejected"))
    throw new Error("house_telegram_delivery_unavailable");
}
