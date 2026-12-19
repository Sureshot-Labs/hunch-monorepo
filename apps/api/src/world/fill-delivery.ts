import { tx, type Pool } from "@hunch/infra";
import { insertNotification } from "../repos/notifications-repo.js";
import { insertVolumeEventsWithMultiplierInTx } from "../services/rewards-multiplier.js";
import type { NotificationPayload } from "../services/notifications.js";
import type { Terms } from "./trade-contract.js";

// Receipt processing must not depend on reward policy or realtime delivery.
// Claim a small page without holding a lock across network calls. Reclaim a
// crashed worker's page after the lease. Never enqueue historical fills.
const FILL_PAGE_SIZE = 8;
type Delivery = { user_id: string; request_id: string };
export async function deliverWorldFills(
  pool: Pool,
  publish: (userId: string, notification: NotificationPayload) => Promise<void>,
) {
  const { buildNotificationPayload, buildOrderNotification } =
    await import("../services/notifications.js");
  const due = await pool.query<Delivery>(
    `
  with fill_batch as (
    select wa.user_id,wa.request_id from world_trade_attempts wa
    join orders wo on wo.venue='world' and wo.user_id=wa.user_id
      and wo.wallet_address=wa.wallet_address and wo.venue_order_id=wa.tx_signature
    where wa.fill_delivery_due_at<=now() and wo.filled_at is not null
      -- Only the oldest undelivered fill can advance this user's reward tier.
      -- Include leased predecessors so concurrent workers cannot skip them.
      and not exists (
        select 1 from world_trade_attempts earlier
        join orders prior_fill on prior_fill.venue='world' and prior_fill.user_id=earlier.user_id
          and prior_fill.wallet_address=earlier.wallet_address and prior_fill.venue_order_id=earlier.tx_signature
        where earlier.user_id=wa.user_id and earlier.fill_delivery_due_at is not null
          and (prior_fill.filled_at is null or (prior_fill.filled_at,earlier.tx_signature)<(wo.filled_at,wa.tx_signature)))
    order by wa.fill_delivery_due_at,wa.user_id,wa.request_id limit $1 for update of wa skip locked
  )
  update world_trade_attempts wa set fill_delivery_due_at=now()+interval '1 minute'
  from fill_batch fb where wa.user_id=fb.user_id and wa.request_id=fb.request_id
  returning wa.user_id,wa.request_id`,
    [FILL_PAGE_SIZE],
  );
  let errors = 0;
  for (const item of due.rows) {
    try {
      const row = await tx(pool, async (db) => {
        // Dequeue and record both effects atomically. A concurrent recovery
        // or a rollback can neither issue points twice nor lose the work.
        const { rows } = await db.query<{
          terms: Terms;
          wallet: string;
          signature: string;
          actual: string;
          filled_at: Date;
        }>(
          `
          update world_trade_attempts wa set fill_delivery_due_at=null
          from orders wo
          where wa.user_id=$1 and wa.request_id=$2 and wa.trade_state='filled'
            and wa.fill_delivery_due_at is not null and not (wa.attempt_data->'terms' ? 'cashConversion')
            and wo.venue='world' and wo.user_id=wa.user_id and wo.wallet_address=wa.wallet_address
            and wo.venue_order_id=wa.tx_signature and wo.status='filled'
          returning wa.attempt_data->'terms' as terms,wa.wallet_address as wallet,
          wa.tx_signature as signature,wa.actual_output::text as actual,wo.filled_at`,
          [item.user_id, item.request_id],
        );
        const fill = rows[0];
        if (!fill) return null;
        const { terms, signature, wallet, actual } = fill;
        const buy = terms.side === "BUY";
        const notionalUsd = Number(buy ? terms.amountRaw : actual) / 1_000_000;
        const size = Number(buy ? actual : terms.amountRaw) / 1_000_000;
        await insertVolumeEventsWithMultiplierInTx(db, {
          userId: item.user_id,
          walletAddress: wallet,
          venue: "world",
          sourceType: "order",
          events: [
            {
              sourceId: "world:" + signature,
              notionalUsd,
              createdAt: fill.filled_at,
            },
          ],
        });
        return insertNotification(
          db,
          buildOrderNotification({
            userId: item.user_id,
            venue: "world",
            status: "filled",
            action: terms.side,
            outcomeSide: terms.outcome,
            size,
            price: notionalUsd / size,
            orderId: signature,
            walletAddress: wallet,
            marketId: terms.marketId,
            tokenId: terms.tokenId,
          }),
        );
      });
      if (row) {
        // Already durable. A dropped realtime hint is recovered on refresh.
        const realtimeDeadlineMs = 1500;
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            publish(item.user_id, buildNotificationPayload(row)),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(Error("delivery_timeout")),
                realtimeDeadlineMs,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
    } catch {
      errors++;
    }
  }
  return errors;
}
