import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { Pool } from "@hunch/infra";
import { z } from "zod";
import {
  curatedAdminPostSchema,
  curatedAdminProfileSchema,
  curatedIdParams,
  curatedListQuery,
  curatedMarketQuery,
  editorMarketSchema,
  curatedPolymarketEventQuery,
  curatedPolymarketEventSchema,
  curatedPostCreate,
  curatedPostPatch,
  curatedProfileCreate,
  curatedProfilePatch,
  curatedPublishBody,
  curatedRevisionBody,
} from "../schemas/curated-feed.js";
import {
  changeCuratedPost,
  createCuratedPost,
  getCuratedPost,
  getCuratedProfile,
  listCurated,
  listCuratedPolymarketEventMarkets,
  readCuratedMarket,
  addQuotes,
  editorMarkets,
  saveCuratedProfile,
} from "../services/curated-feed.js";
import { SocialError } from "../services/social-primitives.js";

import { candidates } from "../services/editorial-search.js";
import { inbox } from "../services/fortuna-inbox.js";
import {
  addSources,
  asHandle,
  beginCheck,
  type Settings,
} from "../services/fortuna-collector.js";
import {
  automationSchema,
  configureAutomation,
} from "../services/fortuna-automation.js";
import { suggestCopy } from "../services/fortuna-ai.js";
type Permission = "content:read" | "content:write" | "content:publish";
type Dependencies = {
  db: Pool;
  fortuna?: Settings;
  authorize: (permission: Permission) => preHandlerHookHandler;
  canPublish: (request: FastifyRequest) => boolean;
};

function actor(request: FastifyRequest) {
  const identity = request.adminActor;
  if (identity?.kind !== "admin_account")
    throw new SocialError("curated_human_admin_required", 403);
  return identity.id;
}

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof SocialError)
    return reply.code(error.statusCode).send({ error: error.code });
  if (typeof error === "object" && error !== null && "code" in error) {
    if (error.code === "23505")
      return reply.code(409).send({
        error:
          "constraint" in error &&
          error.constraint === "curated_feed_profiles_handle"
            ? "curated_handle_exists"
            : "curated_id_exists",
      });
    if (["57014", "55P03", "40P01", "40001"].includes(String(error.code)))
      return reply
        .header("Retry-After", "1")
        .code(503)
        .send({ error: "curated_database_busy" });
  }
  throw error;
}

const profileResponse = z.object({ profile: curatedAdminProfileSchema });
const postResponse = z.object({ post: curatedAdminPostSchema });
const profileList = z.object({
  items: z.array(curatedAdminProfileSchema),
  nextCursor: z.string().nullable(),
});
const postList = z.object({
  items: z.array(curatedAdminPostSchema),
  nextCursor: z.string().nullable(),
});
const prefix = "/admin/content/curated";

