import assert from "node:assert/strict";
import test from "node:test";
import { citationDates, evidenceDateIssue } from "./lib/map-evidence-date.js";

const now = Date.parse("2026-12-10T12:30Z");
const before = now - 2 * 86400000;
const article = {
  sourceUrl:
    "https://en.akhbaralyawm.com/news/182887/Donald-Trump-Is-Time-Magazine%E2%80%99s-Person-of-the-Year",
  headline: "Donald Trump Is Time Magazine’s Person of the Year",
  summary:
    "TIME named President-elect Donald Trump its 2026 Person of the Year on Thursday Dec 10.",
  publishedAt: "2026-12-10T00:00:00.000Z",
};
test("an unsupported edition year on a recycled article is not confirmation", () => {
  assert.equal(evidenceDateIssue(article, now, before), "unverified_edition");
  assert.equal(evidenceDateIssue(article, now), "unverified_edition");
  for (const link of ["for", "in"]) {
    assert.equal(
      evidenceDateIssue(
        {
          ...article,
          summary:
            "TIME named Donald Trump Person of the Year " + link + " 2026.",
        },
        now,
      ),
      "unverified_edition",
    );
  }
  assert.equal(
    evidenceDateIssue(
      {
        ...article,
        headline: "Company issues press release",
        summary: "It plans to launch on December 11 2026.",
      },
      now,
      before,
    ),
    null,
  );
  assert.equal(
    evidenceDateIssue(
      { ...article, headline: "TIME 2026 Person of the Year" },
      now,
      before,
    ),
    null,
  );
  assert.equal(
    evidenceDateIssue(
      { ...article, sourceUrl: "https://example.org/2024/12/12/news" },
      now,
      before,
    ),
    "url_date_conflict",
  );
  assert.equal(
    evidenceDateIssue(
      { ...article, sourceUrl: "https://example.org/2026/12/09/news" },
      now,
      before,
    ),
    null,
  );
});
test("date provenance follows the original article and not model-generated text or update times", () => {
  const source = {
    url: article.sourceUrl + "#section",
    published_at: "2024-12-12",
  };
  const lookup = citationDates({
    output: [
      { action: { sources: [source] } },
      { content: [{ text: JSON.stringify(source) }] },
    ],
  });
  assert.equal(lookup(article.sourceUrl + "?other=1"), null);
  assert.equal(
    evidenceDateIssue(
      { ...article, providerPublishedAt: lookup(article.sourceUrl) },
      now,
      before,
    ),
    "provider_date_conflict",
  );
  assert.equal(
    citationDates({
      citations: [{ url: article.sourceUrl, updated_at: "2026-12-10" }],
    })(article.sourceUrl),
    null,
  );
  assert.equal(
    evidenceDateIssue(
      { ...article, providerPublishedAt: article.publishedAt },
      now,
      before,
    ),
    null,
  );
  assert.equal(
    evidenceDateIssue(
      { ...article, publishedAt: "2026-12-11T00:00Z" },
      now,
      before,
    ),
    "outside_window",
  );
  assert.equal(
    evidenceDateIssue({ ...article, publishedAt: null }, now, before),
    "missing_date",
  );
});
