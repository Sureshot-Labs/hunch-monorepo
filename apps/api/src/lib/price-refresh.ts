import {
  enqueuePriceRefreshTokens,
  type PriceRefreshRedis,
  type PriceRefreshPriority,
  type PriceRefreshVenue,
} from "@hunch/infra";

import { env } from "../env.js";
import { pool } from "../db.js";
import { filterIndexedTokens } from "./kalshi-indexing.js";
import { getRedis } from "../redis.js";

export type RequestPriceRefreshInputs = {
  tokenIds: Array<string | null | undefined>;
  venue?: PriceRefreshVenue;
  maxTokens?: number;
  priority?: PriceRefreshPriority;
};

export async function requestPriceRefreshForTokens(
  inputs: RequestPriceRefreshInputs,
): Promise<void> {
  if (!env.priceRefreshQueueEnabled) return;
  if (!inputs.tokenIds.length) return;

  try {
    const tokenIds = await filterIndexedTokens(
      pool,
      inputs.tokenIds,
      inputs.venue,
    );
    if (!tokenIds.length) return;
    const redis = await getRedis();
    if (!redis) return;

    await enqueuePriceRefreshTokens(redis as unknown as PriceRefreshRedis, {
      tokenIds,
      venue: inputs.venue,
      maxQueueSize: env.priceRefreshQueueMax,
      maxTokens: inputs.maxTokens ?? env.priceRefreshEnqueueMaxPerRequest,
      priority: inputs.priority,
    });
  } catch (error) {
    console.warn("[price-refresh] failed to enqueue tokens", error);
  }
}
