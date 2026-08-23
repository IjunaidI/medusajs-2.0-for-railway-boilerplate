// WB-131. This module exists because of a hard gate in the pipeline:
// pipeline/stage.ts drops any row whose msrpUsd is not > 0, as
// "invalid-price". ATD's price.msrp is 0.00 on EVERY product -- measured on
// the live sandbox 2026-08-23 across 200 custom wheels + 199 passenger tires:
// cost 399/399 populated, msrp 0/399, retail 0/399, map 76/199 on tires and
// 0/200 on wheels.
//
// So without a computed price, plugging ATD into the pipeline produces a run
// that succeeds, logs no error, and imports exactly zero products. That is
// the failure mode these tests exist to make impossible.
import { computeAtdRetailPrice, DEFAULT_ATD_MARKUP } from "../pricing"
import { stageSkipReason } from "../../../pipeline/stage"

const cfg = { markupMultiplier: 1.4 }

describe("computeAtdRetailPrice", () => {
  it("marks cost up and rounds to a .99 retail-looking price", () => {
    // 203.30 * 1.4 = 284.62 -> 284.99
    expect(computeAtdRetailPrice({ costUsd: 203.3, mapUsd: 0 }, cfg)).toBe(284.99)
  })

  it("returns a POSITIVE price for any positive cost -- the whole point", () => {
    for (const costUsd of [0.01, 1, 9.99, 203.3, 890.71, 12345.67]) {
      expect(computeAtdRetailPrice({ costUsd, mapUsd: 0 }, cfg)).toBeGreaterThan(0)
    }
  })

  it("never prices BELOW map -- MAP is a contractual floor, not a suggestion", () => {
    // cost*markup = 140.00, but the manufacturer forbids advertising under 189.99
    expect(computeAtdRetailPrice({ costUsd: 100, mapUsd: 189.99 }, cfg)).toBe(189.99)
  })

  it("keeps the marked-up price when it already clears map", () => {
    expect(computeAtdRetailPrice({ costUsd: 200, mapUsd: 100 }, cfg)).toBe(279.99)
  })

  it("returns map EXACTLY, never rounded down to .99 beneath it", () => {
    // Rounding a $190.00 floor to $189.99 to look tidy would breach the
    // MAP agreement by a cent. The floor wins over the cosmetic rounding.
    expect(computeAtdRetailPrice({ costUsd: 10, mapUsd: 190.0 }, cfg)).toBe(190)
  })

  it("returns 0 for a non-positive or non-finite cost, so the row is DROPPED", () => {
    // A $0 price would sail through apply() and land a "From $0.00" card in
    // the storefront that a customer can actually add to a cart. Returning 0
    // hands the row to stage.ts's invalid-price gate, which is the correct
    // outcome: no price, no product.
    for (const costUsd of [0, -1, NaN, Infinity, -Infinity]) {
      expect(computeAtdRetailPrice({ costUsd, mapUsd: 0 }, cfg)).toBe(0)
    }
  })

  it("DROPS the row when cost is unknown even if map exists -- no cost, no margin", () => {
    // Tempting to fall back to map here, since it is a real number and would
    // rescue the row. Wrong: MAP is a floor on what we may ADVERTISE, not a
    // cost basis. Pricing at map with no known cost could sell at a loss, and
    // silently. Better to drop the row and have it show up as invalid-price.
    expect(computeAtdRetailPrice({ costUsd: 0, mapUsd: 149.99 }, cfg)).toBe(0)
  })

  it("treats a malformed markup as the default rather than producing $0", () => {
    // A bad env value must not silently empty the ATD catalog. Falling back
    // to the default keeps the row; falling through to 0 would delete it.
    for (const bad of [NaN, 0, -1, undefined as any, "1.4" as any]) {
      const out = computeAtdRetailPrice({ costUsd: 100, mapUsd: 0 }, { markupMultiplier: bad })
      expect(out).toBe(
        computeAtdRetailPrice({ costUsd: 100, mapUsd: 0 }, {
          markupMultiplier: DEFAULT_ATD_MARKUP,
        })
      )
      expect(out).toBeGreaterThan(0)
    }
  })

  it("ignores a malformed map rather than letting it zero the price", () => {
    for (const bad of [NaN, -5, Infinity, undefined as any]) {
      expect(computeAtdRetailPrice({ costUsd: 203.3, mapUsd: bad }, cfg)).toBe(284.99)
    }
  })

  it("rounds to whole dollars when roundTo is 1", () => {
    expect(
      computeAtdRetailPrice({ costUsd: 203.3, mapUsd: 0 }, { markupMultiplier: 1.4, roundTo: 1 })
    ).toBe(285)
  })

  it("lands a cent under the target when the markup is an exact dollar amount", () => {
    // 100 * 2 = 200.00 exactly -> 199.99. Deliberate: .99 pricing is the
    // house style and one cent of margin is not worth a special case.
    expect(computeAtdRetailPrice({ costUsd: 100, mapUsd: 0 }, { markupMultiplier: 2 })).toBe(199.99)
  })

  it("returns at most 2 decimal places -- Medusa prices are DOLLARS, not cents", () => {
    // The catalog convention is dollars in Medusa, integer cents in
    // Meilisearch. A float with 3+ places here would survive into
    // prices.amount and then disagree with the indexed price.
    for (const costUsd of [33.33, 19.999, 7.777, 1234.5678]) {
      const out = computeAtdRetailPrice({ costUsd, mapUsd: 0 }, cfg)
      expect(Number(out.toFixed(2))).toBe(out)
    }
  })

  it("scales monotonically with cost -- a dearer wheel is never cheaper", () => {
    let prev = 0
    for (const costUsd of [10, 50, 100, 500, 1000]) {
      const out = computeAtdRetailPrice({ costUsd, mapUsd: 0 }, cfg)
      expect(out).toBeGreaterThan(prev)
      prev = out
    }
  })

  it("prices the real sandbox wheel we sampled", () => {
    // Maxxim 41MB Ferris, atdproductnumber A172495: cost 203.30, map absent.
    expect(computeAtdRetailPrice({ costUsd: 203.3, mapUsd: 0 }, cfg)).toBe(284.99)
  })
})

