import { z } from "zod";
import type { Pool } from "@hunch/infra";
import { env } from "../env.js";
import { houseDecisionRequest } from "./house-trader-prompt.js";
import type { HouseExitBasis } from "./house-trader-exit-retry.js";
import type { HouseTraderPolicy } from "./house-trader-policy.js";
import {
  account,
  reserveHouseModelCost,
  type Action,
} from "./house-trader-store.js";
import { readHouseContext } from "./house-trader-context.js";
import { traderOpenRouterKey } from "./openrouter-billing.js";
import { recordHouseModelUsage } from "./house-trader-ai-usage.js";

const response = z
  .object({
    action: z.enum(["skip", "buy", "hold", "sell"]),
    probabilityFloorBps: z.number().int().min(0).max(10000).optional(),
    buyUsd: z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,6})?$/),
    sellBps: z.number().int().min(0).max(10_000),
    explanation: z.string().optional(),
    reason: z.enum([
      "supports_signal",
      "opposing_evidence",
      "price",
      "risk",
      "insufficient_evidence",
    ]),
  })
  .strict();

export async function houseModel(
  db: Pool,
  job: Action,
  policy: HouseTraderPolicy,
  position: "entry" | "exit",
  facts: Record<string, unknown>,
  exitBasis?: HouseExitBasis,
  bookExpiresAt?: string,
) {
  const unavailable = (reason: string) => ({ decision: null, reason });
  const key = traderOpenRouterKey(env.openRouterKey, env.houseOpenRouterKey);
  if (!key) return unavailable("ai_key_unavailable");
  const a = await account(db);
  if (!a?.active || !a.settings || a.revision !== job.revision)
    return unavailable("ai_strategy_changed");
  const shared = await readHouseContext(db, a);
  const bookFresh = () => Date.parse(bookExpiresAt ?? "") > Date.now();
  if (!bookFresh()) return unavailable("stale_orderbook");
  // Keep the reservation after ambiguous failures; the request may be billed.
  const payload = houseDecisionRequest(policy, position, job, shared, facts);
  const requestBody = JSON.stringify(payload);
  const rates = payload.provider.max_price;
  // Bound framing, reasoning and Astra cache writes; never lower the old reserve.
  const inputRate = rates.prompt === 8 ? 10 : rates.prompt;
  const allowance = BigInt(
    Math.max(
      25_000,
      (Buffer.byteLength(requestBody) + 256) * inputRate +
        payload.max_tokens * rates.completion,
    ),
  );
  const failed = await reserveHouseModelCost(db, job, allowance, exitBasis);
  if (failed) return unavailable(failed);
  if (!bookFresh()) {
    // No HTTP request was made: release precisely this job's reservation.
    await recordHouseModelUsage(db, job.id, { cost: 0 }, null);
    return unavailable("stale_orderbook");
  }
  try {
    const request = await fetch(
      "https://openrouter.ai/api/v1/chat/completions",
      {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: requestBody,
      },
    );
    if (!request.ok)
      return unavailable(
        request.status === 429 ? "ai_rate_limited" : "ai_provider_rejected",
      );
    const body = (await request.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: {
        cost?: number;
        prompt_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    let decision = null;
    try {
      decision = response.parse(
        JSON.parse(body.choices?.[0]?.message?.content ?? "null"),
      );
    } catch {
      /* Still account for a billed malformed response. */
    }
    await recordHouseModelUsage(db, job.id, body.usage, decision);
    if (!decision) return unavailable("ai_response_unavailable");
    return {
      decision,
      reason: null,
    };
  } catch {
    return unavailable("ai_response_unavailable");
  }
}
