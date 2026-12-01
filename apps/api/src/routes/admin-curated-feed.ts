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
  curatedMarketSchema,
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
  saveCuratedProfile,
} from "../services/curated-feed.js";
import { SocialError } from "../services/social-primitives.js";

type Permission = "content:read" | "content:write" | "content:publish";
type Dependencies = {
  db: Pool;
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
  const z = app.withTypeProvider<ZodTypeProvider>();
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
  z.get(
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
  z.get(
    `${prefix}/posts`,
    {
      preHandler: read,
      schema: { querystring: curatedListQuery, response: { 200: postList } },
    },
    (request, reply) =>
      send(request, reply, async () =>
        postList.parse(await listCurated(db, "posts", request.query)),
      ),
  );
  z.get(
    `${prefix}/market`,
    {
      preHandler: read,
      schema: {
        querystring: curatedMarketQuery,
        response: { 200: curatedMarketSchema },
      },
    },
    (request, reply) =>
      send(request, reply, () => readCuratedMarket(db, request.query.marketId)),
  );
  z.get(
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
  z.get(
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
  z.get(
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
  z.post(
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
  z.patch(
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
  z.post(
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
  z.patch(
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
    z.post(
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