// The claim this whole module rests on is that its output clears the REAL
// staging gate. Asserting that against the actual stageSkipReason -- not a
// restatement of it -- is what makes the claim checkable.
describe("computeAtdRetailPrice vs the real staging gate", () => {
  const IMAGE = "https://images.atdonline.com/a.jpg"

  it("lets a priced ATD row through stageSkipReason", () => {
    const msrpUsd = computeAtdRetailPrice({ costUsd: 203.3, mapUsd: 0 }, cfg)
    expect(stageSkipReason({ imageUrl: IMAGE, msrpUsd })).toBeNull()
  })

  it("proves the raw ATD msrp would have been DROPPED -- the bug this prevents", () => {
    // price.msrp straight off the wire is 0.00 on every ATD product.
    expect(stageSkipReason({ imageUrl: IMAGE, msrpUsd: 0 })).toBe("invalid-price")
  })

  it("still drops a costless row, by design", () => {
    const msrpUsd = computeAtdRetailPrice({ costUsd: 0, mapUsd: 149.99 }, cfg)
    expect(stageSkipReason({ imageUrl: IMAGE, msrpUsd })).toBe("invalid-price")
  })

  it("does not rescue a row that fails an EARLIER gate", () => {
    // Pricing runs after the image gates; a priced row with a dead image is
    // still dropped, and for the image reason, not the price one.
    const msrpUsd = computeAtdRetailPrice({ costUsd: 203.3, mapUsd: 0 }, cfg)
    expect(stageSkipReason({ imageUrl: "", msrpUsd })).toBe("no-image")
    expect(stageSkipReason({ imageUrl: IMAGE, msrpUsd }, false)).toBe("image-unreachable")
  })
})
