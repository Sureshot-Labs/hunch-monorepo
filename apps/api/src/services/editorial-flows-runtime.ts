import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import type { RedisClientType } from "redis";
import { getRedis } from "../redis.js";
import {
  FLOW_TRIGGER_USD,
  FLOW_WINDOW_SECONDS,
  detectEditorialFlows,
  flowTriggers,
  isRollingPriceRound,
  parseFlowPrint,
  relatedHeadline,
  type FlowPrint,
  type EditorialFlow,
} from "./editorial-flows.js";
import { fetchPolymarketDataApiV2Page } from "./polymarket-data-api-v2.js";

const PREFIX = "editorial:fast-flows:v1:";
const DATA = PREFIX + "snapshot",
  LEASE = PREFIX + "tick";
const INTERVAL = 120;
const KEEP = 48 * 3600;
const TRIGGER_LIMIT = 4;
type Page = {
  data: (FlowPrint | null)[];
  nextCursor: string | null;
  unsupported?: number;
};

// Exclude only the upstream unassigned-market sentinel from broad discovery.
// In a contract-specific read every missing fill still invalidates the story.
export function flowPageRow(
  row: unknown,
  scoped: boolean,
  rejected: (reason: string) => void,
) {
  if (
    !scoped &&
    row &&
    typeof row === "object" &&
    "outcome_index" in row &&
    row.outcome_index === 999 &&
    "condition_id" in row &&
    typeof row.condition_id === "string" &&
    /^0x03[0-9a-f]{60}$/i.test(row.condition_id) &&
    "outcome" in row &&
    row.outcome === "" &&
    "slug" in row &&
    row.slug === ""
  )
    return "unsupported" as const;
  return parseFlowPrint(row, rejected);
}
type Story = EditorialFlow & { context: ReturnType<typeof relatedHeadline> };
type Snapshot = {
  items: Story[];
  checked: string[];
  asOf: number;
  lastSuccess: number | null;
  diagnostics: Record<string, number>;
  status: "ok" | "partial" | "unavailable";
};
type Reader = Pick<RedisClientType, "get" | "mGet" | "zRange">;

async function loadHeadlines(redis: Reader) {
  const ids = await redis.zRange("ai:map_search:v1:recent_evidence", -300, -1);
  if (!ids.length) return [];
  const docs = await redis.mGet(
    ids.map((id) => "ai:map_search:v1:evidence:" + id),
  );
  return docs.flatMap((raw) => {
    if (!raw) return [];
    try {
      return [JSON.parse(raw) as unknown];
    } catch {
      return [];
    }
  });
}

