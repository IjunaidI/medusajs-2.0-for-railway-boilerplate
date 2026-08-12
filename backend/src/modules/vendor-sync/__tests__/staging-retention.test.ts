import { resolveRetention } from "../pipeline/staging-retention"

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
