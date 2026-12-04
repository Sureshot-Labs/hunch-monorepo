import { createHash } from "node:crypto";

export function normalizeMapEvidenceUrl(sourceUrl: string) {
  try {
    const url = new URL(sourceUrl.trim());
    const params = new URLSearchParams(url.search);
    for (const key of Array.from(params.keys())) {
      const lower = key.toLowerCase();
      if (
        lower.startsWith("utm_") ||
        lower === "fbclid" ||
        lower === "gclid" ||
        lower === "mc_cid" ||
        lower === "mc_eid"
      )
        params.delete(key);
    }
    const query = params.toString();
    const path = url.pathname.replace(/\/+$/g, "") || "/";
    return `${url.protocol}//${url.hostname.toLowerCase()}${path}${query ? `?${query}` : ""}`;
  } catch {
    return sourceUrl.trim().toLowerCase();
  }
}

export function mapEvidenceUrlKey(url: string) {
  return (
    "ai:map_search:v1:evidence-url:" +
    createHash("sha256").update(normalizeMapEvidenceUrl(url)).digest("hex")
  );
}

// Store the evidence and its URL's newest revision atomically. A slower or
// resumed writer cannot point the URL back to an older run.
export const MAP_EVIDENCE_REVISION_PUT = `
local raw = redis.call('GET', KEYS[2]);
local previous = nil;
if raw then
  local ok, value = pcall(cjson.decode, raw);
  if ok and type(value) == 'table' and type(value.run) == 'number' and type(value.rank) == 'number' and type(value.id) == 'string' then previous = value end;
end;
local revision = cjson.decode(ARGV[3]);
if previous and (previous.run > revision.run or (previous.run == revision.run and (previous.rank > revision.rank or (previous.rank == revision.rank and previous.id > revision.id)))) then
  local remaining_ms = redis.call('PTTL', KEYS[2]);
  if previous.id ~= revision.id and remaining_ms > 0 then redis.call('SET', KEYS[1], ARGV[1], 'PX', math.min(1000 * tonumber(ARGV[2]), remaining_ms)) end;
  return 0;
end;
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]);
redis.call('SET', KEYS[2], ARGV[3], 'EX', math.max(tonumber(ARGV[2]), tonumber(ARGV[4])));
return 1;
`;
// Match the longest article age allowed by the Moonshots reader. Only the
// compact revision pointer needs this TTL; article storage is unchanged.
export const MAP_EVIDENCE_REVISION_TTL_SEC = 14 * 24 * 60 * 60;