export async function collectEditorialFlows(input: {
  prior: Snapshot | null;
  now: number;
  read: (params: Record<string, string>, cursor?: string) => Promise<Page>;
  headlines: () => Promise<unknown[]>;
}): Promise<Snapshot> {
  const { prior, now } = input;
  const items = (prior?.items ?? []).filter(
    (s) => Date.parse(s.exit.lastAt) / 1000 > now - KEEP,
  );
  const diagnostics = {
    sampled: 0,
    extraPages: 0,
    overlappingPages: 0,
    rollingPriceRounds: 0,
    invalid: 0,
    unsupported: 0,
    triggered: 0,
    scanned: 0,
    failed: 0,
    truncated: 0,
    found: 0,
    withdrawn: 0,
    newsFailed: 0,
  };
  // Two extra reads across the entire scan, within the original time limit.
  // Never sum a boundary transaction twice. An overlap is ambiguous because
  // several legitimate maker fills may share one transaction hash.
  const windowPage = async (params: Record<string, string>) => {
    const first = await input.read(params);
    if (
      !first.nextCursor ||
      diagnostics.extraPages >= 2 ||
      first.data.some((t) => t && t.timestamp < now - FLOW_WINDOW_SECONDS)
    )
      return first;
    diagnostics.extraPages++;
    try {
      const second = await input.read(params, first.nextCursor);
      const seen = new Set(first.data.map((t) => t?.hash));
      if (
        second.nextCursor === first.nextCursor ||
        second.data.some((t) => t && seen.has(t.hash))
      ) {
        diagnostics.overlappingPages++;
        return first;
      }
      return {
        data: first.data.concat(second.data),
        unsupported: (first.unsupported ?? 0) + (second.unsupported ?? 0),
        nextCursor: second.nextCursor,
      };
    } catch {
      diagnostics.failed++;
      return first;
    }
  };
  let page: Page;
  try {
    page = await windowPage({
      taker_only: "true",
      filter_type: "CASH",
      filter_amount: String(FLOW_TRIGGER_USD),
      limit: "500",
    });
  } catch {
    return {
      items,
      diagnostics: { ...diagnostics, failed: 1 },
      status: "unavailable",
      asOf: now,
      checked: prior?.checked ?? [],
      lastSuccess: prior?.lastSuccess ?? null,
    };
  }
  const valid = page.data.filter((t): t is FlowPrint => !!t);
  diagnostics.unsupported = page.unsupported ?? 0;
  diagnostics.sampled = page.data.length + diagnostics.unsupported;
  diagnostics.invalid = page.data.length - valid.length;
  if (
    page.nextCursor &&
    !valid.some((t) => t.timestamp < now - FLOW_WINDOW_SECONDS)
  )
    diagnostics.truncated++;
  const editorial = valid.filter((t) => !isRollingPriceRound(t));
  diagnostics.rollingPriceRounds = valid.length - editorial.length;
  const triggers = flowTriggers(editorial, now);
  diagnostics.triggered = triggers.length;
  const checked = (prior?.checked ?? []).filter((id) => triggers.includes(id));
  const order = [...triggers.filter((id) => !checked.includes(id)), ...checked];
  for (const id of order.slice(0, TRIGGER_LIMIT)) {
    try {
      const scoped = await windowPage({
        taker_only: "false",
        condition: id,
        limit: "500",
      });
      diagnostics.scanned++;
      const rows = scoped.data.filter(
        (t): t is FlowPrint => !!t && t.condition === id,
      );
      if (rows.length !== scoped.data.length) {
        diagnostics.invalid += scoped.data.length - rows.length;
        continue;
      }
      if (
        scoped.nextCursor &&
        !rows.some((t) => t.timestamp < now - FLOW_WINDOW_SECONDS)
      ) {
        diagnostics.truncated++;
        continue;
      }
      // Rebuild an overlapping window when late prints arrive. A rolling
      // cutoff must not turn the same sale into a second, cheaper entry.
      const previous = items.filter((i) => i.conditionId === id);
      for (const story of previous) {
        const from = Date.parse(story.entry.firstAt) / 1000;
        if (from < now - FLOW_WINDOW_SECONDS) continue;
        const index = items.indexOf(story);
        items.splice(index, 1);
        diagnostics.withdrawn++;
      }
      for (const flow of detectEditorialFlows(rows, now)) {
        const hashes = new Set([
          ...flow.entry.transactions,
          ...flow.exit.transactions,
        ]);
        const priorFlow = previous.find(
          (i) =>
            i.wallet === flow.wallet &&
            i.tokenId === flow.tokenId &&
            [...i.entry.transactions, ...i.exit.transactions].some((h) =>
              hashes.has(h),
            ),
        );
        if (priorFlow) {
          if (items.includes(priorFlow)) continue;
          diagnostics.withdrawn--;
        } else diagnostics.found++;
        items.push({
          ...flow,
          context:
            priorFlow?.entry.firstAt === flow.entry.firstAt
              ? priorFlow.context
              : null,
        });
      }
    } catch {
      diagnostics.failed++;
    }
  }
  const recent = items
    .sort((a, b) => b.exit.lastAt.localeCompare(a.exit.lastAt))
    .slice(0, 30);
  if (recent.length) {
    try {
      const docs = await input.headlines();
      for (const row of recent)
        row.context = relatedHeadline(row, docs, now * 1000);
    } catch {
      diagnostics.newsFailed++;
    }
  }
  const partial =
    diagnostics.failed ||
    diagnostics.truncated ||
    diagnostics.invalid ||
    diagnostics.newsFailed ||
    triggers.length > TRIGGER_LIMIT;
  return {
    items: recent,
    asOf: now,
    lastSuccess: partial ? (prior?.lastSuccess ?? null) : now,
    checked: [...order.slice(TRIGGER_LIMIT), ...order.slice(0, TRIGGER_LIMIT)],
    diagnostics,
    status: partial ? "partial" : "ok",
  };
}

