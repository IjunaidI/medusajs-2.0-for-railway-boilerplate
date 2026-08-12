import {
  pruneStagedRuns,
  resolveRetention,
  resolveStagingRetention,
} from "../pipeline/staging-retention"

const run = (id: string, status = "completed") => ({ id, status })
/** holdsRows fake: only ids in `withRows` hold staging rows. */
const holds = (withRows: string[]) => async (id: string) => withRows.includes(id)

describe("resolveRetention", () => {
  it("keeps the newest N runs that hold rows", async () => {
    const runs = [run("r5"), run("r4"), run("r3"), run("r2"), run("r1")]
    const r = await resolveRetention({
      runs,
      keep: 3,
      holdsRows: holds(["r5", "r4", "r3", "r2", "r1"]),
    })
    expect([...r.keepIds].sort()).toEqual(["r3", "r4", "r5"])
    expect(r.pruneIds.sort()).toEqual(["r1", "r2"])
  })

  it("skips newest runs that hold no rows and walks down to ones that do", async () => {
    // The failing-feed trap: r5/r4 are failures that staged nothing. Ranking by
    // recency alone would keep those two and delete every replayable row.
    const runs = [run("r5", "failed"), run("r4", "failed"), run("r3"), run("r2"), run("r1")]
    const r = await resolveRetention({ runs, keep: 2, holdsRows: holds(["r3", "r2", "r1"]) })
    expect([...r.keepIds].sort()).toEqual(["r2", "r3"])
    expect(r.pruneIds).toContain("r5")
    expect(r.pruneIds).toContain("r1")
  })

  it("keeps blocking-status runs at any age, even outside the newest N", async () => {
    const runs = [run("r5"), run("r4"), run("r3"), run("old", "awaiting_approval")]
    const r = await resolveRetention({
      runs,
      keep: 2,
      holdsRows: holds(["r5", "r4", "r3", "old"]),
    })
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

/**
 * knex fake: records every delete so we can assert the two invariants that make
 * this safe at production scale — deletes are keyed by `run_id` (never by
 * primary key), and every query carries `deleted_at IS NULL` so the PARTIAL
 * indexes are usable instead of seq-scanning 11 GB.
 */
function fakeKnex(runRows: any[], rowsByRun: Record<string, boolean>) {
  const calls: any[] = []
  const knex: any = (table: string) => {
    const state: any = { table, run_ids: null, col: null, deletedAtNull: false }
    const b: any = {
      whereIn: (col: string, ids: string[]) => {
        state.col = col
        state.run_ids = ids
        return b
      },
      whereNull: (col: string) => {
        if (col === "deleted_at") state.deletedAtNull = true
        return b
      },
      del: async () => {
        calls.push(state)
        return state.run_ids.length
      },
    }
    return b
  }
  knex.raw = async (sql: string, bindings?: any[]) => {
    if (/FROM vendor_feed_run/i.test(sql)) return { rows: runRows }
    // the existence probe must be index-usable
    expect(sql).toMatch(/deleted_at IS NULL/i)
    return { rows: rowsByRun[bindings![0]] ? [{ n: 1 }] : [] }
  }
  knex.calls = calls
  return knex
}

const logger = { info: jest.fn(), warn: jest.fn() }

describe("pruneStagedRuns", () => {
  beforeEach(() => jest.clearAllMocks())

  it("deletes by run_id, scoped to deleted_at IS NULL, for non-retained runs", async () => {
    const runRows = [
      { id: "r4", status: "completed" },
      { id: "r3", status: "completed" },
      { id: "r2", status: "completed" },
      { id: "r1", status: "completed" },
    ]
    const knex = fakeKnex(runRows, { r4: true, r3: true, r2: true, r1: true })
    const res = await pruneStagedRuns({ knex, logger }, "wheelpros-wheels", { keep: 2 })

    expect(res.runs).toBe(2) // r2, r1
    expect(knex.calls.length).toBeGreaterThan(0)
    for (const c of knex.calls) {
      expect(c.col).toBe("run_id")
      expect(c.deletedAtNull).toBe(true)
      expect(["vendor_feed_staging", "vendor_stock_staging"]).toContain(c.table)
      // never the retained runs
      expect(c.run_ids).not.toContain("r4")
      expect(c.run_ids).not.toContain("r3")
    }
  })

  it("does nothing when no retained run holds rows", async () => {
    const runRows = [
      { id: "r2", status: "failed" },
      { id: "r1", status: "failed" },
    ]
    const knex = fakeKnex(runRows, {})
    const res = await pruneStagedRuns({ knex, logger }, "wheelpros-tires", { keep: 3 })
    expect(res.runs).toBe(0)
    expect(knex.calls).toHaveLength(0)
  })

  it("does nothing when the vendor has no runs at all", async () => {
    const knex = fakeKnex([], {})
    const res = await pruneStagedRuns({ knex, logger }, "wheelpros-tires", { keep: 3 })
    expect(res).toEqual({ runs: 0, feedRows: 0, stockRows: 0 })
    expect(knex.calls).toHaveLength(0)
  })
})

describe("resolveStagingRetention", () => {
  const cfgLogger = { warn: jest.fn() }
  beforeEach(() => jest.clearAllMocks())

  it("defaults to ENABLED with keepRuns=3 when the options block is absent", () => {
    // Deliberately the inverse of imageCheck: here the silently-disabled state
    // IS the bug being fixed, so a stale .medusa/server must not reintroduce it.
    expect(resolveStagingRetention(undefined, cfgLogger)).toEqual({ enabled: true, keepRuns: 3 })
  })

  it("honours an explicit disable", () => {
    expect(resolveStagingRetention({ enabled: false }, cfgLogger).enabled).toBe(false)
  })

  it("falls back to the default on a malformed keepRuns, with a warning", () => {
    expect(resolveStagingRetention({ keepRuns: NaN }, cfgLogger).keepRuns).toBe(3)
    expect(cfgLogger.warn).toHaveBeenCalled()
  })

  it("falls back to the default on a keepRuns below 1", () => {
    expect(resolveStagingRetention({ keepRuns: 0 }, cfgLogger).keepRuns).toBe(3)
  })

  it("accepts a valid keepRuns", () => {
    expect(resolveStagingRetention({ keepRuns: 5 }, cfgLogger).keepRuns).toBe(5)
  })
})
