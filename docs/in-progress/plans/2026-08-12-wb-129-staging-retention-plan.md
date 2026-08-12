# WB-129 Vendor-Sync Staging Retention — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prune historical vendor-sync staging rows at the end of every run so `vendor_feed_staging` and `vendor_stock_staging` stop growing ~1 GB/day.

**Architecture:** A pure decision core (`resolveRetention`) with an injected `holdsRows` predicate, a thin wiring layer (`pruneStagedRuns`) that supplies the real indexed probe plus chunked deletes, and two call sites in `service.ts` that invoke it after a run reaches a terminal state — including failure. Configuration mirrors the existing `imageCheck` option block but defaults to ENABLED.

**Tech Stack:** TypeScript, MedusaJS 2.13.6, MikroORM models, knex (raw PG), Jest.

**Spec:** [../specs/2026-08-12-vendor-sync-staging-retention.md](../specs/2026-08-12-vendor-sync-staging-retention.md)

## Global Constraints

- **Every query against `vendor_feed_staging` / `vendor_stock_staging` MUST carry `deleted_at IS NULL`.** All indexes on both tables are PARTIAL (`WHERE (deleted_at IS NULL)`); without the predicate Postgres cannot use them and plans a Seq Scan of 11 GB.
- **Delete by `run_id`, never by primary key.** A `WHERE id IN (...)` over millions of ids blows the stack — the bug `utils/truncate-state.ts` exists to escape.
- **Retention ranks over runs that HOLD ROWS, never by recency alone.** When the feed is failing the newest runs staged nothing.
- **Blocking statuses are never pruned:** `IN_PROGRESS_STATUSES` + `awaiting_approval`, imported from `pipeline/lifecycle-guards.ts` — do not re-declare them.
- **Pruning must never fail a run.** All call sites wrap in try/catch and log.
- Default `keepRuns` = 3. Default enabled = **true**, including when the options block is absent.
- Tests live at `src/modules/vendor-sync/__tests__/*.test.ts` (jest `testMatch: '<rootDir>/src/**/*.test.ts'`). Run with `pnpm test:sync`.
- `vendor_feed_run` is NEVER pruned.

---

### Task 1: Pure retention decision core

**Files:**
- Create: `backend/src/modules/vendor-sync/pipeline/staging-retention.ts`
- Test: `backend/src/modules/vendor-sync/__tests__/staging-retention.test.ts`

**Interfaces:**
- Consumes: `IN_PROGRESS_STATUSES`, `BLOCKING_STATUSES` from `./lifecycle-guards`
- Produces:
  - `DEFAULT_KEEP_RUNS = 3`, `DEFAULT_MAX_PROBES = 60`
  - `type RetentionRun = { id: string; status: string }`
  - `resolveRetention(args: { runs: RetentionRun[]; keep: number; holdsRows: (id: string) => Promise<boolean>; maxProbes?: number }): Promise<{ keepIds: Set<string>; pruneIds: string[]; probes: number; retainedWithRows: string[] }>`
  - `runs` MUST be for ONE vendor, ordered newest-first.

- [ ] **Step 1: Write the failing tests**

```ts
import { resolveRetention } from "../pipeline/staging-retention"

const run = (id: string, status = "completed") => ({ id, status })
/** holdsRows fake: only ids in `withRows` hold staging rows. */
const holds = (withRows: string[]) => async (id: string) => withRows.includes(id)

describe("resolveRetention", () => {
  it("keeps the newest N runs that hold rows", async () => {
    const runs = [run("r5"), run("r4"), run("r3"), run("r2"), run("r1")]
    const r = await resolveRetention({ runs, keep: 3, holdsRows: holds(["r5", "r4", "r3", "r2", "r1"]) })
    expect([...r.keepIds].sort()).toEqual(["r3", "r4", "r5"])
    expect(r.pruneIds.sort()).toEqual(["r1", "r2"])
  })

  it("skips newest runs that hold no rows and walks down to ones that do", async () => {
    // The failing-feed trap: r5/r4 are failures that staged nothing.
    const runs = [run("r5", "failed"), run("r4", "failed"), run("r3"), run("r2"), run("r1")]
    const r = await resolveRetention({ runs, keep: 2, holdsRows: holds(["r3", "r2", "r1"]) })
    expect([...r.keepIds].sort()).toEqual(["r2", "r3"])
    expect(r.pruneIds).toContain("r5")
    expect(r.pruneIds).toContain("r1")
  })

  it("keeps blocking-status runs at any age, even outside the newest N", async () => {
    const runs = [run("r5"), run("r4"), run("r3"), run("old", "awaiting_approval")]
    const r = await resolveRetention({ runs, keep: 2, holdsRows: holds(["r5", "r4", "r3", "old"]) })
    expect(r.keepIds.has("old")).toBe(true)
    expect(r.pruneIds).not.toContain("old")
  })

  it("never prunes an in-flight run", async () => {
    const runs = [run("live", "staging"), run("r2"), run("r1")]
    const r = await resolveRetention({ runs, keep: 1, holdsRows: holds(["live", "r2", "r1"]) })
    expect(r.pruneIds).not.toContain("live")
  })

  it("returns an empty prune list when there is nothing to prune", async () => {
    const runs = [run("r2"), run("r1")]
    const r = await resolveRetention({ runs, keep: 3, holdsRows: holds(["r2", "r1"]) })
    expect(r.pruneIds).toEqual([])
  })

  it("refuses to prune when no retained run holds rows", async () => {
    const runs = [run("r3", "failed"), run("r2", "failed"), run("r1", "failed")]
    const r = await resolveRetention({ runs, keep: 3, holdsRows: holds([]) })
    expect(r.retainedWithRows).toEqual([])
    expect(r.pruneIds).toEqual([])
  })

  it("stops probing after maxProbes", async () => {
    const runs = Array.from({ length: 50 }, (_, i) => run(`r${i}`))
    const r = await resolveRetention({ runs, keep: 3, holdsRows: holds([]), maxProbes: 5 })
    expect(r.probes).toBe(5)
    expect(r.pruneIds).toEqual([])
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && npx jest src/modules/vendor-sync/__tests__/staging-retention.test.ts`
Expected: FAIL — "Cannot find module '../pipeline/staging-retention'"

