import {
  venueLifecycleAllows,
  lifecycleCapabilityForTradingAction,
} from "../services/venue-lifecycle.js";
import { createHash } from "node:crypto";
import type { DbQuery } from "../db.js";
import { resolveSignalBotTradingPolicyStateFromDb } from "../services/signal-bot-trading-policy.js";
import { worldAccess } from "./access.js";
import { address } from "./trade-contract.js";
import { worldHandoffTrade } from "./telegram-contract.js";

export type WorldAction = "buy" | "sell";
type Link = {
  user_id: string;
  link_id: string;
  wallet_address: string;
  wallet_id: string;
};
export async function worldTelegramIdentity(
  db: DbQuery,
  telegramUserId: string,
  action: WorldAction,
  lock = false,
) {
  const { rows } = await db.query<Link>(
    `select u.id as user_id,link.id as link_id,w.wallet_address,w.id as wallet_id
    from user_telegram_accounts link join users u on u.id=link.user_id and coalesce(u.is_active,true)
    join user_wallets w on w.user_id=u.id and w.is_verified and w.wallet_type='solana'
    where link.telegram_user_id=$1
    order by w.is_internal_wallet desc nulls last,w.is_primary desc nulls last,w.id
    limit 1 ${lock ? "for share of u,link,w" : ""}`,
    [telegramUserId],
  );
  const row = rows[0];
  if (!row || !address.safeParse(row.wallet_address).success) return null;
  const access = await worldAccess(db, row.user_id, true);
  if (action === "buy" ? !access.worldBuyEnabled : !access.worldAccountEnabled)
    return null;
  const authorityFingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        "world:solana",
        telegramUserId,
        row.user_id,
        row.link_id,
        row.wallet_id,
        row.wallet_address,
      ]),
    )
    .digest("hex");
  return {
    userId: row.user_id,
    wallet: row.wallet_address,
    authorityFingerprint,
  };
}

export async function worldTelegramScope(
  db: DbQuery,
  telegramUserId: string,
  action: WorldAction,
  lock = false,
) {
  const { policy, policyRevision } =
    await resolveSignalBotTradingPolicyStateFromDb(db);
  if (
    policy.miniAppHandoffMode === "off" ||
    policy.miniAppHandoffContractVersion < 2 ||
    !policy.tradingEnabled ||
    !policy.tradingActions.includes(action) ||
    (action === "buy" &&
      (!policy.buyContinuationEnabled || !policy.fundingReceiveEnabled))
  )
    return null;
  if (
    action === "sell" &&
    !(await venueLifecycleAllows(
      db,
      "world",
      lifecycleCapabilityForTradingAction("SELL"),
    ))
  )
    return null;
  const identity = await worldTelegramIdentity(
    db,
    telegramUserId,
    action,
    lock,
  );
  return identity && { ...identity, policy, policyRevision };
}

export async function currentWorldTelegramIntent(
  db: DbQuery,
  sealed: {
    action: WorldAction;
    telegramUserId: string;
    tradeIntentId: string;
    authorityFingerprint: string;
    policyRevision: string;
  },
) {
  const who = await worldTelegramScope(
    db,
    sealed.telegramUserId,
    sealed.action,
    true,
  );
  if (
    !who ||
    who.authorityFingerprint !== sealed.authorityFingerprint ||
    who.policyRevision !== sealed.policyRevision
  )
    return false;
  const { rows } = await db.query(
    `select ti.result #> '{appHandoffV2,plan,trade}' as trade
    from telegram_trade_intents ti
    where ti.id=$1 and ti.user_id=$2 and ti.telegram_user_id=$3 and ti.action=$4
    and ti.venue='world' and ti.delivery_mode='app_handoff' and ti.authorization_id is null
    and ti.status in ('previewed','confirming','external_handoff') and ti.expires_at>clock_timestamp()
    and ti.market_id=ti.result #>> '{appHandoffV2,plan,trade,marketId}'
    and ti.side=ti.result #>> '{appHandoffV2,plan,trade,side}'
    for update`,
    [sealed.tradeIntentId, who.userId, sealed.telegramUserId, sealed.action],
  );
  const bound = worldHandoffTrade.safeParse(rows[0]?.trade);
  return (
    bound.success &&
    bound.data.controllerWalletAddress === who.wallet &&
    bound.data.action === sealed.action
  );
}
