import { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  BLOCKING_STATUSES,
  IN_PROGRESS_STATUSES,
} from "../modules/vendor-sync/pipeline/lifecycle-guards"

/**
 * Prune historical vendor-sync staging rows.
 *
 * WHY THIS EXISTS
 * ---------------
 * `vendor_feed_staging` and `vendor_stock_staging` are append-only scratch
 * space. Every run — the 12-hourly full run AND every 3-hourly stock tick,
 * because `runStockOnly` calls the same full `stageFeed()` — writes a
 * complete snapshot of the vendor feed:
 *
 *   vendor_feed_staging   1 row per SKU, carrying TWO json blobs
 *                         (`row_json` + `normalized`, ~1.7 kB combined)
 *   vendor_stock_staging  1 row per SKU per warehouse
 *
 * Nothing ever deleted them. Only the newest run per vendor is ever read
 * (`diff.ts`, `apply.ts` and `apply-stock.ts` all scope by `run_id`;
 * `replaySku` takes the most recent staging row for a vendor+part_number),
 * so every older run is dead weight.
 *
 * WHAT IS KEPT
 * ------------
 *   - the newest `--keep=N` runs per vendor THAT ACTUALLY HOLD STAGING ROWS
 *     (default 3), and
 *   - EVERY run in a blocking status (fetching/staging/diffing/applying/
 *     awaiting_approval) regardless of age — a parked `awaiting_approval`
 *     run still needs its staging rows to be approvable, and deleting an
 *     in-flight run's rows would corrupt it.
 *
 * "That actually hold staging rows" is load-bearing, not a nicety. When the
 * vendor feed is failing (e.g. `no feed file matched pattern`), the newest
 * runs per vendor are failures that staged nothing. Ranking on recency alone
 * would then retain N empty runs and delete every row the pipeline can still
 * replay from. So candidates are probed newest-first until N runs with rows
 * are found, and the script refuses outright if it finds none.
 *
 * `vendor_feed_run` itself is never touched — it is the audit log the admin
 * console reads, and it is ~1 MB.
 *
 * ONE BEHAVIOUR CHANGE, ON PURPOSE: `replaySku` resolves a SKU by taking the
 * most recent staging row for that vendor+part_number across ALL runs. For a
 * SKU still in the feed that row lives in a retained run, so replay is
 * unaffected. For a SKU the vendor has since DELISTED, its newest row is in a
 * pruned run, and replay-sku will now report "No staging data found" instead
 * of replaying a stale snapshot. That is the honest answer — the vendor no
 * longer ships it — but it is a change, so it is called out here.
 *
 * WHY EVERY QUERY CARRIES `deleted_at IS NULL`
 * --------------------------------------------
 * Every index on these two tables is PARTIAL — `... WHERE (deleted_at IS
 * NULL)`. Postgres will not use a partial index unless the query predicate
 * implies its WHERE clause, so `WHERE run_id = $1` alone plans as a Seq Scan
 * over the whole 11 GB table. Chunked deletes without this predicate would
 * seq-scan once per chunk and effectively never finish. With it, the same
 * statement plans as an Index Only Scan.
 *
 * Adding the predicate cannot miss rows: the partial `deleted_at` index holds
 * exactly as many entries as each table has rows (5,346,954 and 13,951,835 at
 * time of writing), i.e. nothing in here is soft-deleted. Nothing in the
 * module soft-deletes staging either — `utils/truncate-state.ts` is the only
 * bulk path and it TRUNCATEs.
 *
 * SPACE IS NOT RETURNED TO THE DISK BY A PLAIN DELETE. Postgres marks the
 * tuples dead and reuses the space for future inserts, so the Railway volume
 * stays large. Pass --vacuum-full to actually shrink the files. That takes an
 * ACCESS EXCLUSIVE lock on each table, but it is fast and safe here precisely
 * because so little survives: VACUUM FULL rewrites only the LIVE rows, so the
 * new table is a fraction of the old one and needs only that much scratch
 * space. Vendor sync will block for its duration — run it between ticks.
 *
 * THIS IS A CLEANUP, NOT A FIX. Without a retention hook in the pipeline the
 * tables refill at the same rate (~1 GB/day at the observed cadence).
 * Schedule this script, or prune at the end of each run.
 *
 * Usage:
 *
 *   pnpm exec medusa exec ./src/scripts/vendor-sync-prune-staging.ts
 *      (dry run: prints the target host, what would go, and refuses to act)
 *
 *   pnpm exec medusa exec ./src/scripts/vendor-sync-prune-staging.ts \
 *      -- --confirm-host=<the host printed above>
 *      (deletes; leaves the disk footprint unchanged until autovacuum reuses it)
 *
 *   pnpm exec medusa exec ./src/scripts/vendor-sync-prune-staging.ts \
 *      -- --confirm-host=<host> --vacuum-full
 *      (deletes AND returns the space to the volume — what you want here)
 *
 *   Options: --keep=N (default 3)   --force (proceed despite an in-flight run)
 */

const STAGING_TABLES = ["vendor_stock_staging", "vendor_feed_staging"] as const

