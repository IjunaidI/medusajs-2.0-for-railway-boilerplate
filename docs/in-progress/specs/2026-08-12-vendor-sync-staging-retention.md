# WB-129 · Vendor-sync staging retention — design

> Durable fix for the production database growing ~1 GB/day. Investigated and root-caused
> 2026-08-12 against the live DB; the one-shot cleanup
> ([`vendor-sync-prune-staging.ts`](../../../backend/src/scripts/vendor-sync-prune-staging.ts))
> already shipped. This spec covers the retention hook that stops it coming back.

## Problem

`vendor_feed_staging` and `vendor_stock_staging` are append-only scratch space that nothing
ever deletes. Measured on prod 2026-08-12: **17.6 GB of an 18 GB database**, against a real
catalog of ~600 MB.

| table | size | rows |
|---|---|---|
| `vendor_feed_staging` | 13 GB | 5,346,954 |
| `vendor_stock_staging` | 4.6 GB | 13,951,835 |

Not a vacuum problem — no dead-tuple accumulation, no replication slots, WAL a healthy 272 MB.
These are live rows.

Every run writes a complete snapshot of the vendor feed. `vendor_feed_staging` carries **two**
json blobs per SKU (`row_json` + `normalized`, ~1.7 kB combined). The 3-hourly stock tick is
not stock-only in storage terms: `runStockOnly` calls the same full `stageFeed()`, because it
needs the staged `part_number` list. That is ~18–20 full snapshots/day across both vendors,
of which **only the newest per vendor is ever read**.

## Goal

Bound the two staging tables to a fixed number of snapshots per vendor, so their size stops
being a function of uptime.

**Explicit non-goal:** reclaiming the existing 17.6 GB. A `DELETE` never shrinks table files;
that is the one-shot cleanup script's job (`--vacuum-full`). This spec only stops the bleeding.

## Design

### Retention rule

Keep, per vendor:

- the newest `keepRuns` runs **that actually hold staging rows** (default 3), and
- every run in a blocking status (`fetching`/`staging`/`diffing`/`applying`/`awaiting_approval`)
  at any age — a parked run needs its staging rows to stay approvable, and an in-flight run's
  rows must never be touched.

`vendor_feed_run` is never pruned. It is the admin console's audit log and is ~1 MB.

**Ranking over runs that hold rows — not by recency — is load-bearing, not a nicety.** When the
feed is failing, the newest runs staged nothing: on 2026-08-11 both vendors failed with
`no feed file matched pattern: wheelInvPriceData\.csv$`. A plain "keep the newest 3" would
retain three empty runs and delete every row the pipeline can still replay from. This was
caught by running the rule against real production data, not by inspection.

### Components

**`pipeline/staging-retention.ts`** (new)

- `resolveRetention({ runs, keep, holdsRows, maxProbes })` → `{ keepIds, pruneIds, probes }`
  Decides *what* to keep. `holdsRows(runId) => Promise<boolean>` is **injected**, so the entire
  decision is unit-testable with a fake and no database — the same dependency-injection shape
  the module already uses for `imageCheck.checker` and `fetchImpl`.
  Probes newest-first and stops as soon as `keep` runs with rows are found, so cost is a
  handful of indexed lookups rather than one per historical run. `vendor_feed_run` grows
  forever, so probing every run would degrade without bound.
- `pruneStagedRuns({ knex, vendorCode, keep, logger })` → `{ feedRows, stockRows, runs }`
  Wiring: real indexed probe + chunked deletes.

**Call sites:** end of `executeRun` and `runStockOnly` in `service.ts`, positioned so they run
after the run reaches a terminal state **including failure**. Failed runs stage rows before
they fail (observed on prod: wheels runs in `failed` status holding rows), so pruning only on
success would let a bad-feed stretch grow unbounded again.

The prune never rethrows. A prune failure logs and the run's own outcome stands — retention is
housekeeping and must not turn a completed sync into a failed one.

### Two invariants any query here must hold

1. **Every index on these tables is PARTIAL** — `... WHERE (deleted_at IS NULL)`. Postgres will
   not use a partial index unless the predicate implies its `WHERE` clause, so `WHERE run_id = $1`
   alone plans as a **Seq Scan of 11 GB**. Every query must carry `AND deleted_at IS NULL`.
   Verified safe: the partial `deleted_at` index holds exactly as many entries as each table has
   rows (5,346,954 and 13,951,835), so nothing here is soft-deleted, and nothing in the module
   soft-deletes staging — `utils/truncate-state.ts` is the only bulk path and it TRUNCATEs.
2. **Delete by `run_id`, never by primary key.** A `WHERE id IN (...)` over millions of ids blows
   the stack; that is the bug `utils/truncate-state.ts` exists to escape.

### Configuration

`stagingRetention: { enabled, keepRuns }` in `medusa-config.js`, from
`VENDOR_SYNC_STAGING_PRUNE_ENABLED` / `VENDOR_SYNC_STAGING_KEEP_RUNS`, mirroring the existing
`imageCheck` block.

**Defaults to enabled with `keepRuns: 3` even when the options block is absent** — deliberately
the inverse of `imageCheck`. For the image gate, silently disabling is fail-safe; here the
silently-disabled state *is* the bug being fixed, and a stale `.medusa/server` serving a
pre-WB-129 config must not quietly reintroduce it. A malformed `keepRuns` falls back to the
default with a warning rather than resolving to `NaN` and pruning everything.

It logs one line each time it prunes. WB-115 left two states that disable image checking with
nothing in the logs; this must not repeat that.

## Rejected: slimming the stock path

Considered writing `{}` for `row_json`/`normalized` on stock-mode runs, since that path only
needs `part_number` + warehouse + qoh. Rejected as YAGNI: retention alone bounds steady state
to roughly 250 MB, so source-slimming buys no headroom while changing what is stored and
risking replay for stock-staged runs.

## Testing

`resolveRetention` is pure given its injected predicate, so all of this is DB-free:

- keeps the newest N runs that hold rows
- **skips newest runs that hold no rows** and walks down to ones that do (the failing-feed trap)
- keeps blocking-status runs at any age, including ones far outside the newest N
- never selects an in-flight run for pruning
- returns an empty prune list when there is nothing to prune
- stops after `maxProbes` and reports finding nothing rather than pruning everything
- prunes nothing when no retained run holds rows (refuse rather than empty the tables)

Integration-shaped checks stay at the wiring layer: the delete carries `deleted_at IS NULL`,
and chunks are keyed by `run_id`.

## Verification

- After a run, `vendor_feed_staging` holds at most `keepRuns` snapshots per vendor.
- A run that stages nothing does not evict the last good snapshot.
- Steady-state size stops tracking uptime.
- `pnpm test:sync` green.

## Refs

- Backlog: WB-129 in [BACKLOG.md](../../future/BACKLOG.md)
- One-shot cleanup: [`vendor-sync-prune-staging.ts`](../../../backend/src/scripts/vendor-sync-prune-staging.ts),
  [`vendor-sync-prune-staging.sql`](../../../backend/src/scripts/vendor-sync-prune-staging.sql)
