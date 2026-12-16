import { z } from "zod";
import {
  address,
  ensure,
  orderResponse,
  signature,
  validateOrder,
  WorldError,
  type Terms,
} from "./trade-contract.js";
import { marketSchema } from "./catalog.js";
import { activityPage, positionPage } from "./trade-portfolio.js";

// Fixed origins, redacted errors and no redirects: credentials and signed bytes
// never reach a client supplied endpoint. Lander is single-dispatch, not an RPC fallback.
export function worldProvider(key: string, request: typeof fetch = fetch) {
  ensure(key.trim(), "world_not_configured");
  async function json(url: URL, payload?: object) {
    try {
      const response = await request(url, {
        method: payload ? "POST" : "GET",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: {
          "x-api-key": key,
          ...(payload ? { "content-type": "application/json" } : {}),
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
      const value: unknown = await response.json();
      if (!response.ok) {
        const code = z.object({ code: z.string() }).safeParse(value);
        throw new WorldError(
          code.success && code.data.code === "route_not_found"
            ? "no_route"
            : "world_unavailable",
        );
      }
      return value;
    } catch (e) {
      if (e instanceof WorldError) throw e;
      throw new WorldError("world_unavailable");
    }
  }
  function metadata(path: string, params: Record<string, string>) {
    const url = new URL("https://api.world.xyz/api/v1/" + path);
    url.search = new URLSearchParams(params).toString();
    return json(url);
  }
  return {
    async market(id: string) {
      const ticker = id.slice(6);
      ensure(
        id.startsWith("world:") && ticker && ticker !== "." && ticker !== "..",
        "invalid_market",
      );
      return marketSchema.parse(
        await metadata("market/" + encodeURIComponent(ticker), {}),
      );
    },
    async positions(wallet: string) {
      return positionPage.parse(
        await metadata("positions", { wallet: address.parse(wallet) }),
      );
    },
    async activity(wallet: string, cursor?: string) {
      return activityPage.parse(
        await metadata("activity", {
          wallet: address.parse(wallet),
          limit: "50",
          ...(cursor ? { cursor } : {}),
        }),
      );
    },
    async order(terms: Terms, build: boolean) {
      const url = new URL("https://quote-api.world.xyz/order");
      url.search = new URLSearchParams({
        inputMint: terms.inputMint,
        outputMint: terms.outputMint,
        amount: terms.amountRaw,
        transactionVersion: "v0",
        slippageBps: String(terms.slippageBps),
        ...(build ? { userPublicKey: terms.wallet } : {}),
      }).toString();
      const quote = orderResponse.parse(await json(url));
      validateOrder(terms, quote);
      return quote;
    },
    async land(bytes: string, expected: string) {
      const reply = z
        .object({
          jsonrpc: z.literal("2.0"),
          id: z.literal(1),
          result: signature,
        })
        .parse(
          await json(new URL("https://lander.world.xyz"), {
            jsonrpc: "2.0",
            id: 1,
            method: "sendTransaction",
            params: [bytes, { encoding: "base64", skipPreflight: true }],
          }),
        );
      ensure(reply.result === expected, "signature_mismatch");
    },
  };
}

export type Provider = ReturnType<typeof worldProvider>;