- [ ] **Step 3: Write the implementation**

```ts
import { BLOCKING_STATUSES, IN_PROGRESS_STATUSES } from "./lifecycle-guards"

export const DEFAULT_KEEP_RUNS = 3
/** Stop walking a vendor's history after this many probes. Only reached when a
 *  vendor has no staged runs at all, which is the refuse case. `vendor_feed_run`
 *  is never pruned, so probing every run would degrade without bound. */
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
 * testable without a database.
 *
 * Ranking is over runs that HOLD ROWS, not recency: when the feed is failing the
 * newest runs staged nothing, and keeping those would delete every replayable row.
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
  // A parked or in-flight run keeps its rows at any age.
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

/** Exported for the wiring layer's guard. */
export const isInFlight = (status: string) => IN_PROGRESS_STATUSES.includes(status)
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && npx jest src/modules/vendor-sync/__tests__/staging-retention.test.ts`
Expected: PASS, 7 tests

- [ ] **Step 5: Commit**

```bash
git add backend/src/modules/vendor-sync/pipeline/staging-retention.ts backend/src/modules/vendor-sync/__tests__/staging-retention.test.ts
git commit -m "feat(WB-129): pure retention core — rank by runs that hold rows"
```

---

### Task 2: Wiring layer — indexed probe + chunked delete

**Files:**
- Modify: `backend/src/modules/vendor-sync/pipeline/staging-retention.ts`
- Test: `backend/src/modules/vendor-sync/__tests__/staging-retention.test.ts`

**Interfaces:**
- Consumes: `resolveRetention` from Task 1
- Produces: `pruneStagedRuns(deps: { knex: any; logger: { info: Function; warn: Function } }, vendorCode: string, opts?: { keep?: number; chunk?: number }): Promise<{ runs: number; feedRows: number; stockRows: number }>`

- [ ] **Step 1: Write the failing tests**

Append to the same test file. The knex fake records calls so we can assert the
two global constraints (partial-index predicate, delete-by-run_id).

```ts
import { pruneStagedRuns } from "../pipeline/staging-retention"

function fakeKnex(runRows: any[], rowsByRun: Record<string, boolean>) {
  const calls: any[] = []
  const builder = (table: string) => {
    const state: any = { table, run_ids: null, deletedAtNull: false }
    const b: any = {
      whereIn: (col: string, ids: string[]) => { state.col = col; state.run_ids = ids; return b },
      whereNull: (col: string) => { if (col === "deleted_at") state.deletedAtNull = true; return b },
      del: async () => { calls.push(state); return state.run_ids.length },
    }
    return b
  }
  const knex: any = (table: string) => builder(table)
  knex.raw = async (sql: string, bindings?: any[]) => {
    if (/FROM vendor_feed_run/i.test(sql)) return { rows: runRows }
    // the probe
    expect(sql).toMatch(/deleted_at IS NULL/i)
    return { rows: rowsByRun[bindings![0]] ? [{ "?column?": 1 }] : [] }
  }
  knex.calls = calls
  return knex
}
const logger = { info: jest.fn(), warn: jest.fn() }

describe("pruneStagedRuns", () => {
  it("deletes by run_id, scoped to deleted_at IS NULL, for non-retained runs", async () => {
    const runRows = [
      { id: "r4", status: "completed" }, { id: "r3", status: "completed" },
      { id: "r2", status: "completed" }, { id: "r1", status: "completed" },
    ]
    const knex = fakeKnex(runRows, { r4: true, r3: true, r2: true, r1: true })
    const res = await pruneStagedRuns({ knex, logger }, "wheelpros-wheels", { keep: 2 })

    expect(res.runs).toBe(2) // r2, r1
    for (const c of knex.calls) {
      expect(c.col).toBe("run_id")
      expect(c.deletedAtNull).toBe(true)
      expect(["vendor_feed_staging", "vendor_stock_staging"]).toContain(c.table)
    }
  })

  it("does nothing when no retained run holds rows", async () => {
    const runRows = [{ id: "r2", status: "failed" }, { id: "r1", status: "failed" }]
    const knex = fakeKnex(runRows, {})
    const res = await pruneStagedRuns({ knex, logger }, "wheelpros-tires", { keep: 3 })
    expect(res.runs).toBe(0)
    expect(knex.calls).toHaveLength(0)
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && npx jest src/modules/vendor-sync/__tests__/staging-retention.test.ts`
Expected: FAIL — `pruneStagedRuns is not a function`