async function loadSnapshot(redis: Reader) {
  const data = await redis.get(DATA);
  return data ? (JSON.parse(data) as Snapshot) : null;
}

export async function readEditorialFlows(redis: Reader | null) {
  const s = redis && (await loadSnapshot(redis));
  if (!s) return { status: redis ? "pending" : "unavailable", items: [] };
  const now = Date.now() / 1000;
  return {
    status: now - s.asOf > INTERVAL * 3 ? "stale" : s.status,
    asOf: new Date(s.asOf * 1000).toISOString(),
    lastCompleteAt: s.lastSuccess
      ? new Date(s.lastSuccess * 1000).toISOString()
      : null,
    diagnostics: s.diagnostics,
    items: s.items.filter((x) => Date.parse(x.exit.lastAt) / 1000 > now - KEEP),
    basis:
      "Sampled executions only. Gross cash difference before fees is not account P&L. Headline matches do not establish cause.",
  };
}

export function startEditorialFlows(baseUrl: string, log: FastifyBaseLogger) {
  let running = false;
  const controller = new AbortController();
  async function tick() {
    if (running || controller.signal.aborted) return;
    running = true;
    try {
      const redis = await getRedis();
      const owner = randomUUID();
      if (
        !redis ||
        !(await redis.set(LEASE, owner, { NX: true, EX: INTERVAL - 1 }))
      )
        return;
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(25000),
      ]);
      const rejected: Record<string, number> = {};
      const result = await collectEditorialFlows({
        now: Math.floor(Date.now() / 1000),
        prior: await loadSnapshot(redis),
        read: async (params, cursor) => {
          const page = await fetchPolymarketDataApiV2Page({
            baseUrl,
            cursor,
            params,
            endpoint: "trades",
            parseRow: (row) =>
              flowPageRow(row, !!params.condition, (reason) => {
                const key = "invalid_" + reason;
                rejected[key] = (rejected[key] ?? 0) + 1;
              }),
            timeoutMs: 4000,
            signal,
            lane: "background",
          });
          const data = page.data.filter((r) => r !== "unsupported");
          return {
            data,
            nextCursor: page.nextCursor,
            unsupported: page.data.length - data.length,
          };
        },
        headlines: () => loadHeadlines(redis),
      });
      Object.assign(result.diagnostics, rejected);
      if (controller.signal.aborted) return;
      const stored = await redis.eval(
        "if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end redis.call('SET',KEYS[2],ARGV[2],'EX',ARGV[3]) return 1",
        {
          keys: [LEASE, DATA],
          arguments: [owner, JSON.stringify(result), String(KEEP)],
        },
      );
      if (stored)
        log.info(
          {
            event: "editorial_flows",
            status: result.status,
            ...result.diagnostics,
          },
          "Editorial trade scan",
        );
    } catch {
      log.warn(
        { event: "editorial_flows", status: "unavailable" },
        "Editorial trade scan unavailable",
      );
    } finally {
      running = false;
    }
  }
  const timer = setInterval(() => void tick(), INTERVAL * 1000);
  timer.unref();
  void tick();
  return async () => {
    clearInterval(timer);
    controller.abort();
  };
}
