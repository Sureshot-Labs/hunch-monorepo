# World catalog: local implementation and verification

## Scope and rollout boundary

This slice ingests metadata and top-of-book prices, provides read-only Discovery
and charts. It does **not** supply executable liquidity, place orders, index wallets,
or implement funding, Copy, settlement transfers or redemption. No production
automation, infrastructure or credentials are provisioned by this change.

- `world:<ticker>` is the canonical event / market ID in its own table.
  The original ticker stays in the venue-local column. Never resolve a raw
  ticker to World: Kalshi and World can use the same ticker.
- `world:<base58-mint>` is a case-sensitive catalog token. Bare mints are
  retained in metadata for provider reads. Neither a Solana chain name nor
  an identical `sol:<mint>` makes a World outcome a DFlow instrument.
- Both token projections use the existing locked write and stale-projection
  repair. World uses the shared hot-token sets rather than the DFlow queue.
  History may be absent. Display prices are not executable quotes.
- Events, markets and by-token lookups retain their existing response formats.
  Exact, fully qualified identifiers are readable once indexed. This is not
  a private data store. Unreleased disables listing and exposure, not raw
  public metadata reads. The dedicated World catalog is paginated. An explicit
  mixed scope including World can also surface up to ten read-only highlights
  in Trending (third place, then every fifth row), including category/search.
  An omitted venue, trading-only scope, other rankings, and personalized feeds
  do not opt in. Web and iOS request mixed highlights on the first page only.
  Continue with the regular venues at the number of regular rows already seen
  (40 for a page of 50 containing 10 World rows). This also works when World
  times out or is turned off mid-scroll. Reset on catalog visibility changes.
  The dedicated catalog keeps its own offsets. No new endpoint.
- World lifecycle is restricted to unreleased or read-only. Version
  1 policies missing World keep their old entries; World defaults to unreleased
  and off. Publish policies containing World only after **all** readers have
  been upgraded. Before rolling back to older strict readers, publish World
  as unreleased/off. The API omits this default from the stored V1 snapshot
  (including edits made by legacy clients). The existing admin system-indexers response optionally exposes
  `worldCatalog`: last successful cycle, mode at that time, watermark lag, and
  last-cycle counters (not the total inventory). A missing or stale success
  is not proof of health. The web client does not offer a World trade; existing
  native exposure checks already restrict admission to Polymarket/Limitless.

## Operating the worker

The standalone entrypoint lives beside other API-package jobs so it uses
existing dependencies and DB helpers without loading HTTP server configuration.
Build the workspace, migrate the intended database with its explicit name
guard, and use the standard secret bootstrap for the worker process. Set
`DATABASE_URL` and supply `WORLD_API_KEY` only to the backend jobs that need it
(catalog worker + API chart reader). The continuous price worker uses `REDIS_URL`.
Never pass credentials in CLI arguments. Run a single cycle using
`pnpm -F api run indexer:world --once`, or omit `--once` for the worker loop.
Use an isolated database for development.

### Production (disabled by default)

- Normal and prebuilt Compose, restart and recreate include `indexer-world`
  (Node, same backend image, standard secret bootstrap). No cron job. The
  idle service polls the lifecycle policy with shared DB configuration;
  `unreleased / off` requires no World secret and makes no World requests.
- Before enabling, provision the **separate** AWS Secrets Manager JSON
  bundle `/hunch/prod/indexer-world` containing only `WORLD_API_KEY`.
  Verify the workload role can read it before configuring the reference.
  Do not set a global required key or put it in shared, client or build env.
  Do not use DFlow credentials. Configure the non-secret Compose setting
  `HUNCH_SECRET_BUNDLES_WORLD_SUFFIX=,aws-sm:/hunch/prod/indexer-world`
  (leading comma required), then recreate **api** (charts) and **indexer-world**
  (catalog and socket). A configured but inaccessible bundle can break
  startup; to recover remove the suffix and recreate both. A secret rotation
  also needs both processes restarted.
- Keep World hidden, select `unreleased / full`, check last successful
  cycle, market rows and fresh two-sided or one-sided data as available.
  A `world_key_missing` error means the key was not loaded. Check the web
  build allows `world` if NEXT_PUBLIC_HUNCH_PRODUCTION_VENUES is explicitly
  set, and that NEXT_PUBLIC_HUNCH_DISABLED_VENUES does not exclude it.
  Then select `read-only / full`; verify the feed, Discovery, a market link,
  chart, and absence of trade actions. To hide while ingesting, use
  `unreleased / full`; return to `unreleased / off` before rolling back
  code. Neither setting deletes existing data.

