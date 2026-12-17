import type { Pool } from "@hunch/infra";
import {
  boundedPages,
  type ScheduledIntelPages,
} from "../lib/pg-bounded-pages.js";
import type { RedisClientType } from "redis";
import { createHash } from "node:crypto";
import {
  buildPolymarketAssetBindings,
  type PolymarketAssetBinding,
  type PolymarketBindingMarketSource,
} from "@hunch/db";
import { normalizePolymarketAssetId } from "@hunch/shared";

type Db = Pick<Pool, "query">;
export const WALLET_INTEL_CATALOG_SQL_BATCH = 1000;
export type DiscoveryMarketHint = {
  tokenId: string;
  conditionIds?: readonly string[];
};

// Every branch starts with exact tokens/conditions and existing indexes. No
// history/catalog walk, upstream hydration, or arbitrary first-N market cutoff.
export const WALLET_INTEL_MARKET_SCOPE_SQL = `
 with wanted_tokens as materialized (select unnest($1::text[]) as token_id),
 page_bindings as materialized (
   select binding_row.* from polymarket_asset_bindings binding_row
   where binding_row.chain_id=137 and binding_row.asset_id=any($1::text[])
 ),
 wanted_hints as materialized (
   select * from unnest($2::text[],$3::text[]) as hint_row(token_id,condition_id)
 ), matches as materialized (
   select wanted_row.token_id as requested_token_id, token_row.market_id
   from wanted_tokens wanted_row join unified_tokens token_row
     on token_row.token_id=wanted_row.token_id and token_row.venue='polymarket'
   union
   select wanted_row.token_id,token_row.market_id
   from wanted_tokens wanted_row join unified_market_tokens token_row
     on token_row.token_id=wanted_row.token_id and token_row.venue='polymarket'
   union
   select binding_row.asset_id,binding_row.market_id from page_bindings binding_row
   union
   select hint_row.token_id,market_row.id
   from wanted_hints hint_row join unified_markets market_row
     on market_row.condition_id=hint_row.condition_id and market_row.venue='polymarket'
 )
 select matched_row.requested_token_id,market_row.id,
        market_row.xmin::text || ':' || market_row.ctid::text as market_revision,
        null as chain_id,null as position_contract,null as asset_id,null as market_id,
        null as protocol_version,null as asset_kind,null as condition_id,null as outcome_index,
        null as neg_risk,null as exchange_address,null as order_domain_version,null as conditional_asset_type
 from matches matched_row join unified_markets market_row
 on market_row.id=matched_row.market_id and market_row.venue='polymarket'
 union all
 select binding_row.asset_id,null::text,null::text,
        binding_row.chain_id,binding_row.position_contract,binding_row.asset_id,binding_row.market_id,
        binding_row.protocol_version,binding_row.asset_kind,binding_row.condition_id,binding_row.outcome_index,
        binding_row.neg_risk,binding_row.exchange_address,binding_row.order_domain_version,binding_row.conditional_asset_type
 from page_bindings binding_row`;

// Avoid repeatedly detoasting the same market JSON for related assets. The
// tuple version is an invalidation hint, never a row address for a later read.
// PostgreSQL 16 fetches TOAST once per -> expression on a stored jsonb.
// Concatenating an empty object detoasts it once; OFFSET 0 keeps that projection
// below the five key lookups without materializing a batch of large documents.
// Non-object metadata still has none of the requested object keys.
export const WALLET_INTEL_SCOPE_DETAILS_SQL = `
 select market_row.id,market_row.venue,market_row.condition_id,market_row.clob_token_ids,market_row.market_type,
   market_row.outcomes,market_row.market_revision,
   jsonb_strip_nulls(jsonb_build_object('polymarketProtocol',market_row.metadata->'polymarketProtocol',
     'version',market_row.metadata->'version','positionIds',market_row.metadata->'positionIds',
     'polymarketProtocolIncomplete',market_row.metadata->'polymarketProtocolIncomplete',
     'negRisk',market_row.metadata->'negRisk','outcomes',market_row.metadata->'outcomes')) as metadata
 from (
   select market_row.id,market_row.venue,market_row.condition_id,market_row.clob_token_ids,market_row.market_type,
     market_row.outcomes,market_row.xmin::text || ':' || market_row.ctid::text as market_revision,
     market_row.metadata || '{}'::jsonb as metadata
   from unnest($1::text[]) as wanted_row(market_id)
   join unified_markets market_row on market_row.id=wanted_row.market_id and market_row.venue='polymarket'
   offset 0
 ) market_row`;

