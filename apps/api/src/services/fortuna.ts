import { parseRetryAfterMs } from "@hunch/shared";
import { z } from "zod";

const auth = z.object({ authenticated: z.boolean() });
const account = z.object({
  slug: z.string().min(1),
  x_handle: z.string().nullable(),
  display_name: z.string().nullable(),
  avatar_url: z.string().nullish(),
});
const search = z.object({
  results: z.object({ accounts: z.object({ data: z.array(account) }) }),
});

// Keep the author's post separate from Fortuna's inference. A match is
// neither a verified trade nor a Hunch market ID.
const attribution = z.object({
  prediction: z.string().nullish(),
  reasoning: z.string().nullish(),
  avatar_url: z.string().nullish(),
  repost: z.object({ kind: z.string() }).nullish(),
});
const posts = z.object({
  results: z.object({
    posts: z.object({
      data: z
        .array(
          z.object({
            post: z.object({
              platform: z.string(),
              external_id: z.string(),
              url: z.string().nullish(),
              content: z.string(),
              avatar_url: z.string().nullish(),
              account_slug: z.string(),
              handle: z.string(),
              posted_at: z.iso.datetime({ offset: true }),
              theses: z
                .array(
                  attribution.extend({
                    match: z
                      .object({
                        market: z.object({
                          venue: z.string(),
                          slug: z.string().nullable(),
                        }),
                      })
                      .nullish(),
                  }),
                )
                .nullish(),
            }),
          }),
        )
        .max(50),
      page: z.object({
        has_more: z.boolean(),
        next_cursor: z.string().nullable(),
      }),
    }),
  }),
});
const thesis = attribution.extend({
  id: z.int(),
  account_slug: z.string().min(1),
  handle: z.string(),
  posted_at: z.iso.datetime({ offset: true }),
  source_url: z.httpUrl().nullable().catch(null),
  source_content: z.string(),
  prediction: z.string(),
  reasoning: z.string().nullable(),
  match: z
    .object({
      link_id: z.int(),
      direction: z.string(),
      market: z.object({
        id: z.int(),
        venue: z.literal("polymarket"),
        slug: z.string().nullable(),
        title: z.string(),
        closed: z.boolean(),
      }),
    })
    .nullable(),
});
const feed = z.object({
  data: z.array(z.object({ thesis })).max(500),
  page: z.object({ has_more: z.boolean(), next_cursor: z.string().nullable() }),
});

export class FortunaError extends Error {
  constructor(
    readonly code:
      | "disabled"
      | "input"
      | "auth"
      | "rate_limit"
      | "http"
      | "timeout"
      | "network"
      | "response",
    readonly status?: number,
    readonly retryAfterMs?: number | null,
  ) {
    super("Fortuna: " + code);
  }
}

export function createFortunaClient(apiKey: string, request = fetch) {
  const key = apiKey.trim();
  async function get<T>(
    path: "me" | "search" | "feed",
    schema: z.ZodType<T>,
    params: Record<string, string> = {},
  ): Promise<T> {
    if (!key) throw new FortunaError("disabled");
    const url = new URL("https://social-api.fortuna.cc/v2/" + path);
    url.search = new URLSearchParams(params).toString();
    const signal = AbortSignal.timeout(10_000);
    try {
      const response = await request(url, {
        headers: { Authorization: "Bearer " + key },
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const status = response.status;
        throw new FortunaError(
          status === 401 || status === 403
            ? "auth"
            : status === 429
              ? "rate_limit"
              : "http",
          status,
          parseRetryAfterMs(response.headers.get("retry-after")),
        );
      }
      const parsed = schema.safeParse(await response.json());
      if (!parsed.success) throw new FortunaError("response");
      return parsed.data;
    } catch (error) {
      if (error instanceof FortunaError) throw error;
      // Never pass through provider bodies, request headers or fetch errors.
      if (
        signal.aborted ||
        (error instanceof Error && error.name === "TimeoutError")
      )
        throw new FortunaError("timeout");
      throw new FortunaError(
        error instanceof SyntaxError ? "response" : "network",
      );
    }
  }

  return {
    async checkAuth() {
      if (!(await get("me", auth)).authenticated)
        throw new FortunaError("auth");
      return true;
    },
    async findAccount(handle: string) {
      const name = handle.trim().replace(/^@/, "").toLowerCase();
      if (!/^[a-z0-9_]{1,15}$/.test(name)) throw new FortunaError("input");
      const { results } = await get("search", search, {
        q: "@" + name,
        types: "accounts",
        mode: "lexical",
      });
      // Even @handle returns fuzzy and display-name matches.
      return (
        results.accounts.data.find((a) => a.x_handle?.toLowerCase() === name) ??
        null
      );
    },
    async searchPosts(
      q: string,
      scope?: {
        accounts: readonly string[];
        since: number;
        until: number;
        cursor?: string;
      },
    ) {
      if (
        !q.trim() ||
        (scope &&
          (!scope.accounts.length ||
            scope.accounts.some((a) => !/^[a-z0-9_.-]+$/i.test(a)) ||
            scope.until <= scope.since))
      )
        throw new FortunaError("input");
      const {
        results: {
          posts: { data, page },
        },
      } = await get("search", posts, {
        q,
        types: "posts",
        mode: "lexical",
        limit: "50",
        ...(scope
          ? {
              accounts: scope.accounts.join(","),
              since: String(scope.since),
              until: String(scope.until),
              ...(scope.cursor ? { cursor: scope.cursor } : {}),
            }
          : {}),
      });
      if (
        (scope &&
          data.some(
            (r) => !scope.accounts.includes(r.post.account_slug.toLowerCase()),
          )) ||
        (page.has_more &&
          (!page.next_cursor?.trim() || page.next_cursor === scope?.cursor))
      )
        throw new FortunaError("response");
      return {
        items: data.map((r) => r.post),
        nextCursor: page.has_more ? page.next_cursor : null,
      };
    },
    // One bounded request per page. Reuse the same Unix-second window and
    // opaque cursor. No implicit retries against the monthly quota.
    async feedPage(input: {
      accounts: readonly string[];
      since: number;
      until: number;
      pageSize?: number;
      cursor?: string;
    }) {
      const slugs = new Set(input.accounts.map((s) => s.trim().toLowerCase()));
      const { since, until, pageSize = 50, cursor } = input;
      if (
        !slugs.size ||
        [...slugs].some((s) => !/^[a-z0-9_.-]+$/.test(s)) ||
        !Number.isSafeInteger(since) ||
        !Number.isSafeInteger(until) ||
        since < 0 ||
        until <= since ||
        !Number.isInteger(pageSize) ||
        pageSize < 1 ||
        pageSize > 500 ||
        (cursor !== undefined && !cursor.trim())
      )
        throw new FortunaError("input");
      const { data, page } = await get("feed", feed, {
        accounts: [...slugs].join(","),
        venues: "polymarket",
        since: String(since),
        until: String(until),
        page_size: String(pageSize),
        ...(cursor ? { cursor } : {}),
      });
      if (
        data.length > pageSize ||
        data.some((row) => !slugs.has(row.thesis.account_slug.toLowerCase())) ||
        (page.has_more &&
          (!page.next_cursor?.trim() || page.next_cursor === cursor))
      )
        throw new FortunaError("response");
      return {
        items: data.map((row) => row.thesis),
        nextCursor: page.has_more ? page.next_cursor : null,
      };
    },
  };
}
