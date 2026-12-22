import type {
  FastifyInstance,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";
import { z } from "zod";
import {
  address,
  signature,
  tradeIntent,
  WorldError,
  ensure,
} from "./trade-contract.js";
import type { WorldCore } from "./trade-core.js";
import type { Scope } from "./trade-store.js";

// Opt-in only. Authentication resolves X-HUNCH-WALLET against the session;
// the body can neither supply a user id nor change the signing wallet.
export function registerWorldRoutes(
  app: FastifyInstance,
  service: WorldCore,
  auth: preHandlerHookHandler,
) {
  function route(
    method: "GET" | "POST",
    path: string,
    handle: (s: Scope, r: FastifyRequest) => Promise<unknown>,
  ) {
    app.route({
      method,
      url: "/trade/world/" + path,
      preHandler: auth,
      bodyLimit: 4096,
      handler: async (req, reply) => {
        reply.header("cache-control", "private, no-store");
        if (!req.user?.id || !req.walletAddress)
          return reply.code(401).send({ code: "unauthorized" });
        try {
          const scope = { userId: req.user.id, wallet: req.walletAddress };
          const value = await handle(scope, req);
          return reply.send(value);
        } catch (e) {
          // Keep the refusal diagnosable without logging request payloads,
          // wallet addresses, RPC URLs or provider exception messages.
          if (path === "prepare" || path === "submit" || path === "quote") {
            const body = req.body as Partial<Record<string, unknown>> | null;
            const marketId =
              path === "submit"
                ? undefined
                : z
                    .string()
                    .max(134)
                    .regex(/^world:[A-Z0-9]{1,28}(?:-[A-Z0-9.]{1,30})+$/)
                    .safeParse(body?.marketId).data;
            req.log.warn(
              {
                userId: req.user.id,
                stage: path,
                tradeRequestId: z.uuid().safeParse(body?.requestId).data,
                marketId,
                side: z.enum(["BUY", "SELL"]).safeParse(body?.side).data,
                reason:
                  e instanceof WorldError
                    ? e.code
                    : e instanceof z.ZodError
                      ? "invalid_response"
                      : "world_unavailable",
                rpcCode:
                  e &&
                  typeof e === "object" &&
                  "rpcCode" in e &&
                  typeof e.rpcCode === "number"
                    ? e.rpcCode
                    : undefined,
              },
              "World trade request failed",
            );
          }
          if (e instanceof WorldError) {
            const status =
              e.code === "unknown_attempt"
                ? 404
                : e.code === "world_unavailable" ||
                    e.code === "simulation_not_ready"
                  ? 503
                  : e.code === "not_allowed"
                    ? 403
                    : 409;
            return reply.code(status).send({ code: e.code });
          }
          return reply.code(503).send({ code: "world_unavailable" });
        }
      },
    });
  }
  function parse<T>(schema: z.ZodType<T>, data: unknown) {
    const value = schema.safeParse(data);
    ensure(value.success, "bad_request");
    return value.data;
  }
  const capacityRequest = tradeIntent.extend({
    capacity: z.enum(["max", "half", "amount"]),
    connectedExternalWalletRefs: z.array(z.string().min(1).max(128)).max(64),
  });
  route("POST", "quote", (s, r) => {
    if (r.body && typeof r.body === "object" && "capacity" in r.body) {
      const { capacity, connectedExternalWalletRefs, ...intent } = parse(
        capacityRequest,
        r.body,
      );
      return service.capacity(s, intent, capacity, connectedExternalWalletRefs);
    }
    if (r.body && typeof r.body === "object" && "estimateNetwork" in r.body) {
      const { estimateNetwork, ...intent } = parse(
        tradeIntent.extend({ estimateNetwork: z.literal(true) }),
        r.body,
      );
      return service.quote(s, intent, estimateNetwork);
    }
    return service.quote(s, parse(tradeIntent, r.body));
  });
  route("POST", "prepare", (s, r) =>
    service.prepare(s, parse(tradeIntent, r.body)),
  );
  route("POST", "acknowledge", (s, r) =>
    service.acknowledge(
      s,
      parse(
        z.strictObject({
          requestId: z.uuid(),
          acceptUnknownResult: z.literal(true),
        }),
        r.body,
      ).requestId,
    ),
  );
  route("POST", "submit", (s, r) => {
    const input = parse(
      z.strictObject({ requestId: z.uuid(), signature }),
      r.body,
    );
    return service.submit(s, input.requestId, input.signature);
  });
  route("GET", "orders/:requestId", (s, r) =>
    service.status(
      s,
      parse(z.object({ requestId: z.uuid() }), r.params).requestId,
    ),
  );
  route("GET", "pending", (s, r) =>
    service.pending(s, parse(z.strictObject({ mint: address }), r.query).mint),
  );
  route("POST", "settle", (s, r) => {
    const input = parse(
      z.strictObject({
        cursor: z.string().min(1).max(256).optional(),
        outcomeMint: address.optional(),
      }),
      r.body,
    );
    return service.settle(s, input.cursor, input.outcomeMint);
  });
  route("GET", "account", (s) => service.account(s));
  route("GET", "activity", (s, r) =>
    service.history(
      s,
      parse(
        z.strictObject({ cursor: z.string().min(1).max(256).optional() }),
        r.query,
      ).cursor,
    ),
  );
}
