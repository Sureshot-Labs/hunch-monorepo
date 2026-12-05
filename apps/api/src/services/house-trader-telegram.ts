import { randomUUID } from "node:crypto";
import { tx, type Pool } from "@hunch/infra";
import type { TelegramBotApiClient } from "./signal-bot-telegram-client.js";
import type { DbQuery } from "../db.js";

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

const txt = (x: unknown, n = 70) =>
  typeof x === "string"
    ? x.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").slice(0, n)
    : "";
const obj = (x: unknown): Record<string, unknown> =>
  x && typeof x === "object" ? (x as Record<string, unknown>) : {};
const raw = (x: unknown, decimals = 6) => {
  if (typeof x !== "string" || !/^[-]?\d{1,78}$/.test(x)) return "n/a";
  const v = BigInt(x),
    abs = v < 0n ? -v : v;
  const divisor = 10n ** BigInt(decimals);
  const frac = String(abs % divisor)
    .padStart(decimals, "0")
    .replace(/0+$/, "");
  return (v < 0n ? "-" : "") + String(abs / divisor) + (frac ? "." + frac : "");
};
type Entry = {
  recorded_at: Date;
  details: Record<string, string>;
  action_id: string | null;
  title: string | null;
};
export function renderHouseDigest(
  events: Entry[],
  snapshot: unknown,
  active: boolean,
  now = Date.now(),
) {
  const s = obj(snapshot),
    v = obj(s.valuation);
  const labels = events.map((e) => {
    const d = e.details;
    return [
      e.recorded_at.toISOString().slice(5, 19).replace("T", " "),
      txt(d.kind),
      txt(d.state),
      txt(d.side),
      txt(e.title, 64),
      e.action_id && "#" + e.action_id.slice(0, 8),
      d.choice && "AI " + txt(d.choice),
      txt(d.reason, 60),
      txt(d.phase, 24),
      d.cost && "OpenRouter charged $" + raw(d.cost),
      d.reserved && "AI reserved $" + raw(d.reserved) + " (not a charge)",
      d.cash && "action cash total " + raw(d.cash) + " pUSD",
      d.withdrawn && "withdrawn " + raw(d.withdrawn) + " pUSD",
      d.shares && raw(d.shares) + " shares",
    ]
      .filter(Boolean)
      .join(" · ");
  });
  const positions = Array.isArray(s.positions) ? s.positions.map(obj) : [];
  const fresh = Date.parse(String(v.validUntil)) > now;
  return [
    "Hunch House Trader · " + (active ? "running" : "paused"),
    events.length ? "Activity · UTC" : "Portfolio update",
    ...labels,
    "Portfolio as of " + (txt(s.asOf) || "not available"),
    "Trading cash: " +
      raw(s.pusdRaw) +
      " pUSD · Committed risk budget: " +
      raw(s.reservedRaw) +
      " pUSD",
    "Withdrawal gas (controller): " + raw(s.controllerPolRaw, 18) + " POL",
    "Realized P&L: " +
      (txt(s.pnlUsd) || "n/a") +
      " pUSD · Est. open P&L: " +
      (fresh ? raw(v.pnlRaw) : "n/a") +
      " pUSD (" +
      (fresh ? v.valuedPositions : 0) +
      "/" +
      (v.openPositions ?? "?") +
      " marked)",
    ...positions.slice(0, 5).map((p) => {
      const mark = obj(p.valuation);
      return (
        "• " +
        txt(p.title ?? p.market, 70) +
        " · " +
        txt(p.side) +
        " · cost " +
        raw(p.costRaw) +
        " · open P&L " +
        (p.balanceUnavailable !== true &&
        Date.parse(String(mark.validUntil)) > now
          ? raw(mark.pnlRaw)
          : "n/a")
      );
    }),
    ...(positions.length > 5
      ? ["+" + (positions.length - 5) + " other positions in admin"]
      : []),
    "OpenRouter bot lifetime: $" +
      raw(s.aiChargedRaw) +
      " charged · $" +
      raw(s.aiUnconfirmedRaw) +
      " unconfirmed.",
  ].join("\n");
}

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
          await db.query<Entry>(
            `with chosen_events as (
        select journal_id from house_telegram_events where subscription_id=$1 and delivery_attempt is null order by journal_id limit 8
        ), claimed_events as (
        update house_telegram_events evt set delivery_attempt=$2 from chosen_events picks where picks.journal_id=evt.journal_id
        returning evt.*) select batch.recorded_at,batch.details,batch.action_id,coalesce(market_row.title,action_row.market_id) as title
        from claimed_events batch left join house_trader_actions action_row on action_row.id=batch.action_id
        left join unified_markets market_row on market_row.id=action_row.market_id order by batch.journal_id`,
            [dest.subscription_id, key],
          )
        ).rows;
        if (!events.length && !d.due && d.delivery_status !== "sending")
          return null;
        const {
          rows: [a],
        } = await db.query(
          "select snapshot,active from house_trader_account where singleton",
        );
        if (!a) throw new Error("account_not_ready");
        await db.query(
          `update house_telegram_destinations set delivery_status='sending',send_token=$2,uncertain_count=uncertain_count+case when delivery_status='sending' then 1 else 0 end,
        next_attempt_at=now()+interval '2 minutes' where subscription_id=$1`,
          [dest.subscription_id, key],
        );
        return {
          id: d.chat_id,
          text: renderHouseDigest(events, a.snapshot, a.active),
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