/** run_ids deleted per statement. Deliberately small: one statement per chunk
 *  keeps each transaction short and the WAL burst bounded. Never delete by
 *  primary key — a `WHERE id IN (...)` over millions of ids blows the stack,
 *  which is the bug `utils/truncate-state.ts` was written to escape. */
const RUN_CHUNK = 5

/** Stop probing a vendor's history after this many candidates. Only reached
 *  when a vendor has no staged runs at all, which is the refuse case. */
const MAX_PROBES_PER_VENDOR = 60

function extractFlag(name: string): string | null {
  for (const arg of process.argv) {
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1)
  }
  return null
}

function hasFlag(name: string): boolean {
  return process.argv.includes(name)
}

function parseDatabaseUrl(url: string | undefined) {
  if (!url) return null
  try {
    const u = new URL(url)
    const port = u.port ? `:${u.port}` : ""
    const db = u.pathname?.replace(/^\//, "") || "(no-db)"
    return {
      display: `${u.protocol}//****@${u.hostname || "(unknown-host)"}${port}/${db}`,
      host: u.hostname || "(unknown-host)",
    }
  } catch {
    return null
  }
}

async function tableSizes(knex: any): Promise<Record<string, string>> {
  // STAGING_TABLES is a hardcoded const, so interpolating it is safe — and it
  // sidesteps knex's array-binding expansion, which would turn `= ANY(?)` into
  // `= ANY(?, ?)` and fail.
  const list = STAGING_TABLES.map((t) => `'${t}'`).join(", ")
  const { rows } = await knex.raw(
    `SELECT c.relname AS table, pg_size_pretty(pg_total_relation_size(c.oid)) AS total
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN (${list})`
  )
  return Object.fromEntries(rows.map((r: any) => [r.table, r.total]))
}

/** Indexed existence probe. The `deleted_at IS NULL` predicate is what makes
 *  the partial index usable — without it this is a Seq Scan of the whole table. */
async function runHasStaging(knex: any, runId: string): Promise<boolean> {
  const { rows } = await knex.raw(
    `SELECT 1 FROM vendor_feed_staging
      WHERE run_id = ? AND deleted_at IS NULL LIMIT 1`,
    [runId]
  )
  return rows.length > 0
}

export default async function vendorSyncPruneStaging({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as any

  const parsed = parseDatabaseUrl(process.env.DATABASE_URL)
  if (!parsed) {
    logger.error("[prune] DATABASE_URL is not a valid URL; refusing to act.")
    return
  }

  const keep = Math.max(1, Number(extractFlag("--keep") ?? 3) || 3)
  const vacuumFull = hasFlag("--vacuum-full")
  const force = hasFlag("--force")
  const confirmHost = extractFlag("--confirm-host")

  // ---- Work out what to keep -------------------------------------------
  const { rows: runRows } = await knex.raw(
    `SELECT id, vendor_code, status, started_at
       FROM vendor_feed_run
      ORDER BY vendor_code, started_at DESC`
  )

  const keepIds = new Set<string>()
  const inFlight: any[] = []
  for (const r of runRows) {
    if (IN_PROGRESS_STATUSES.includes(r.status)) inFlight.push(r)
    // A parked or in-flight run keeps its rows at any age: approving an
    // awaiting_approval run reads its staging back.
    if (BLOCKING_STATUSES.includes(r.status)) keepIds.add(r.id)
  }

  // Probe newest-first per vendor until `keep` runs with actual rows are
  // found. Bounded, so this is a handful of indexed lookups, not a scan.
  const retained: any[] = []
  const byVendor = new Map<string, any[]>()
  for (const r of runRows) {
    if (!byVendor.has(r.vendor_code)) byVendor.set(r.vendor_code, [])
    byVendor.get(r.vendor_code)!.push(r)
  }
  for (const [vendorCode, runs] of byVendor) {
    let found = 0
    for (let i = 0; i < runs.length && i < MAX_PROBES_PER_VENDOR && found < keep; i++) {
      if (!(await runHasStaging(knex, runs[i].id))) continue
      keepIds.add(runs[i].id)
      retained.push(runs[i])
      found++
    }
    if (found === 0) {
      logger.warn(`[prune] ${vendorCode}: no run with staging rows found in the last ${MAX_PROBES_PER_VENDOR} runs.`)
    }
  }

  const deleteIds = runRows
    .filter((r: any) => !keepIds.has(r.id))
    .map((r: any) => r.id)

  const sizesBefore = await tableSizes(knex)

  logger.info("")
  logger.info("Vendor Sync — prune historical staging rows")
  logger.info("===========================================")
  logger.info(`DATABASE_URL points at: ${parsed.display}`)
  logger.info("")
  logger.info(`  vendor_feed_staging : ${sizesBefore["vendor_feed_staging"] ?? "?"}`)
  logger.info(`  vendor_stock_staging: ${sizesBefore["vendor_stock_staging"] ?? "?"}`)
  logger.info("")
  logger.info(`Total runs            : ${runRows.length}`)
  logger.info(`Retaining             : ${keepIds.size} runs (newest ${keep} STAGED/vendor + blocking-status)`)
  logger.info(`  ...holding rows     : ${retained.length}`)
  for (const r of retained) {
    logger.info(`      ${r.vendor_code}  ${String(r.status).padEnd(18)} ${new Date(r.started_at).toISOString()}  ${r.id}`)
  }
  logger.info(`Pruning staging for   : ${deleteIds.length} runs`)
  if (vacuumFull) logger.info("VACUUM FULL           : yes (ACCESS EXCLUSIVE lock; sync blocks meanwhile)")

  if (retained.length === 0) {
    logger.error("")
    logger.error("[prune] Refusing: no retained run actually holds staging rows.")
    logger.error("Pruning now would leave vendor-sync with nothing to replay from.")
    return
  }

  if (inFlight.length > 0) {
    logger.warn("")
    logger.warn(`A vendor-sync run is IN FLIGHT (${inFlight.map((r) => `${r.vendor_code}:${r.status}`).join(", ")}).`)
    logger.warn("Its rows are retained regardless, but pruning now competes with it for I/O.")
    if (!force) {
      logger.warn("Refusing. Wait for it to finish, or pass --force.")
      return
    }
    logger.warn("--force given; proceeding anyway.")
  }

  if (deleteIds.length === 0) {
    logger.info("")
    logger.info("Nothing to prune.")
    return
  }

  if (confirmHost !== parsed.host) {
    logger.info("")
    if (confirmHost) {
      logger.error(`--confirm-host=${confirmHost} does not match ${parsed.host}. Refusing.`)
    } else {
      logger.info("DRY RUN — nothing was deleted. To actually prune, re-run with:")
      logger.info("")
      logger.info(`  pnpm exec medusa exec ./src/scripts/vendor-sync-prune-staging.ts -- --confirm-host=${parsed.host} --vacuum-full`)
    }
    return
  }

  // ---- Delete, chunked by run_id ---------------------------------------
  const deleted: Record<string, number> = { vendor_feed_staging: 0, vendor_stock_staging: 0 }
  const startedAt = Date.now()

  for (let i = 0; i < deleteIds.length; i += RUN_CHUNK) {
    const chunk = deleteIds.slice(i, i + RUN_CHUNK)
    for (const table of STAGING_TABLES) {
      // Query builder rather than raw: knex expands an array binding into one
      // placeholder per element, so `WHERE run_id = ANY(?)` would not survive.
      // `.whereNull("deleted_at")` is what keeps this on the partial index —
      // see the header note. RUN_CHUNK keeps the IN list tiny, so this stays
      // well clear of the stack overflow the old per-id bulk delete hit.
      deleted[table] += await knex(table)
        .whereIn("run_id", chunk)
        .whereNull("deleted_at")
        .del()
    }
    const done = Math.min(i + RUN_CHUNK, deleteIds.length)
    if (done % 50 === 0 || done === deleteIds.length) {
      logger.info(
        `[prune] ${done}/${deleteIds.length} runs — ` +
          `${deleted["vendor_feed_staging"].toLocaleString()} feed rows, ` +
          `${deleted["vendor_stock_staging"].toLocaleString()} stock rows deleted`
      )
    }
  }

  logger.info("")
  logger.info(`Deleted in ${Math.round((Date.now() - startedAt) / 1000)}s:`)
  logger.info(`  vendor_feed_staging : ${deleted["vendor_feed_staging"].toLocaleString()} rows`)
  logger.info(`  vendor_stock_staging: ${deleted["vendor_stock_staging"].toLocaleString()} rows`)

  // ---- Reclaim ----------------------------------------------------------
  // VACUUM cannot run inside a transaction block; knex.raw issues it directly.
  for (const table of STAGING_TABLES) {
    if (vacuumFull) {
      logger.info(`[prune] VACUUM (FULL, ANALYZE) ${table} — rewriting, table is locked...`)
      await knex.raw(`VACUUM (FULL, ANALYZE) ${table}`)
    } else {
      logger.info(`[prune] VACUUM (ANALYZE) ${table}...`)
      await knex.raw(`VACUUM (ANALYZE) ${table}`)
    }
  }

  const sizesAfter = await tableSizes(knex)
  logger.info("")
  logger.info("Done.")
  logger.info(`  vendor_feed_staging : ${sizesBefore["vendor_feed_staging"]} -> ${sizesAfter["vendor_feed_staging"]}`)
  logger.info(`  vendor_stock_staging: ${sizesBefore["vendor_stock_staging"]} -> ${sizesAfter["vendor_stock_staging"]}`)
  if (!vacuumFull) {
    logger.info("")
    logger.info("NOTE: without --vacuum-full the volume does not shrink — the space is")
    logger.info("marked reusable for future inserts but stays allocated to Postgres.")
  }
  logger.info("")
  logger.info("Reminder: this is a cleanup, not a fix. Without a retention hook the")
  logger.info("tables refill at the same rate. Schedule this script or prune per-run.")
}
