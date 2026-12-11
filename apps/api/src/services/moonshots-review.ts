import { createHash } from "node:crypto";
import type { MoonEvidence } from "@hunch/shared";
import type { Idea } from "./moonshots-domain.js";
import { editorialBook } from "./moonshots-screen.js";

// One compact checkpoint per successful ideas pass, never per price tick.
// No article content, addresses or account IDs in the trace. Diagnostics
// match a market + side + exact token; multiple articles can disagree.
export function reviewKey(market: string, side: string, token: string) {
  return createHash("sha256")
    .update(JSON.stringify([market, side, token]))
    .digest("hex")
    .slice(0, 24);
}
export function reviewSample(
  at: number,
  observations: [Idea, string][],
  books: Map<string, MoonEvidence>,
) {
  const stages: Record<string, string[]> = {};
  let omitted = false;
  let count = 0;
  for (const [idea, stage] of observations) {
    const { market, selection } = idea.card;
    const token = selection.instrument?.tokenId;
    if (!token) continue;
    const key = reviewKey(market.marketId, selection.side, token);
    if (!stages[key]) {
      if (count >= 96) {
        omitted = true;
        continue;
      }
      stages[key] = [];
      count++;
    }
    const add = (name: string) => {
      if (!stages[key].includes(name)) stages[key].push(name);
    };
    add(stage);
    if (stage === "linked" || stage === "editorial_pass") {
      const result = books.get(token)?.result;
      const state = editorialBook(idea, books, at);
      add(
        state === "rejected" && result && "rejected" in result
          ? "book_" + result.rejected
          : "book_" + state,
      );
    }
  }
  return { at, stages, omitted };
}