- **off:** no provider traffic. Missing/invalid policy does not enable World.
- **full:** on first run and roughly hourly, walk active (including inactive),
  determined, and initialized catalogs, retaining initialized markets opening
  within 24 hours. Fetch events with kind=all and markets independently; no
  historic archive import. Incremental requests use ascending updatedAt and
  an inclusive 60-second overlap. A pass has at most 64 pages per list/filter,
  200 objects per page. Long walks persist each list's next cursor and keep
  received parent records until children arrive. Requests use a 12s timeout
  and polling sleeps 30s after success, backing off to 5 minutes on failure.
  During a long walk mode is checked before additional HTTP requests every
  five seconds and before batch writes. Already admitted writes can finish.
- **maintenance:** no discovery. Resolve a page of at most 200 existing
  markets using the read-only filter_outcome_mints POST and confirm both mint
  bindings and ticker. A missed repair lookup never proves settlement. The
  same sweep runs in full mode; an unavailable repair service leaves the
  repair boundary unchanged without dropping a healthy delta. A whole sweep
  takes about ceil(N / 200) cycles plus upstream time, not one tick.
- A session advisory lock serializes workers. Preserve the very first scan
  boundary before network I/O. Only checkpoint a chunk after all writes,
  and advance the common timestamp only after both streams complete. Unfinished
  writes replay through the same upserts. Never derive finality from a clock,
  missing page or empty book. Finalized explicit binary or scalar results
  are stored separately from actual payout. Scalar units are basis points.
- Reject invalid metadata or changed identities, inspect upstream if progress
  stops, and resume the same checkpoint after fixing the input. Offset pages
  are not a transactional snapshot. Corrections can arrive via either the
  delta or repair. A missing parent gets a marked placeholder; missing provider
  metadata cannot be guaranteed to self-repair for archived events.

## Prices, charts and Discovery

