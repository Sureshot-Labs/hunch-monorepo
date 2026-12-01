import assert from "node:assert/strict";
import { mock } from "node:test";
import Fastify from "fastify";
import swagger from "@fastify/swagger";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from "fastify-type-provider-zod";

Object.assign(process.env, {
  HUNCH_RUNTIME_SECRETS_LOADED: "1",
  NODE_ENV: "test",
  DATABASE_URL: "postgres://test:test@127.0.0.1:1/agent_openapi_test",
  REDIS_URL: "redis://127.0.0.1:1",
  JWT_SECRET: "agent-openapi-test",
  PRIVY_APP_ID: "agent-openapi-test",
  PRIVY_APP_SECRET: "agent-openapi-test",
});
const feedSelections: string[] = [];
mock.module(new URL("./db.ts", import.meta.url).href, {
  namedExports: {
    pool: {
      query: (sql: string) => {
        if (sql.includes("select payload,effective_at from runtime_policies"))
          return { rows: [] };
        if (sql === "select pg_current_snapshot()::text as snapshot")
          return { rows: [{ snapshot: "100:100:" }] };
        if (sql.startsWith("with chosen as (")) {
          feedSelections.push(sql);
          return { rows: [] };
        }
        throw new Error("Unexpected database access");
      },
    },
  },
});
globalThis.fetch = async () => {
  throw new Error("Network forbidden in OpenAPI test");
};
const { socialRoutes } = await import("./routes/social.js");
const app = Fastify();
app.setValidatorCompiler(validatorCompiler);
app.setSerializerCompiler(serializerCompiler);
await app.register(swagger, {
  openapi: { info: { title: "Social", version: "1" } },
  transform: jsonSchemaTransform,
});
await app.register(socialRoutes);
try {
  await app.ready();
  const spec = app.swagger();
  assert.ok(spec.paths?.["/theses"]);
  assert.ok(spec.paths?.["/theses/{id}"]);
  assert.ok(spec.paths?.["/social/feed"]);
  const encoded = JSON.stringify(spec.paths?.["/theses/{id}"]?.get);
  for (const key of [
    "purchaseMode",
    "entryQuoteAsOf",
    "sources",
    "isAgent",
    "top_ask_no_depth_fees_or_slippage",
  ])
    assert.ok(encoded.includes(key), key);
  const postOperation = spec.paths?.["/theses"]?.post;
  assert.ok(postOperation && "requestBody" in postOperation);
  const post = JSON.stringify(postOperation.requestBody);
  assert.ok(post.includes("purchaseRef"));
  assert.ok(!post.includes("purchaseMode"));
  assert.ok(JSON.stringify(spec).includes("paperPerformance"));
  const home = JSON.stringify(spec.paths?.["/social/feed"]?.get);
  assert.ok(home.includes("includeCurated") && home.includes('"curated"'));
  for (const scoped of ["/users/{id}/theses", "/markets/{marketId}/theses"])
    assert.ok(!JSON.stringify(spec.paths?.[scoped]?.get).includes('"curated"'));
  for (const [url, selectsCurated] of [
    ["/social/feed", false],
    ["/social/feed?includeCurated=1", true],
    ["/social/feed?includeCurated=1&marketId=limitless%3Atest", false],
  ] as const) {
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { items: [], nextCursor: null });
    assert.equal(
      feedSelections.at(-1)?.includes("from curated_feed_posts"),
      selectsCurated,
    );
  }
  assert.equal(
    (await app.inject("/social/feed?includeCurated=true")).statusCode,
    400,
  );
  console.log(
    "Social OpenAPI and HTTP: paper fields additive, Publish remains real-only, curated is opt-in Home only",
  );
} finally {
  await app.close();
}
