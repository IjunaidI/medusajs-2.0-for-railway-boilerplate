/**
 * WB-129: staging retention.
 *
 * `vendor_feed_staging` and `vendor_stock_staging` are append-only scratch space.
 * Every run writes a complete snapshot of the vendor feed — the feed table
 * carries TWO json blobs per SKU (`row_json` + `normalized`, ~1.7 kB combined) —
 * and the 3-hourly stock tick is not stock-only in storage terms, because
 * `runStockOnly` calls the same full `stageFeed()`. That is ~18-20 snapshots/day
 * across both vendors, of which only the newest per vendor is ever read. Left
 * unpruned this grew the production database ~1 GB/day (17.6 GB of an 18 GB DB).
 *
 * This module decides what to keep and deletes the rest.
 */
import { BLOCKING_STATUSES, IN_PROGRESS_STATUSES } from "./lifecycle-guards"

export const DEFAULT_KEEP_RUNS = 3

/**
 * Stop walking a vendor's history after this many probes. Only reached when a
 * vendor has no staged runs at all, which is the refuse case. `vendor_feed_run`
 * is never pruned, so probing every run would degrade without bound as the
 * audit log grows.
 */
export const DEFAULT_MAX_PROBES = 60

export type RetentionRun = { id: string; status: string }

export type RetentionPlan = {
  keepIds: Set<string>
  pruneIds: string[]
  probes: number
  retainedWithRows: string[]
}

/**
 * Decide which of ONE vendor's runs keep their staging rows.
 *
 * `runs` must be newest-first. `holdsRows` is injected so the whole decision is
 * testable without a database — the same shape the module already uses for
 * `imageCheck.checker` and `fetchImpl`.
 *
 * Ranking is over runs that HOLD ROWS, not recency. That distinction is
 * load-bearing: when the vendor feed is failing, the newest runs staged nothing
 * (observed on prod 2026-08-11, `no feed file matched pattern`), so keeping "the
 * newest N" would retain N empty runs and delete every row the pipeline can
 * still replay from.
 */
export async function resolveRetention(args: {
  runs: RetentionRun[]
  keep: number
  holdsRows: (runId: string) => Promise<boolean>
  maxProbes?: number
}): Promise<RetentionPlan> {
  const { runs, holdsRows } = args
  const keep = Math.max(1, Math.floor(args.keep) || DEFAULT_KEEP_RUNS)
  const maxProbes = args.maxProbes ?? DEFAULT_MAX_PROBES

  const keepIds = new Set<string>()
  // A parked or in-flight run keeps its rows at any age: approving an
  // awaiting_approval run reads its staging back, and deleting an in-flight
  // run's rows would corrupt it.
  for (const r of runs) {
    if (BLOCKING_STATUSES.includes(r.status)) keepIds.add(r.id)
  }

  const retainedWithRows: string[] = []
  let probes = 0
  for (const r of runs) {
    if (retainedWithRows.length >= keep || probes >= maxProbes) break
    probes++
    if (!(await holdsRows(r.id))) continue
    keepIds.add(r.id)
    retainedWithRows.push(r.id)
  }

  // Refuse rather than empty the tables: if nothing retained actually holds
  // rows, pruning would leave the pipeline with nothing to replay from.
  if (retainedWithRows.length === 0) {
    return { keepIds, pruneIds: [], probes, retainedWithRows }
  }

  const pruneIds = runs.filter((r) => !keepIds.has(r.id)).map((r) => r.id)
  return { keepIds, pruneIds, probes, retainedWithRows }
}

/** True if the run is actively executing the pipeline. */
export const isInFlight = (status: string) => IN_PROGRESS_STATUSES.includes(status)