// Retain unlisted bindings for the ledger read (including old generations),
// but do not use them to claim local market coverage.
export const WALLET_INTEL_SCOPE_BINDINGS_SQL = `
 select binding_row.*,market_row.id is not null as listed from polymarket_asset_bindings binding_row
 left join unified_markets market_row on market_row.id=binding_row.market_id and market_row.venue='polymarket'
 where binding_row.chain_id=137 and binding_row.asset_id=any($1::text[])`;

export const WALLET_INTEL_SCOPE_REPAIR_SQL = `
 insert into polymarket_asset_bindings(chain_id,position_contract,asset_id,market_id,
   protocol_version,asset_kind,condition_id,outcome_index,neg_risk,exchange_address,
   order_domain_version,conditional_asset_type)
 select candidate_row.* from jsonb_to_recordset($1::jsonb) as candidate_row(
   chain_id integer,position_contract text,asset_id text,market_id text,
   protocol_version text,asset_kind text,condition_id text,outcome_index smallint,
   neg_risk boolean,exchange_address text,order_domain_version text,conditional_asset_type text
 ) join unified_markets market_row on market_row.id=candidate_row.market_id
   and market_row.venue='polymarket' and market_row.condition_id=candidate_row.condition_id
 order by candidate_row.position_contract,candidate_row.asset_id
 on conflict do nothing returning asset_id`;

function bindingKey(binding: PolymarketAssetBinding): string {
  return `${binding.position_contract}:${binding.asset_id}`;
}
function bindingIdentity(binding: PolymarketAssetBinding): string {
  return JSON.stringify([
    binding.market_id,
    binding.condition_id,
    binding.outcome_index,
    binding.protocol_version,
    binding.position_contract,
    binding.asset_kind,
    binding.exchange_address,
    binding.order_domain_version,
    binding.conditional_asset_type,
    binding.neg_risk,
  ]);
}

export type CatalogProgress = {
  checked: (digests: string[]) => Promise<boolean[]>;
  remember: (digests: string[]) => Promise<void>;
};
// Rotating sets bound storage even when the hourly job keeps running. Read
// the previous bucket too, so crossing a boundary never discards a recent page.
export function redisCatalogProgress(
  redis: RedisClientType,
  now: number,
): CatalogProgress {
  // A six-hour auto-tracked wallet must still find its previous receipt
  // after schedule jitter. No balances, marks or permission to write here.
  const seconds = 8 * 60 * 60;
  const bucket = Math.floor(now / (seconds * 1000));
  const key = (n: number) => "wallet-intel:catalog:v1:" + n;
  return {
    async checked(digests) {
      const [current, previous] = await Promise.all(
        [bucket, bucket - 1].map((n) => redis.smIsMember(key(n), digests)),
      );
      return digests.map((_, i) => Boolean(current?.[i] || previous?.[i]));
    },
    async remember(digests) {
      await redis
        .multi()
        .sAdd(key(bucket), digests)
        .expire(key(bucket), 2 * seconds)
        .exec();
    },
  };
}
type ListedBinding = PolymarketAssetBinding & { listed: boolean };
type MarketMatch = {
  requested_token_id: string;
  id: string;
  market_revision: string;
};
type CatalogEvidenceRow =
  | (MarketMatch & { asset_id: null })
  | (PolymarketAssetBinding & {
      id: null;
      market_revision: null;
      requested_token_id: string;
    });
