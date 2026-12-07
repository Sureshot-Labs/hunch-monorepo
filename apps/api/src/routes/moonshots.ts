import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { snapshotSchema, type Snapshot } from "../services/moonshots-domain.js";
export function createMoonshotsRoutes(
  read: () => Promise<Snapshot>,
): FastifyPluginAsync {
  return async (app) => {
    app.withTypeProvider<ZodTypeProvider>().get(
      "/discovery/moonshots",
      {
        schema: {
          tags: ["Discovery"],
          summary:
            "Low-price trend candidates with verified two-sided $25 depth and optional watch-only ideas",
          response: {
            200: snapshotSchema,
            503: z.object({
              code: z.literal("moonshots_unavailable"),
              error: z.string(),
            }),
          },
        },
      },
      async (_req, reply) => {
        reply.header("Cache-Control", "no-store");
        try {
          return await read();
        } catch {
          return reply.header("Retry-After", "60").code(503).send({
            code: "moonshots_unavailable",
            error: "No fresh verified Moonshots snapshot",
          });
        }
      },
    );
  };
}
