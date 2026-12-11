type Head = { height: number; hash: string };
type Store = {
  hGetAll(key: string): Promise<Record<string, string>>;
  multi(): {
    hSet(
      key: string,
      field: string,
      value: string,
    ): { pExpire(key: string, ms: number): { exec(): Promise<unknown> } };
  };
  del(key: string): Promise<unknown>;
};
type CheckpointOptions = {
  redis: Store;
  ttlMs: number;
  pageSize: number;
  namespace: string;
  tokenIds: string[];
  head: () => Promise<Head>;
  changed: (previous: Head, head: Head) => Promise<ReadonlySet<string>>;
  read: (ids: string[], head?: Head) => Promise<Map<string, bigint>>;
  onPage?: (
    ids: readonly string[],
    balances: ReadonlyMap<string, bigint>,
  ) => void;
  deadline?: number;
};
const hashOk = (v: unknown): v is string =>
  typeof v === "string" && /^0x[\da-f]{64}$/i.test(v);
function decode(raw: string, pageSize: number) {
  try {
    const row = JSON.parse(raw ?? "null");
    if (
      !row ||
      !Number.isSafeInteger(row.height) ||
      row.height < 0 ||
      !hashOk(row.hash) ||
      !Array.isArray(row.ids) ||
      !row.ids.length ||
      row.ids.length > pageSize ||
      !row.ids.every(
        (id: unknown) => typeof id === "string" && /^\d{1,78}$/.test(id),
      ) ||
      !Array.isArray(row.values) ||
      row.values.length !== row.ids.length ||
      !row.values.every(
        (v: unknown) => typeof v === "string" && /^\d{1,78}$/.test(v),
      )
    )
      return null;
    return row as Head & { ids: string[]; values: string[] };
  } catch {
    return null;
  }
}
export async function readFollowedInventoryPages(opts: CheckpointOptions) {
  const ids = [...new Set(opts.tokenIds)].sort();
  const key = "wallet-intel:followed-inventory:v1:" + opts.namespace;
  let storeOk = true;
  const degrade = () => {
    storeOk = false;
  };
  let saved: Record<string, string> = {};
  try {
    saved = await opts.redis.hGetAll(key);
  } catch {
    degrade();
  }
  const head = storeOk ? await opts.head().catch(() => null) : null;
  const changes = new Map<string, Promise<ReadonlySet<string> | null>>();
  const priorById = new Map<string, { block: Head; value: string }>();
  const wanted = new Set(ids);
  for (const raw of Object.values(saved)) {
    const row = decode(raw, opts.pageSize);
    if (!row) continue;
    for (const [j, id] of row.ids.entries())
      if (
        wanted.has(id) &&
        (priorById.get(id)?.block.height ?? -1) < row.height
      )
        priorById.set(id, { block: row, value: row.values[j] });
  }
  const out = new Map<string, bigint>();
  let resumed = 0,
    reread = 0;
  for (let i = 0; i < ids.length; i += opts.pageSize) {
    if (opts.deadline != null && Date.now() >= opts.deadline)
      throw Error("Followed inventory page deadline");
    const page = ids.slice(i, i + opts.pageSize);
    const missing: string[] = [];
    for (const id of page) {
      const previous = priorById.get(id);
      if (previous && head) {
        const anchor = previous.block.height + ":" + previous.block.hash;
        if (!changes.has(anchor))
          changes.set(
            anchor,
            opts.changed(previous.block, head).catch(() => null),
          );
        const changed = await changes.get(anchor);
        if (changed && !changed.has(id)) {
          out.set(id, BigInt(previous.value));
          resumed++;
          continue;
        }
      }
      missing.push(id);
    }
    let anchored = !!head;
    if (missing.length) {
      let found: Map<string, bigint>;
      try {
        found = await opts.read(missing, head ?? undefined);
      } catch (err) {
        // Canonical historical reads may not be supported by this RPC.
        // Never combine a live fallback with a different block in one page.
        if (!head || (opts.deadline && Date.now() >= opts.deadline)) throw err;
        found = await opts.read(page);
        anchored = false;
        resumed -= page.length - missing.length;
        for (const id of page) out.delete(id);
        missing.splice(0, missing.length, ...page);
      }
      for (const id of missing) {
        const value = found.get(id);
        if (typeof value !== "bigint" || value < 0n)
          throw Error("Incomplete followed inventory response");
        out.set(id, value);
        reread++;
      }
    }
    opts.onPage?.(page, out);
    if (head && anchored && storeOk) {
      try {
        await opts.redis
          .multi()
          .hSet(
            key,
            String(i),
            JSON.stringify({
              ...head,
              ids: page,
              values: page.map((id) => {
                const value = out.get(id);
                if (value == null) throw Error("Incomplete checkpoint page");
                return value.toString();
              }),
            }),
          )
          .pExpire(key, opts.ttlMs)
          .exec();
      } catch {
        degrade();
      }
    }
  }
  // Completed inventories need no checkpoint. Costs nothing on the next
  // healthy run and never puts an old balance in a user's current portfolio.
  return {
    balances: out,
    resumed,
    reread,
    checkpointKey: storeOk ? key : null,
  };
}