type ScopedToken = {
  kind: "verified" | "pending" | "outside" | "unsupported";
  bindings: PolymarketAssetBinding[];
};
export type CatalogPass = {
  // Local to this collection. Share in-flight pages, not failures, between wallets.
  tokens: Map<string, Promise<ScopedToken>>;
  progress?: CatalogProgress;
  scheduler?: ScheduledIntelPages;
};
export function createCatalogPass(
  progress?: CatalogProgress,
  scheduler?: ScheduledIntelPages,
): CatalogPass {
  return { tokens: new Map(), progress, scheduler };
}
function groupRows<T>(rows: T[], key: (item: T) => string) {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const group = map.get(k) ?? [];
    group.push(row);
    map.set(k, group);
  }
  return map;
}

/** Complete means coverage of existing Hunch markets, not every external
 * market. Only a valid API condition hint plus zero local matches proves that
 * an unknown token is outside scope. Missing/conflicting local provenance must
 * remain pending, never become a zero or a fabricated full-wallet success.
 */
export async function scopeWalletIntelPolymarketTokens(
  db: Db,
  discovered: readonly DiscoveryMarketHint[],
  previousTokenIds: readonly string[],
  pass: CatalogPass = createCatalogPass(),
): Promise<{
  tokenIds: string[];
  complete: boolean;
  verifiedBindings?: PolymarketAssetBinding[];
  summary: {
    scope: "hunch_catalog";
    discoveredTokens: number;
    inScopeTokens: number;
    skippedOutsideCatalog: number;
    skippedUnsupported?: number;
    pendingTokens: number;
    repairedBindings: number;
  };
}> {
  const ids = [
    ...new Set([...discovered.map((row) => row.tokenId), ...previousTokenIds]),
  ];
  if (ids.some((id) => normalizePolymarketAssetId(id) !== id))
    throw new Error("Invalid wallet Intel token identity.");
  const hints = discovered.flatMap((row) =>
    [...new Set(row.conditionIds ?? [])].map((conditionId) => ({
      tokenId: row.tokenId,
      conditionId,
    })),
  );
  if (hints.some((row) => !/^0x[a-fA-F0-9]{64}$/.test(row.conditionId)))
    throw new Error("Invalid wallet Intel condition hint.");
  for (const hint of hints) hint.conditionId = hint.conditionId.toLowerCase();
  if (!ids.length)
    return {
      tokenIds: [],
      complete: true,
      summary: {
        scope: "hunch_catalog" as const,
        discoveredTokens: 0,
        inScopeTokens: 0,
        skippedOutsideCatalog: 0,
        pendingTokens: 0,
        repairedBindings: 0,
      },
    };
  const startedAt = Date.now();
  const hintsByToken = new Map<string, typeof hints>();
  for (const hint of hints) {
    const entries = hintsByToken.get(hint.tokenId) ?? [];
    entries.push(hint);
    hintsByToken.set(hint.tokenId, entries);
  }
  const previous = new Set(previousTokenIds);
  const tokenIds: string[] = [],
    verifiedBindings: PolymarketAssetBinding[] = [];
  let skippedOutsideCatalog = 0,
    skippedUnsupported = 0,
    pendingTokens = 0,
    repairedBindings = 0,
    reused = 0,
    restored = 0;
  const pages = await boundedPages(
    Math.ceil(ids.length / WALLET_INTEL_CATALOG_SQL_BATCH),
    pass.scheduler?.width ?? 1,
    async (index) => {
      const start = index * WALLET_INTEL_CATALOG_SQL_BATCH;
      const chunk = ids.slice(start, start + WALLET_INTEL_CATALOG_SQL_BATCH);
      const targets = chunk.map((id) => ({
        id,
        key: JSON.stringify([
          id,
          previous.has(id),
          (hintsByToken.get(id) ?? []).map((h) => h.conditionId).sort(),
        ]),
      }));
      const missing = targets.filter((t) => !pass.tokens.has(t.key));
      reused += chunk.length - missing.length;
      if (missing.length) {
        const fresh = missing.map((t) => t.id);
        const read = (reader: Db) =>
          scopePage(
            reader,
            fresh,
            fresh.flatMap((id) => hintsByToken.get(id) ?? []),
            previous,
            pass.progress,
          );
        const page = pass.scheduler ? pass.scheduler.run(read) : read(db);
        for (const { id, key } of missing) {
          const result = page.then((p) => {
            const token = p.resolved.get(id);
            if (!token) throw Error("missing scope result");
            return token;
          });
          // Another wallet may be awaiting a different slice of this page.
          void result.catch(() => pass.tokens.delete(key));
          pass.tokens.set(key, result);
        }
        const result = await page;
        if (result.save.length && pass.progress)
          await pass.progress.remember(result.save).catch(() => undefined);
        repairedBindings += result.repairedBindings;
        restored += result.restored;
      }
      return Promise.all(
        targets.map(async ({ id, key }) => {
          const token = await pass.tokens.get(key);
          if (!token) throw Error("incomplete scope page");
          return { id, token };
        }),
      );
    },
  );
  for (const page of pages) {
    for (const { id, token } of page) {
      if (token.kind === "outside") {
        skippedOutsideCatalog++;
        continue;
      }
      if (token.kind === "unsupported") {
        skippedUnsupported++;
        continue;
      }
      tokenIds.push(id);
      if (token.kind === "pending") pendingTokens++;
      else verifiedBindings.push(...token.bindings);
    }
  }
  if (reused || restored || ids.length > WALLET_INTEL_CATALOG_SQL_BATCH)
    console.log("[wallets:intel:refresh] catalog reuse", {
      requested: ids.length,
      durationMs: Date.now() - startedAt,
      reused,
      restored,
    });
  return {
    tokenIds,
    complete: pendingTokens === 0,
    verifiedBindings,
    summary: {
      scope: "hunch_catalog",
      discoveredTokens: discovered.length,
      inScopeTokens: tokenIds.length,
      skippedOutsideCatalog,
      ...(skippedUnsupported ? { skippedUnsupported } : {}),
      pendingTokens,
      repairedBindings,
    },
  };
}

