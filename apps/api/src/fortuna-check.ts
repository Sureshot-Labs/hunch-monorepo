// Manual API-container probe via run-with-secrets.js. No startup or scheduled calls.
import { env } from "./env.js";
import { createFortunaClient, FortunaError } from "./services/fortuna.js";

async function check(handle?: string) {
  const client = createFortunaClient(env.fortunaApiKey);
  const authenticated = await client.checkAuth();
  if (!handle) return { authenticated };
  const account = await client.findAccount(handle);
  if (!account) return { authenticated, found: false };
  const until = Math.floor(Date.now() / 1000);
  const { items, nextCursor } = await client.feedPage({
    accounts: [account.slug],
    since: until - 7 * 86400,
    until,
    pageSize: 10,
  });
  return {
    authenticated,
    found: true,
    sampled: items.length,
    withSource: items.filter((t) => t.source_url && t.source_content.trim())
      .length,
    withMarket: items.filter((t) => t.match).length,
    hasMore: nextCursor !== null,
  };
}

try {
  console.log(JSON.stringify(await check(process.argv[2])));
} catch (error) {
  console.error(
    JSON.stringify({
      fortuna: error instanceof FortunaError ? error.code : "failed",
    }),
  );
  process.exitCode = 1;
}
