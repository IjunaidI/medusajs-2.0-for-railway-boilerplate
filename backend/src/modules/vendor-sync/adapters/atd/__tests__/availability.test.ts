// WB-131 -- ATD reports inventory as five named buckets rather than the
// per-warehouse columns the WheelPros CSV carries, so this module is the
// seam between the two shapes.
//
// It also isolates one UNRESOLVED question with the vendor: is `nationwide`
// inclusive of `local` and `localplus`? The SDK describes it as "quantity of
// product at all distribution centers nationwide", which reads as inclusive
// but is never stated. Getting it wrong in the inclusive direction means
// overselling stock we do not have.
import { atdTotalQoh, atdStockByWarehouse, ATD_WAREHOUSES } from "../availability"

describe("atdTotalQoh", () => {
  it("never OVERCOUNTS, because nationwide may or may not include local", () => {
    // Under the INCLUSIVE reading the true total is 99; under the exclusive
    // reading it is 110. max() returns 99 -- exact under the first, merely
    // conservative under the second. Summing would return 110 and oversell
    // by 11 units if the inclusive reading is the right one.
    expect(atdTotalQoh({ local: 3, localplus: 8, nationwide: 99 })).toBe(99)
  })

  it("still counts local stock that exceeds the nationwide figure", () => {
    // If nationwide is somehow the smaller number, local + localplus is
    // demonstrably real stock and must not be thrown away.
    expect(atdTotalQoh({ local: 50, localplus: 60, nationwide: 40 })).toBe(110)
  })

  it("handles the common sandbox shape: nothing local, stock nationwide", () => {
    expect(atdTotalQoh({ local: 0, localplus: 0, nationwide: 28 })).toBe(28)
  })

  it("is 0 for an absent, empty or fully zero availability block", () => {
    expect(atdTotalQoh(undefined)).toBe(0)
    expect(atdTotalQoh({})).toBe(0)
    expect(atdTotalQoh({ local: 0, localplus: 0, nationwide: 0 })).toBe(0)
  })

  it("ignores onhand -- it is OUR stock, not ATD's, and needs prior coordination", () => {
    // Counting onhand would advertise inventory ATD cannot ship us.
    expect(atdTotalQoh({ local: 0, localplus: 0, nationwide: 0, onhand: 99 })).toBe(0)
  })

  it("ignores sthinventory, which is a shipping ELIGIBILITY flag, not extra stock", () => {
    expect(atdTotalQoh({ local: 0, localplus: 0, nationwide: 5, sthinventory: 500 })).toBe(5)
  })

  it("coerces junk to 0 rather than propagating NaN into a stock level", () => {
    // A NaN reaching apply() would write a broken inventory level.
    expect(atdTotalQoh({ local: NaN as any, nationwide: -5 as any })).toBe(0)
    expect(atdTotalQoh({ local: "12" as any, nationwide: 0 })).toBe(12)
    expect(atdTotalQoh({ nationwide: Infinity as any })).toBe(0)
  })

  it("floors fractional quantities -- you cannot sell half a wheel", () => {
    expect(atdTotalQoh({ nationwide: 7.9 as any })).toBe(7)
  })

  // Measured against the live sandbox 2026-08-24 over 399 sampled products.
  // Of the 90 with any local/localplus stock, 18 had nationwide LESS THAN
  // local + localplus -- which DISPROVES the simple "nationwide includes
  // everything" reading. The buckets are not nested subsets.
  describe("real sandbox counterexamples", () => {
    it("keeps localplus stock that nationwide does not account for", () => {
      // A101220: local 0, localplus 75, nationwide 25. Taking nationwide
      // alone would hide 75 real units at adjacent DCs.
      expect(atdTotalQoh({ local: 0, localplus: 75, nationwide: 25 })).toBe(75)
    })

    it("sells a product nationwide reports as ZERO but localplus does not", () => {
      // A176337: local 0, localplus 2, nationwide 0. The starkest case --
      // trusting nationwide would delist a product that is actually in stock.
      expect(atdTotalQoh({ local: 0, localplus: 2, nationwide: 0 })).toBe(2)
    })

    it("still refuses to sum, because summing may double-count", () => {
      // A101219: local 0, localplus 28, nationwide 24. The honest answer is
      // somewhere in 28..52 and ATD has not told us which. 28 is the floor we
      // can prove, so it is what we advertise.
      expect(atdTotalQoh({ local: 0, localplus: 28, nationwide: 24 })).toBe(28)
      expect(atdTotalQoh({ local: 0, localplus: 28, nationwide: 24 })).not.toBe(52)
    })
  })
})

describe("atdStockByWarehouse", () => {
  it("maps the three sellable buckets to stable synthetic warehouse keys", () => {
    expect(atdStockByWarehouse({ local: 3, localplus: 8, nationwide: 99 })).toEqual({
      ATD_LOCAL: 3,
      ATD_LOCALPLUS: 8,
      ATD_NATIONWIDE: 99,
    })
  })

  it("omits zero buckets, matching how the WheelPros adapter builds this map", () => {
    expect(atdStockByWarehouse({ local: 0, localplus: 0, nationwide: 28 })).toEqual({
      ATD_NATIONWIDE: 28,
    })
  })

  it("returns an empty map when there is no availability at all", () => {
    expect(atdStockByWarehouse(undefined)).toEqual({})
    expect(atdStockByWarehouse({})).toEqual({})
  })

  it("never includes onhand or sthinventory as a warehouse", () => {
    const out = atdStockByWarehouse({ nationwide: 1, onhand: 50, sthinventory: 50 })
    expect(Object.keys(out)).toEqual(["ATD_NATIONWIDE"])
  })

  it("uses keys that cannot collide with a WheelPros warehouse column", () => {
    // Both vendors' stock lands in the same per-warehouse tables, so an
    // ambiguous key would silently merge two vendors' inventory.
    for (const key of Object.values(ATD_WAREHOUSES)) {
      expect(key).toMatch(/^ATD_/)
    }
  })
})
