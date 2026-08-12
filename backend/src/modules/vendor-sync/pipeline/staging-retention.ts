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

/**
 * Resolve the module's `stagingRetention` options.
 *
 * Defaults to ENABLED — deliberately the inverse of `imageCheck`. For the image
 * gate a silent disable is fail-safe, so it defaults off when unconfigured; here
 * the silently-disabled state IS the bug being fixed, and a stale
 * `.medusa/server` serving a pre-WB-129 `medusa-config.js` must not quietly
 * reintroduce ~1 GB/day of growth.
 *
 * A malformed `keepRuns` falls back to the default with a warning rather than
 * reaching the pruner as NaN.
 */
export function resolveStagingRetention(
  options: { enabled?: boolean; keepRuns?: number } | undefined,
  logger: { warn: Function }
): { enabled: boolean; keepRuns: number } {
  const enabled = options?.enabled !== false
  const raw = options?.keepRuns
  if (raw === undefined) return { enabled, keepRuns: DEFAULT_KEEP_RUNS }
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 1) {
    logger.warn(
      `[vendor-sync] invalid stagingRetention.keepRuns (${raw}); falling back to ${DEFAULT_KEEP_RUNS}`
    )
    return { enabled, keepRuns: DEFAULT_KEEP_RUNS }
  }
  return { enabled, keepRuns: Math.floor(n) }
}

const STAGING_TABLES = ["vendor_stock_staging", "vendor_feed_staging"] as const

/**
 * run_ids per DELETE. Small on purpose: short transactions and a bounded WAL
 * burst. Never delete by primary key — a `WHERE id IN (...)` over millions of
 * ids blows the stack, which is the bug `utils/truncate-state.ts` exists to
 * escape.
 */
const DEFAULT_CHUNK = 5

/**
 * Prune one vendor's historical staging rows.
 *
 * Both the probe and the deletes carry `deleted_at IS NULL`. Every index on
 * these two tables is PARTIAL (`... WHERE (deleted_at IS NULL)`), and Postgres
 * will not use a partial index unless the query predicate implies its WHERE
 * clause — without it, `WHERE run_id = $1` plans as a Seq Scan of the whole
 * 11 GB table, once per statement. The predicate loses nothing: the partial
 * deleted_at index holds exactly as many entries as each table has rows, and
 * nothing in this module soft-deletes staging (`truncate-state.ts` TRUNCATEs).
 */
export async function pruneStagedRuns(
  deps: { knex: any; logger: { info: Function; warn: Function } },
  vendorCode: string,
  opts?: { keep?: number; chunk?: number }
): Promise<{ runs: number; feedRows: number; stockRows: number }> {
  const { knex, logger } = deps
  const keep = opts?.keep ?? DEFAULT_KEEP_RUNS
  const chunkSize = opts?.chunk ?? DEFAULT_CHUNK

  const { rows: runs } = await knex.raw(
    `SELECT id, status FROM vendor_feed_run WHERE vendor_code = ? ORDER BY started_at DESC`,
    [vendorCode]
  )
  if (!runs?.length) return { runs: 0, feedRows: 0, stockRows: 0 }

  const holdsRows = async (runId: string) => {
    const { rows } = await knex.raw(
      `SELECT 1 FROM vendor_feed_staging WHERE run_id = ? AND deleted_at IS NULL LIMIT 1`,
      [runId]
    )
    return rows.length > 0
  }

  const plan = await resolveRetention({ runs, keep, holdsRows })
  if (plan.pruneIds.length === 0) return { runs: 0, feedRows: 0, stockRows: 0 }

  let feedRows = 0
  let stockRows = 0
  for (let i = 0; i < plan.pruneIds.length; i += chunkSize) {
    const chunk = plan.pruneIds.slice(i, i + chunkSize)
    for (const table of STAGING_TABLES) {
      // Query builder, not raw: knex expands an array binding into one
      // placeholder per element, so `WHERE run_id = ANY(?)` would not survive.
      const n = await knex(table).whereIn("run_id", chunk).whereNull("deleted_at").del()
      if (table === "vendor_feed_staging") feedRows += n
      else stockRows += n
    }
  }

  logger.info(
    `[vendor-sync] [${vendorCode}] staging prune: ${plan.pruneIds.length} runs, ` +
      `${feedRows} feed rows, ${stockRows} stock rows (kept ${plan.retainedWithRows.length})`
  )
  return { runs: plan.pruneIds.length, feedRows, stockRows }
}