1. Warm metadata with indexer mode `full` and lifecycle `unreleased`. Only the
   continuous worker (not `--once`) opens the [prices socket](https://docs.world.xyz/api/websockets/prices.md).
   One PG lease per database. Rank explicit SSE demand first, then recent feed
   reads, then active contracts by volume. Reconcile subscription differences
   every 5 s; default 100 markets (`WORLD_HOT_LIMIT`, maximum 200), never all.
   One read-only mint snapshot per selection change or 30 s; one paired update
   per market per second at most. Existing Redis `top:` / `prices:` and
   `GET /prices/stream?token_id=world:...` carry the independent sides. No
   level sizes are synthesized. Empty sides stay null. Cached tops expire
   after 60 s; SQL reads use a 75 s window and filter inactive markets.
2. With `read-only` **and** `full`, `GET /meta/categories` advertises
   `catalogVenues: ["world"]`. Use `GET /feed?venue=world&min_total_volume=0`
   for event pages or add `view=markets` for market pages. Same limit, offset,
   q, category, probability and time filters; deterministic ID tie-breaker.
   World IDs are scoped, e.g. `world:<ticker>`. Open the matching market rather
   than assuming the first sibling. Filtering by positive liquidity requires
   a measured value. Sorting by USD liquidity or 24h change is not supported.
   The standard trading eligibility gate remains false. The map, Quick Wins,
   Smart Money, Moonshots and Copy do not imply any World trading coverage.
3. Use existing `/markets/:id/candlesticks` and `/events/:id/candlesticks`
   with `format=extended&sides=BOTH`. Unix seconds, probability OHLC, minute
   intervals 1/5/15/60/1440, one upstream call per event. On an explicit
   event-size rejection (>25 markets), only the ranked page (max 10) is
   read per market, coalescing requests with detail reads. NO history derived
   from YES is marked derived, unlike real independent live bids and asks.
   Failures use the shared Timescale fallback or an explicitly empty series.
   Missing key or disabled mode never falls through to another venue.
4. Local verification: run catalog PG tests on an empty migrated PG16, then
   `pnpm -F api run test:world:stream` with that disposable database and
   `WORLD_TEST_REDIS_URL` pointing to an empty, isolated loopback Redis.
   This changes synthetic fixtures and lifecycle in **that disposable DB**.
   A loopback WS sender and intercepted HTTP candles exercise real Redis,
   PG and Fastify without World credentials. An authenticated live canary
   is still required before externally enabling the feature.

On 132,322 local synthetic markets (32,319 World including 30,000 closed,
1,349 active books, 100,003 other markets) and 4,638 token tops, EXPLAIN
ANALYZE BUFFERS, 12 warm runs per forced plan. Times below are middle samples
in ms, not end-to-end network times. Extra rows rolled back after measurement.

| Selection                      | Generic | Custom |
| ------------------------------ | ------: | -----: |
| 100 WS markets, 200 hot tokens |    2.26 |   2.26 |
| 20 events, 59 contracts        |    7.85 |   7.41 |
| 20 markets, offset 1,000       |    8.35 |   8.36 |
| Two terms + category           |    9.70 |   9.18 |
| Probability and spread         |    9.99 |  10.09 |

100,000 synthetic uncompressed raw ticks took 28,188,672 bytes including
indexes on local TimescaleDB. At the default 100 markets, two changed tokens
per second per market continuously would be 17.28M raw rows (~4.54 GiB/day).
At 10% of that rate, ~0.45 GiB/day. Unchanged snapshots use latest-only
touches. These are capacity scenarios, not measured World traffic; exclude
WAL, compression, aggregates and retention. Measure live churn before raising
the subscription cap.

References: [metadata schema](https://docs.world.xyz/api/metadata-openapi.json),
[lifecycle](https://docs.world.xyz/concepts/market-lifecycle.md),
[resolution](https://docs.world.xyz/concepts/market-resolution.md).

## Local verification and capacity

All numbers below are local synthetic fixtures using the prior World count
sample, not production latencies or a fresh authenticated data fetch.
TimescaleDB 2.14.2 / PostgreSQL 16.2, complete migration chain. To reproduce
the baseline run `pnpm -F api run test:world` and `pnpm -F api run test:world:pg`.
The PG suite requires `WORLD_TEST_DATABASE_URL` pointing to an **empty,
disposable**, migrated loopback database named `world_unified_fixture` with
optional numeric suffix. It seeds synthetic rows, does not truncate existing
data, and deliberately refuses a populated market catalog. Use a fresh DB on
each run.

- 2,318 active-filter markets (968 inactive), 605 events and 4,636 distinct
  tokens in each projection. Increment in pg_total_relation_size, including
  indexes, across the four unified relations and checkpoint: 10.4–11.6 MiB
  across clean runs. Initial load 775–938 ms; identical snapshot replay
  168–365 ms, zero event/market rewrites. Excludes HTTP time.
- Simulated one day of 2,962 newly opened markets, one distinct event each,
  measured as finalized: +14.29 MiB including main indexes plus 1.45 MiB
  across the two change journals. At that rate, 30 days without pruning or
  journal compaction is about 472 MiB incremental. Allow **1 GiB** as an
  initial working budget for metadata/indexes and churn and measure again
  under actual updates. This is not a hard cap. Excludes WAL, replicas,
  snapshots, other derived jobs, vector embeddings and ticks. Journal growth
  depends on update rate, not just listings. Existing retention dry-run ran
  read-only with venue=world. No automatic deletion was enabled.
- Separate rolled-back scale probe: 105,283 markets (5,280 World, 100,003
  others), 100,000 of the other markets are synthetic interleaved ticker
  keys, not a production restore. EXPLAIN ANALYZE BUFFERS with forced generic
  and custom plans, one warm run, time in milliseconds. No real network calls.

| Query             | Generic / custom ms | Shared hits | Access                                                  |
| ----------------- | ------------------: | ----------: | ------------------------------------------------------- |
| First repair page |       0.083 / 0.070 |          59 | unique_venue_market, 200 rows                           |
| Resumed page      |       0.083 / 0.073 |          25 | same index, 200 rows                                    |
| Empty tail        |       0.014 / 0.014 |           3 | same index, 0 rows                                      |
| Parent status     |       0.118 / 0.044 |           9 | event_id index, 4 children, event PK                    |
| Market detail     |       0.486 / 0.325 |     27 / 26 | 1 exact market                                          |
| Event detail      |       0.384 / 0.322 |          52 | 4 markets                                               |
| By token, 200 IDs |      8.408 / 12.023 | 6010 / 4779 | generic indexed, custom scanned small token projections |
| Editorial search  |       4.056 / 3.416 |   816 / 814 | active FTS, 2,319 matching rows before exclusions       |

The token tables in this probe are only about 10.6k rows each. Recheck
large token batches, broad search, write amplification, quotas and lag on
a representative restore before enabling ingestion. No production performance
or release certification is implied.