type MarketDetails = PolymarketBindingMarketSource & {
  market_revision: string;
  market_type: string | null;
};

// Exclude only an untracked asset that the indexer explicitly quarantined.
// A malformed supported module, missing hint, or legacy holding stays pending.
function unsupportedModule(
  id: string,
  conditions: string[],
  detail: MarketDetails,
) {
  const condition = detail.condition_id?.toLowerCase();
  if (
    !condition ||
    conditions.length !== 1 ||
    conditions[0] !== condition ||
    !/^0x[0-9a-f]{62}00$/.test(condition) ||
    detail.market_type !== "unsupported" ||
    detail.clob_token_ids !== "[]"
  )
    return false;
  const meta = detail.metadata as Record<string, unknown> | null;
  if (
    meta?.version !== "v2" ||
    meta.polymarketProtocolIncomplete !== true ||
    meta.polymarketProtocol != null
  )
    return false;
  const ids = meta.positionIds;
  const moduleId = Number(BigInt(condition) >> 248n);
  return (
    moduleId > 2 &&
    Array.isArray(ids) &&
    ids.length === 2 &&
    ids[0] === BigInt(condition).toString() &&
    ids[1] === (BigInt(condition) + 1n).toString() &&
    ids.includes(id)
  );
}

async function scopePage(
  db: Db,
  ids: string[],
  hints: { tokenId: string; conditionId: string }[],
  previous: Set<string>,
  progress?: CatalogProgress,
) {
  const { rows } = await db.query<CatalogEvidenceRow>(
    WALLET_INTEL_MARKET_SCOPE_SQL,
    [ids, hints.map((h) => h.tokenId), hints.map((h) => h.conditionId)],
  );
  // Both projections are from the same statement snapshot. Every durable
  // binding contributes its market ID to matches, including unlisted IDs;
  // only the venue-qualified market join can prove that ID is listed.
  const matches: MarketMatch[] = [];
  const rawBindings: PolymarketAssetBinding[] = [];
  for (const row of rows) {
    if (row.id !== null)
      matches.push({
        requested_token_id: row.requested_token_id,
        id: row.id,
        market_revision: row.market_revision,
      });
    else {
      const {
        id: _id,
        requested_token_id: _requested,
        market_revision: _revision,
        ...binding
      } = row;
      rawBindings.push(binding);
    }
  }
  const listedMarkets = new Set(matches.map((m) => m.id));
  const initial = rawBindings.map((b) => ({
    ...b,
    listed: listedMarkets.has(b.market_id),
  }));
  const frozen = initial.filter((b) => b.listed);
  const byToken = groupRows(initial, (b) => b.asset_id);
  const mapped = groupRows(matches, (m) => m.requested_token_id);
  const knownMarketTokens = new Set(mapped.keys());
  // A receipt contains no holdings, addresses or prices. Reconstruct the
  // ledger from live bindings; any new match, rewrite or condition change
  // forces the exact same validation as a cold read.
  const proofs = new Map<string, string>();
  if (progress)
    for (const [id, rows] of mapped) {
      const bindings = byToken.get(id) ?? [];
      if (!bindings.some((b) => b.listed)) continue;
      proofs.set(
        id,
        createHash("sha256")
          .update(
            JSON.stringify([
              id,
              rows.map((m) => [m.id, m.market_revision]).sort(),
              bindings
                .map((b) => JSON.stringify([b.listed, bindingIdentity(b)]))
                .sort(),
            ]),
          )
          .digest("base64url"),
      );
    }
  const hits =
    progress && proofs.size
      ? await progress.checked([...proofs.values()]).catch(() => [])
      : [];
  const trusted = new Set(
    [...proofs.keys()].filter((_, i) => hits[i] === true),
  );
  const unknown = matches.filter((m) => !trusted.has(m.requested_token_id));
  const marketIds = [...new Set(unknown.map((m) => m.id))];
  const details = new Map<string, MarketDetails>();
  for (let i = 0; i < marketIds.length; i += WALLET_INTEL_CATALOG_SQL_BATCH) {
    const result = await db.query<MarketDetails>(
      WALLET_INTEL_SCOPE_DETAILS_SQL,
      [marketIds.slice(i, i + WALLET_INTEL_CATALOG_SQL_BATCH)],
    );
    for (const row of result.rows) details.set(row.id, row);
  }
  const byKey = new Map<string, PolymarketAssetBinding>();
  const ambiguous = new Set<string>();
  const unresolvedSourceTokens = new Set<string>();
  const unsupported = new Set<string>();
  const conditions = groupRows(hints, (h) => h.tokenId);
  const frozenByKey = new Map(frozen.map((row) => [bindingKey(row), row]));
  const frozenMarketCoverage = new Set(
    frozen.map((row) =>
      JSON.stringify([row.market_id, row.asset_id, row.condition_id]),
    ),
  );
  for (const match of unknown) {
    const detail = details.get(match.id);
    if (!detail) {
      unresolvedSourceTokens.add(match.requested_token_id);
      continue;
    }
    // A concurrent price/volume update also changes xmin/ctid. Validate the
    // latest full projection below, but never attest the earlier revision.
    if (detail.market_revision !== match.market_revision)
      proofs.delete(match.requested_token_id);
    const source = { ...detail, requested_token_id: match.requested_token_id };
    const bindings = buildPolymarketAssetBindings(source);
    if (
      !bindings.length &&
      !previous.has(match.requested_token_id) &&
      !byToken.has(match.requested_token_id) &&
      mapped.get(match.requested_token_id)?.length === 1 &&
      unsupportedModule(
        match.requested_token_id,
        (conditions.get(match.requested_token_id) ?? []).map(
          (h) => h.conditionId,
        ),
        detail,
      )
    ) {
      unsupported.add(match.requested_token_id);
      continue;
    }
    if (
      !bindings.length ||
      (source.condition_id != null &&
        bindings.some(
          (row) => row.condition_id !== source.condition_id?.toLowerCase(),
        )) ||
      (!bindings.some((row) => row.asset_id === source.requested_token_id) &&
        !frozenMarketCoverage.has(
          JSON.stringify([
            source.id,
            source.requested_token_id,
            bindings[0]?.condition_id,
          ]),
        ))
    )
      unresolvedSourceTokens.add(source.requested_token_id);
    for (const binding of bindings) {
      if (binding.asset_id !== source.requested_token_id) continue;
      const key = bindingKey(binding),
        existing = byKey.get(key);
      if (existing && bindingIdentity(existing) !== bindingIdentity(binding))
        ambiguous.add(key);
      else byKey.set(key, binding);
    }
  }
  const candidates = [...byKey]
    .filter(([key]) => !ambiguous.has(key) && !frozenByKey.has(key))
    .map(([, row]) => row);
  let repairedBindings = 0;
  for (
    let start = 0;
    start < candidates.length;
    start += WALLET_INTEL_CATALOG_SQL_BATCH
  )
    repairedBindings += (
      await db.query<{ asset_id: string }>(WALLET_INTEL_SCOPE_REPAIR_SQL, [
        JSON.stringify(
          candidates.slice(start, start + WALLET_INTEL_CATALOG_SQL_BATCH),
        ),
      ])
    ).rows.length;
  const repairing = new Set(candidates.map((b) => b.asset_id));
  const finalBindings = candidates.length
    ? [
        ...initial.filter((b) => !repairing.has(b.asset_id)),
        ...(
          await db.query<ListedBinding>(WALLET_INTEL_SCOPE_BINDINGS_SQL, [
            [...repairing],
          ])
        ).rows,
      ]
    : initial;
  const after = finalBindings.filter((b) => b.listed);
  const afterByKey = new Map(after.map((row) => [bindingKey(row), row]));
  const available = new Set(after.map((row) => row.asset_id));
  const conflictingTokens = new Set(
    [...byKey]
      .filter(([key, row]) => {
        const existing = afterByKey.get(key);
        return (
          ambiguous.has(key) ||
          !existing ||
          bindingIdentity(existing) !== bindingIdentity(row)
        );
      })
      .map(([, row]) => row.asset_id),
  );
  const finalByToken = groupRows(finalBindings, (b) => b.asset_id);
  const hinted = new Set(hints.map((h) => h.tokenId));
  const resolved = new Map<string, ScopedToken>();
  const save: string[] = [];
  for (const id of ids) {
    const bindings = finalByToken.get(id) ?? [];
    const covered = bindings.every(
      (b) => !b.listed || mapped.get(id)?.some((m) => m.id === b.market_id),
    );
    if (
      covered &&
      available.has(id) &&
      !conflictingTokens.has(id) &&
      !unresolvedSourceTokens.has(id)
    ) {
      resolved.set(id, { kind: "verified", bindings });
      const proof = proofs.get(id);
      // Repairs may have raced an append. Only remember the exact state read.
      if (proof && !trusted.has(id) && !repairing.has(id)) save.push(proof);
    } else if (
      !knownMarketTokens.has(id) &&
      !previous.has(id) &&
      hinted.has(id) &&
      !bindings.length
    ) {
      resolved.set(id, { kind: "outside", bindings: [] });
    } else if (unsupported.has(id) && !bindings.length) {
      resolved.set(id, { kind: "unsupported", bindings: [] });
    } else resolved.set(id, { kind: "pending", bindings: [] });
  }
  return { resolved, repairedBindings, restored: trusted.size, save };
}
