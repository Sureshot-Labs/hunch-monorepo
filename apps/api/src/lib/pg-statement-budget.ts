import { tx, type Pool, type PoolClient } from "@hunch/infra";

/** Call only inside the owning transaction. Keep a stricter server policy.
 * The server cancels a blocked statement even if the JS observer has left. */
export async function limitPositionStatement(
  client: Pick<PoolClient, "query">,
  remainingMs: () => number,
) {
  const ms = Math.max(1, Math.min(2147483647, Math.floor(remainingMs())));
  await client.query(
    `select set_config('statement_timeout',
    least($1::int,coalesce(nullif(setting::int,0),$1::int))::text,true)
    from pg_settings where name='statement_timeout'`,
    [ms],
  );
  remainingMs();
}
export async function inPositionStatementBudget<T>(
  pool: Pool,
  remainingMs: () => number,
  run: (client: PoolClient) => Promise<T>,
) {
  remainingMs();
  return tx(pool, async (client) => {
    await limitPositionStatement(client, remainingMs);
    const result = await run(client);
    remainingMs();
    return result;
  });
}