- [ ] **Step 3: Write the implementation**

Append to `pipeline/staging-retention.ts`:

```ts
const STAGING_TABLES = ["vendor_stock_staging", "vendor_feed_staging"] as const
/** run_ids per DELETE. Small on purpose: short transactions, bounded WAL. */
const DEFAULT_CHUNK = 5

/**
 * Prune one vendor's historical staging rows.
 *
 * Both queries carry `deleted_at IS NULL` — every index on these tables is
 * PARTIAL, and without the predicate Postgres cannot use them and seq-scans the
 * whole 11 GB table. Nothing here is soft-deleted, so the predicate loses nothing.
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
      // placeholder per element, so `run_id = ANY(?)` would not survive.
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && npx jest src/modules/vendor-sync/__tests__/staging-retention.test.ts`
Expected: PASS, 9 tests

- [ ] **Step 5: Commit**

```bash
git add backend/src/modules/vendor-sync/pipeline/staging-retention.ts backend/src/modules/vendor-sync/__tests__/staging-retention.test.ts
git commit -m "feat(WB-129): prune wiring — indexed probe + chunked run_id deletes"
```

---

### Task 3: Wire into the run lifecycle + config + docs

**Files:**
- Modify: `backend/src/modules/vendor-sync/service.ts` (end of `executeRun` and `runStockOnly`)
- Modify: `backend/medusa-config.js` (vendor-sync `stagingRetention` option block)
- Modify: `backend/src/modules/vendor-sync/README.md`, `docs/STATUS.md`, `docs/future/BACKLOG.md` (WB-129 status)
- Test: `backend/src/modules/vendor-sync/__tests__/staging-retention.test.ts`

**Interfaces:**
- Consumes: `pruneStagedRuns` (Task 2)
- Produces: `resolveStagingRetention(options, logger)` → `{ enabled: boolean; keepRuns: number }`

**⚠️ Container trap:** resolve knex from the container PASSED INTO the run method
(`options?.container`), which is the GLOBAL container the cron supplies — not
`this.container_`, which is the module cradle and cannot resolve core registrations.
If knex cannot be resolved, log a warning and skip the prune; never throw.

- [ ] **Step 1: Write the failing test for config resolution**

```ts
import { resolveStagingRetention } from "../pipeline/staging-retention"

describe("resolveStagingRetention", () => {
  const logger = { info: jest.fn(), warn: jest.fn() }
  it("defaults to ENABLED with keepRuns=3 when the options block is absent", () => {
    expect(resolveStagingRetention(undefined, logger)).toEqual({ enabled: true, keepRuns: 3 })
  })
  it("honours an explicit disable", () => {
    expect(resolveStagingRetention({ enabled: false }, logger).enabled).toBe(false)
  })
  it("falls back to the default on a malformed keepRuns, with a warning", () => {
    expect(resolveStagingRetention({ keepRuns: NaN }, logger).keepRuns).toBe(3)
    expect(logger.warn).toHaveBeenCalled()
  })
  it("accepts a valid keepRuns", () => {
    expect(resolveStagingRetention({ keepRuns: 5 }, logger).keepRuns).toBe(5)
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && npx jest src/modules/vendor-sync/__tests__/staging-retention.test.ts`
Expected: FAIL — `resolveStagingRetention is not a function`

- [ ] **Step 3: Implement config resolution**

Append to `pipeline/staging-retention.ts`:

```ts
/**
 * Defaults to ENABLED — deliberately the inverse of `imageCheck`. For the image
 * gate a silent disable is fail-safe; here the silently-disabled state IS the
 * bug being fixed, so a stale `.medusa/server` serving a pre-WB-129 config must
 * not quietly reintroduce ~1 GB/day of growth.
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && npx jest src/modules/vendor-sync/__tests__/staging-retention.test.ts`
Expected: PASS, 13 tests