export function registerAdminCuratedFeedRoutes(
  app: FastifyInstance,
  dependencies: Dependencies,
) {
  const router = app.withTypeProvider<ZodTypeProvider>();
  const { db, authorize, canPublish } = dependencies;
  const read = authorize("content:read");
  const write = authorize("content:write");
  const publish = authorize("content:publish");
  async function send<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    work: (actorId: string) => Promise<T>,
  ) {
    reply.header("Cache-Control", "no-store");
    try {
      return await work(actor(request));
    } catch (error) {
      return failure(reply, error);
    }
  }
  const settings = dependencies.fortuna ?? { apiKey: "", aiKey: "" };
  const lead = z
    .object({
      id: z.string().regex(/^[1-9]\d{0,19}$/),
      hash: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict();
  const path = prefix + "/inbox";
  router.get(
    path,
    {
      preHandler: read,
      schema: {
        querystring: z.object({
          filter: z
            .enum([
              "all",
              "thesis",
              "intel",
              "review",
              "pending",
              "skip",
              "dismissed",
            ])
            .default("all"),
          after: z.coerce.number().int().min(0).max(1000000).default(0),
        }),
      },
    },
    (req, res) =>
      send(req, res, () => inbox(db, req.query.filter, req.query.after)),
  );
  router.get(
    path + "/draft/:id",
    { preHandler: read, schema: { params: curatedIdParams } },
    (req, res) =>
      send(req, res, async () => ({
        lead: (await inbox(db, "linked", 0, req.params.id)).items[0] ?? null,
      })),
  );
  router.post(
    path + "/sources",
    {
      preHandler: write,
      schema: {
        body: z
          .object({ handles: z.array(z.string().max(120)).min(1).max(50) })
          .strict(),
      },
    },
    (req, res) =>
      send(req, res, async () => ({
        added: await addSources(db, req.body.handles),
      })),
  );
  router.post(
    path + "/automation",
    {
      preHandler: [write, publish],
      schema: {
        body: z
          .object({
            handle: z.string().max(15),
            rule: automationSchema,
            previous: z.iso.datetime().nullable(),
          })
          .strict(),
      },
    },
    (req, res) =>
      send(req, res, (id) =>
        configureAutomation(
          db,
          id,
          asHandle(req.body.handle),
          req.body.rule,
          req.body.previous,
        ),
      ),
  );
  router.patch(
    path + "/sources",
    {
      preHandler: write,
      schema: {
        body: z
          .object({ handle: z.string().max(120), enabled: z.boolean() })
          .strict(),
      },
    },
    (req, res) =>
      send(req, res, async () => {
        const saved = await db.query(
          "update fortuna_sources set enabled=$2, automation=case when $2 then automation end,configured_at=case when $2 then configured_at end,configured_by=case when $2 then configured_by end where handle=$1 and (automation is null or $3)",
          [asHandle(req.body.handle), req.body.enabled, canPublish(req)],
        );
        if (!saved.rowCount) throw new SocialError("fortuna_not_found", 404);
        return { ok: true };
      }),
  );
  router.post(
    path + "/check",
    {
      preHandler: write,
      schema: {
        body: z
          .object({
            handle: z.string().min(1).max(120).optional(),
            url: z.string().min(1).max(512).optional(),
          })
          .strict()
          .refine((b) => !(b.handle && b.url)),
      },
    },
    (req, res) =>
      send(req, res, async () => {
        const job = await beginCheck(db, settings, req.body);
        void job.done.catch(() =>
          req.log.error({ runId: job.id }, "Fortuna check interrupted"),
        );
        return { id: job.id };
      }),
  );
  router.post(
    path + "/summary",
    { preHandler: write, schema: { body: lead } },
    (req, res) =>
      send(req, res, () =>
        suggestCopy(
          db,
          settings.aiKey,
          req.body.id,
          req.body.hash,
          settings.request,
        ),
      ),
  );
  router.patch(
    path,
    {
      preHandler: write,
      schema: { body: lead.extend({ dismissed: z.boolean() }) },
    },
    (req, res) =>
      send(req, res, async () => {
        const result = await db.query(
          "update fortuna_inbox set dismissed=$3 where tweet_id=$1 and content_hash=$2 and draft_id is null",
          [req.body.id, req.body.hash, req.body.dismissed],
        );
        if (!result.rowCount) throw new SocialError("fortuna_changed", 409);
        return { ok: true };
      }),
  );
  router.get(
    `${prefix}/profiles`,
    {
      preHandler: read,
      schema: { querystring: curatedListQuery, response: { 200: profileList } },
    },
    (request, reply) =>
      send(request, reply, async () =>
        profileList.parse(await listCurated(db, "profiles", request.query)),
      ),
  );
  router.get(
    `${prefix}/posts`,
    {
      preHandler: read,
      schema: {
        querystring: curatedListQuery.extend({
          status: z.enum(["draft", "published", "removed"]).optional(),
          q: z.string().trim().max(120).optional(),
        }),
        response: { 200: postList },
      },
    },
    (request, reply) =>
      send(request, reply, async () =>
        postList.parse(await listCurated(db, "posts", request.query)),
      ),
  );
  router.get(
    prefix + "/markets",
    {
      preHandler: read,
      schema: {
        querystring: z.object({ q: z.string().trim().min(2).max(240) }),
        response: { 200: z.object({ items: z.array(editorMarketSchema) }) },
      },
    },
    (req, res) =>
      send(req, res, async () => {
        const matches = await candidates(
          db,
          req.query.q,
          new Date().toISOString(),
          [],
          false,
        );
        return {
          items: await editorMarkets(
            db,
            matches.map((m) => m.id),
          ),
        };
      }),
  );
  router.get(
    `${prefix}/market`,
    {
      preHandler: read,
      schema: {
        querystring: curatedMarketQuery,
        response: { 200: editorMarketSchema },
      },
    },
    (request, reply) =>
      send(
        request,
        reply,
        async () =>
          (
            await addQuotes(db, [
              await readCuratedMarket(db, request.query.marketId),
            ])
          )[0],
      ),
  );
  router.get(
    `${prefix}/polymarket-event`,
    {
      preHandler: read,
      schema: {
        querystring: curatedPolymarketEventQuery,
        response: { 200: curatedPolymarketEventSchema },
      },
    },
    (request, reply) =>
      send(request, reply, () =>
        listCuratedPolymarketEventMarkets(db, request.query),
      ),
  );
  router.get(
    `${prefix}/profiles/:id`,
    {
      preHandler: read,
      schema: { params: curatedIdParams, response: { 200: profileResponse } },
    },
    (request, reply) =>
      send(request, reply, async () => ({
        profile: await getCuratedProfile(db, request.params.id),
      })),
  );
  router.get(
    `${prefix}/posts/:id`,
    {
      preHandler: read,
      schema: { params: curatedIdParams, response: { 200: postResponse } },
    },
    (request, reply) =>
      send(request, reply, async () => ({
        post: await getCuratedPost(db, request.params.id),
      })),
  );
  router.post(
    `${prefix}/profiles`,
    {
      preHandler: write,
      schema: {
        body: curatedProfileCreate,
        response: { 200: profileResponse },
      },
    },
    (request, reply) =>
      send(request, reply, async (id) => ({
        profile: await saveCuratedProfile(
          db,
          id,
          request.body.id,
          request.body,
        ),
      })),
  );
  router.patch(
    `${prefix}/profiles/:id`,
    {
      preHandler: write,
      schema: {
        params: curatedIdParams,
        body: curatedProfilePatch,
        response: { 200: profileResponse },
      },
    },
    (request, reply) =>
      send(request, reply, async (id) => ({
        profile: await saveCuratedProfile(
          db,
          id,
          request.params.id,
          request.body,
          request.body.expectedRevision,
        ),
      })),
  );
  router.post(
    `${prefix}/posts`,
    {
      preHandler: write,
      schema: { body: curatedPostCreate, response: { 200: postResponse } },
    },
    (request, reply) =>
      send(request, reply, async (id) => ({
        post: await createCuratedPost(db, id, request.body.id, request.body),
      })),
  );
  router.patch(
    `${prefix}/posts/:id`,
    {
      preHandler: write,
      schema: {
        params: curatedIdParams,
        body: curatedPostPatch,
        response: { 200: postResponse },
      },
    },
    (request, reply) =>
      send(request, reply, async (id) => ({
        post: await changeCuratedPost(
          db,
          id,
          request.params.id,
          request.body.expectedRevision,
          {
            kind: "edit",
            input: request.body,
            canPublish: canPublish(request),
          },
        ),
      })),
  );
  for (const kind of ["publish", "remove"] as const) {
    router.post(
      `${prefix}/posts/:id/${kind}`,
      {
        preHandler: publish,
        schema: {
          params: curatedIdParams,
          body: kind === "publish" ? curatedPublishBody : curatedRevisionBody,
          response: { 200: postResponse },
        },
      },
      (request, reply) =>
        send(request, reply, async (id) => ({
          post: await changeCuratedPost(
            db,
            id,
            request.params.id,
            request.body.expectedRevision,
            kind === "publish"
              ? {
                  kind,
                  expectedProfileRevision: curatedPublishBody.parse(
                    request.body,
                  ).expectedProfileRevision,
                }
              : { kind: "remove" },
          ),
        })),
    );
  }
}
