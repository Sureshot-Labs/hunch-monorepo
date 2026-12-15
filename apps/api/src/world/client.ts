import { z } from "zod";
import {
  eventSchema,
  marketSchema,
  type WorldMarket,
  type WorldEvent,
} from "./catalog.js";

export type Walk = (
  | { status: "active" | "initialized" | "determined" }
  | { since: number }
) & { cursor?: number };
type PageSet<T> = { rows: T[]; next?: number };
export interface WorldReader {
  events(filter: Walk): Promise<PageSet<WorldEvent>>;
  markets(filter: Walk): Promise<PageSet<WorldMarket>>;
  repair(addresses: string[]): Promise<WorldMarket[]>;
}

const cursor = z.int().nonnegative().nullish();
const eventsPage = z.object({ events: z.array(eventSchema).max(200), cursor });
const marketsPage = z.object({
  markets: z.array(marketSchema).max(200),
  cursor,
});
const origin = "https://api.world.xyz/api/v1/";

export class WorldEventTooLarge extends Error {}

export function worldRequest(apiKey: string, request: typeof fetch = fetch) {
  if (!apiKey.trim()) throw new Error("Missing WORLD_API_KEY");
  return async function read<T>(
    path: string,
    schema: z.ZodType<T>,
    body?: string,
  ): Promise<T> {
    const response = await request(new URL(path, origin), {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: {
        "x-api-key": apiKey,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body,
    });
    if (!response.ok) {
      // Only this explicit provider limit permits a per-market chart fallback.
      if (
        response.status === 400 &&
        path.startsWith("event/") &&
        path.includes("/candlesticks?")
      ) {
        const body: unknown = await response.json().catch(() => null);
        if (
          typeof body === "object" &&
          body !== null &&
          "msg" in body &&
          typeof body.msg === "string" &&
          /^event has \d+ markets \(cap is \d+\); fetch per-market instead$/i.test(
            body.msg,
          )
        ) {
          throw new WorldEventTooLarge();
        }
      } else {
        await response.body?.cancel();
      }
      throw new Error("World metadata HTTP " + response.status);
    }
    const result = schema.safeParse(await response.json());
    if (!result.success) {
      throw new Error(
        "Invalid World page: " + result.error.issues[0]?.path.join("."),
      );
    }
    return result.data;
  };
}

export function worldClient(
  apiKey: string,
  request: typeof fetch = fetch,
): WorldReader {
  const read = worldRequest(apiKey, request);

  async function walk<T extends { updatedAt?: number | null }>(
    path: "events" | "markets",
    filter: Walk,
    page: (path: string) => Promise<{ rows: T[]; cursor?: number | null }>,
  ): Promise<PageSet<T>> {
    const params = new URLSearchParams({ limit: "200" });
    if (path === "events") params.set("kind", "all");
    if ("since" in filter) {
      params.set("updatedSince", String(filter.since));
      params.set("sortBy", "updatedAt");
      params.set("sortOrder", "asc");
    } else params.set("status", filter.status);
    const rows: T[] = [];
    let offset = filter.cursor ?? 0;
    if (offset) params.set("cursor", String(offset));
    for (let n = 0; n < 64; n++) {
      const data = await page(path + "?" + params.toString());
      rows.push(...data.rows);
      if (data.cursor == null) return { rows };
      if (data.cursor <= offset || !data.rows.length)
        throw new Error("World cursor did not advance");
      offset = data.cursor;
      params.set("cursor", String(offset));
    }
    // Bound a cycle, not the size of the catalog. In particular a dense
    // second cannot be resumed by bumping updatedSince.
    return { rows, next: offset };
  }

  return {
    events: (filter) =>
      walk("events", filter, async (path) => {
        const data = await read(path, eventsPage);
        return { rows: data.events, cursor: data.cursor };
      }),
    markets: (filter) =>
      walk("markets", filter, async (path) => {
        const data = await read(path, marketsPage);
        return { rows: data.markets, cursor: data.cursor };
      }),
    async repair(addresses) {
      if (!addresses.length) return [];
      if (addresses.length > 200)
        throw new Error("World repair batch too large");
      const data = await read(
        "filter_outcome_mints",
        marketsPage,
        JSON.stringify({ addresses }),
      );
      return data.markets;
    },
  };
}