- [ ] **Step 5: Add the private helper to `service.ts`**

Import at the top of `service.ts`:

```ts
import { pruneStagedRuns, resolveStagingRetention } from "./pipeline/staging-retention"
```

Add as a private method on the service class:

```ts
  /**
   * Housekeeping after a run reaches a terminal state. NEVER throws: retention
   * is not worth turning a completed sync into a failed one.
   *
   * Runs after FAILURES too — failed runs stage rows before they fail (observed
   * on prod), so pruning only on success would let a bad-feed stretch grow
   * unbounded again.
   */
  private async pruneStagingSafely(
    vendorCode: string,
    container?: MedusaContainer
  ): Promise<void> {
    try {
      const cfg = resolveStagingRetention(this.options_.stagingRetention, this.logger_)
      if (!cfg.enabled) return
      // Must be the GLOBAL container (the cron's), not this.container_ — the
      // module cradle cannot resolve core registrations like PG_CONNECTION.
      const knex = container?.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      if (!knex) {
        this.logger_.warn(`[vendor-sync] [${vendorCode}] staging prune skipped: no pg connection`)
        return
      }
      await pruneStagedRuns({ knex, logger: this.logger_ }, vendorCode, { keep: cfg.keepRuns })
    } catch (err: any) {
      this.logger_.warn(`[vendor-sync] [${vendorCode}] staging prune failed: ${err.message}`)
    }
  }
```

Ensure `ContainerRegistrationKeys` is imported in `service.ts` (add to the existing
`@medusajs/framework/utils` import if absent).

- [ ] **Step 6: Call it from both run paths**

In `runStockOnly`, replace the trailing `catch` block's structure so the prune runs on
both paths. The method currently ends:

```ts
      await (this as any).updateVendorFeedRuns({ id: runId, status: "completed", finished_at: new Date() })
      return { runId }
    } catch (err: any) {
      await (this as any).updateVendorFeedRuns({ id: runId, status: "failed", error_message: err.message?.slice(0, 2000), finished_at: new Date() }).catch(() => {})
      return { runId }
    }
```

Change to:

```ts
      await (this as any).updateVendorFeedRuns({ id: runId, status: "completed", finished_at: new Date() })
      return { runId }
    } catch (err: any) {
      await (this as any).updateVendorFeedRuns({ id: runId, status: "failed", error_message: err.message?.slice(0, 2000), finished_at: new Date() }).catch(() => {})
      return { runId }
    } finally {
      await this.pruneStagingSafely(vendorCode, container)
    }
```

Apply the same `finally { await this.pruneStagingSafely(vendorCode, <container in scope>) }` to
`executeRun`'s outer try/catch. Read `executeRun` first and place it so it runs after the
terminal-status write, and so the early `inProgress` short-circuit (which returns before any
staging happens) does NOT reach it.

- [ ] **Step 7: Wire the option block in `medusa-config.js`**

In the vendor-sync module `options`, alongside `imageCheck`:

```js
        stagingRetention: {
          enabled: process.env.VENDOR_SYNC_STAGING_PRUNE_ENABLED !== 'false',
          keepRuns: parseInt(process.env.VENDOR_SYNC_STAGING_KEEP_RUNS || '3', 10),
        },
```

- [ ] **Step 8: Full verification**

Run: `cd backend && pnpm test:sync` — expected: all green, 527 + 13 = 540 passing
Run: `cd backend && npx tsc --noEmit -p tsconfig.json` — expected: no errors

- [ ] **Step 9: Update docs**

- `backend/src/modules/vendor-sync/README.md`: note that staging is pruned to `keepRuns`
  snapshots per vendor at the end of every run, and the two invariants.
- `docs/future/BACKLOG.md`: flip WB-129 status to `done (code)` with the commit, and move the
  "durable fix NOT done" caveat out of STATUS.
- `docs/STATUS.md`: update the WB-129 bullet, "Last verified", and the test count.
- Run `/doc-review` before committing.

- [ ] **Step 10: Commit**

```bash
git add backend/src/modules/vendor-sync/service.ts backend/medusa-config.js \
  backend/src/modules/vendor-sync/pipeline/staging-retention.ts \
  backend/src/modules/vendor-sync/__tests__/staging-retention.test.ts \
  backend/src/modules/vendor-sync/README.md docs/
git commit -m "feat(WB-129): prune staging at the end of every run"
```

---

## Deployment note

This bounds FUTURE growth only. The existing 17.6 GB still needs the one-shot
[`vendor-sync-prune-staging.ts`](../../../backend/src/scripts/vendor-sync-prune-staging.ts)
with `--vacuum-full`, because a DELETE never shrinks table files. Order does not matter, but
until the one-shot runs the volume stays at its high-water mark.
