import { resolveVerifiedExternalSourceUrl } from "../services/holder-research-source-url.js";

type Source = {
  sourceUrl: string;
  publishedAt: string | null;
  headline: string;
  summary: string;
  providerPublishedAt?: string | null;
};
type Data = Record<string, unknown>;
const obj = (x: unknown): Data =>
  x && typeof x === "object" ? (x as Data) : {};
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const DAY = 86400000;

// Only provider metadata, not model text, modified time, crawl time or the
// request clock. No HTTP requests to AI-supplied URLs.
export function citationDates(payload: unknown) {
  const sources = [...list(obj(payload).citations)];
  for (const item of list(obj(payload).output)) {
    sources.push(...list(obj(obj(item).action).sources));
    for (const block of list(obj(item).content))
      sources.push(...list(obj(block).annotations));
  }
  const dated: Array<[string, string]> = [];
  for (const source of sources) {
    const data = obj(source);
    if (typeof data.url !== "string") continue;
    const raw =
      data.published_at ??
      data.publishedAt ??
      data.published_date ??
      data.datePublished;
    if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(raw))
      continue;
    const at = Date.parse(raw);
    if (Number.isFinite(at)) dated.push([data.url, new Date(at).toISOString()]);
  }
  return (url: string) =>
    dated
      .filter(([key]) => resolveVerifiedExternalSourceUrl(url, [key]))
      .map(([, date]) => date)
      .sort()[0] ?? null;
}

export function pathDate(url: string) {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const part = path.match(/\/(20\d\d)[/-](\d\d)[/-](\d\d)(?:\/|$)/);
  if (!part) return null;
  const day = part.slice(1).join("-");
  const at = Date.parse(day);
  return Number.isFinite(at) && new Date(at).toISOString().startsWith(day)
    ? at
    : null;
}

export function evidenceDateIssue(
  source: Source,
  now: number,
  cutoff?: number,
) {
  const at = Date.parse(source.publishedAt ?? "");
  const metadata = Date.parse(source.providerPublishedAt ?? "");
  const path = pathDate(source.sourceUrl);
  if (!Number.isFinite(at)) return cutoff != null ? "missing_date" : null;
  if (at > now || (cutoff != null && at < cutoff)) return "outside_window";
  if (
    Number.isFinite(metadata) &&
    (metadata > now ||
      Math.abs(metadata - at) > DAY ||
      (cutoff != null && metadata < cutoff))
  )
    return "provider_date_conflict";
  // Allow different calendar days for timezone boundaries.
  if (
    path !== null &&
    Math.abs(Math.floor(at / DAY) - Math.floor(path / DAY)) > 1
  )
    return "url_date_conflict";
  // A model adding an edition to the same headline ("its 2026 Person of the
  // Year") is not corroboration. Do not penalize unrelated dates in context,
  // e.g. a future token launch mentioned in a company announcement.
  if (!Number.isFinite(metadata) && path === null) {
    const words = (text: string): string[] =>
      text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const title = words(source.headline);
    const summary = words(source.summary);
    const year = String(new Date(at).getUTCFullYear());
    if (!title.includes(year)) {
      const phrase = " " + title.join(" ") + " ";
      for (const [i, word] of summary.entries()) {
        if (word !== year) continue;
        const starts = [i - 3, i + 1];
        if (/^(for|in|of|edition)$/.test(summary[i - 1] ?? ""))
          starts.push(i - 4);
        if (/^(for|in|of|edition)$/.test(summary[i + 1] ?? ""))
          starts.push(i + 2);
        for (const start of starts) {
          if (
            start >= 0 &&
            start + 3 <= summary.length &&
            phrase.includes(
              " " + summary.slice(start, start + 3).join(" ") + " ",
            )
          )
            return "unverified_edition";
        }
      }
    }
  }
  return null;
}
