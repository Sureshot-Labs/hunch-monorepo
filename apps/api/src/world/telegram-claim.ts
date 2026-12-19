import type { PoolClient } from "@hunch/infra";
import {
  lockDirectTrade,
  hasExecutionMarker,
} from "../repos/telegram-app-handoff-v2-direct-trade-repository.js";
import { ensure, type Terms } from "./trade-contract.js";
import type { Scope } from "./trade-store.js";
import { worldHandoffTrade } from "./telegram-contract.js";
import { currentWorldTelegramIntent } from "./telegram-scope.js";
import { isRecord } from "../lib/type-guards.js";

// Called only inside tradeStore.claim after the signed attempt has won its
// debit lock. Any mismatch rolls both claims back before Lander is called.
export async function claimWorldHandoff(
  client: PoolClient,
  s: Scope,
  t: Terms,
  signature: string,
) {
  ensure(
    t.handoffId &&
      t.planFingerprint &&
      !t.cashConversion &&
      !t.sourceRef &&
      !t.fundingOperationId,
    "invalid_handoff",
  );
  const bound = await lockDirectTrade(client, {
    userId: s.userId,
    handoffId: t.handoffId,
  });
  const snapshot = bound.planSnapshot;
  ensure(
    bound.planFingerprint === t.planFingerprint &&
      bound.intentStatus === "external_handoff" &&
      hasExecutionMarker(bound.intentResult, bound.handoffId) &&
      isRecord(snapshot) &&
      snapshot.kind === "direct_trade",
    "invalid_handoff",
  );
  const trade = worldHandoffTrade.parse(snapshot.trade);
  ensure(
    trade.marketId === t.marketId &&
      trade.outcomeTokenId === t.tokenId &&
      trade.side === t.outcome &&
      trade.controllerWalletAddress === s.wallet &&
      trade.action.toUpperCase() === t.side &&
      trade.currency === t.currency &&
      trade.amountRaw === t.amountRaw &&
      t.slippageBps <= trade.maxSlippageBps,
    "invalid_handoff",
  );
  ensure(
    await currentWorldTelegramIntent(client, {
      ...bound,
      tradeIntentId: bound.intentId,
      action: trade.action,
    }),
    "invalid_handoff",
  );
  const result = await client.query(
    `update telegram_trade_intents ti
    set status='executing',submit_started_at=clock_timestamp(),tx_signature=$3,updated_at=clock_timestamp()
    from world_trade_attempts wa where ti.id=$1 and ti.user_id=$2 and ti.status='external_handoff' and ti.expires_at>clock_timestamp()
    and wa.user_id=ti.user_id and wa.tx_signature=$3 and wa.trade_state='submitted' and wa.request_id=$4
    and wa.wallet_address=$5 and wa.attempt_data #>> '{terms,handoffId}'=$6
    and (wa.attempt_data->>'minOutAmount')::numeric >= $7::numeric`,
    [
      bound.intentId,
      s.userId,
      signature,
      t.requestId,
      s.wallet,
      t.handoffId,
      trade.minimumReceiveRaw,
    ],
  );
  ensure(result.rowCount === 1, "invalid_handoff");
}
export async function finishWorldHandoff(
  client: PoolClient,
  s: Scope,
  id: string,
  signature: string,
  state: "filled" | "failed",
) {
  await client.query(
    `update telegram_trade_intents ti set status=$4,updated_at=now(),error_code=null,error_message=null
    from telegram_app_handoffs h where h.id=$1 and h.trade_intent_id=ti.id and h.user_id=ti.user_id
    and ti.venue='world' and ti.user_id=$2 and ti.tx_signature=$3 and ti.status in ('executing','submitted','reconcile_required')`,
    [id, s.userId, signature, state],
  );
}
