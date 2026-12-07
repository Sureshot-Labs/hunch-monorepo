import { mapEvidenceUrlKey } from "./map-search-evidence-url.js";

const FOCUS = "discovery:moonshots:v1:focus-news:";
const ID = "moon-focus:";
export const MOON_FOCUS_NEWS_INDEX = FOCUS + "recent";
export const moonFocusedEvidenceId = (id: string) => ID + id;
export const isMoonFocusedEvidence = (id: string) => id.startsWith(ID);
export const moonEvidenceDocKey = (id: string) =>
  (isMoonFocusedEvidence(id) ? FOCUS + "doc:" : "ai:map_search:v1:evidence:") +
  id;
export const moonEvidenceEmbeddingKey = (
  generationPrefix: string,
  id: string,
) =>
  generationPrefix +
  (isMoonFocusedEvidence(id) ? ":moon-news:" : ":news:") +
  id;
export const moonEvidenceUrlKey = (id: string, url: string) =>
  (isMoonFocusedEvidence(id) ? FOCUS + "url:" : "") + mapEvidenceUrlKey(url);

// Only Moonshots may read both lanes. A later canonical ordinary correction
// or retraction can supersede a focused fact, never the other way around.
export function moonEvidenceRevisionKeys(id: string, url: string) {
  const own = moonEvidenceUrlKey(id, url);
  return isMoonFocusedEvidence(id) ? [own, mapEvidenceUrlKey(url)] : [own];
}
export function selectMoonEvidenceRevision(
  rows: (string | null | undefined)[],
) {
  const [own, ordinary] = rows;
  if (!own || !ordinary) return ordinary ?? own;
  const run = (raw: string) => {
    try {
      const value = JSON.parse(raw)?.run;
      return typeof value === "number" ? value : -1;
    } catch {
      return -1;
    }
  };
  return run(ordinary) >= run(own) ? ordinary : own;
}
