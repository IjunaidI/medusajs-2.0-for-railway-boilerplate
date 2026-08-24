// WB-131 -- ATD splits multi-drilled bolt patterns across separate keys
// (boltpattern1..4), while the rest of this codebase expects ONE raw string
// that canonicalBoltPatterns() can expand. Joining them is not obvious:
//
//   canonicalBoltPatterns("5X110/115")   -> ["5x110", "5x115"]   correct
//   canonicalBoltPatterns("5X110/5X115") -> ["5x110", "5x127"]   WRONG
//
// The second form reads "5X115"'s LUG COUNT as a circle (5in -> 127mm) and
// yields 5x127, which is a real bolt pattern (5x5"). So the wrong join does
// not fail loudly -- it silently invents a plausible pattern and corrupts
// fitment matching. Hence this module and these tests.
import { atdBoltPatternRaw } from "../bolt-pattern"
import { canonicalBoltPatterns } from "../../../search/bolt-pattern-canonical"

describe("atdBoltPatternRaw", () => {
  it("passes a single pattern through unchanged", () => {
    expect(atdBoltPatternRaw({ spec_boltpattern1: "5X110" })).toBe("5X110")
  })

  it("joins a dual pattern as circle-only after the slash", () => {
    expect(atdBoltPatternRaw({ spec_boltpattern1: "5X110", spec_boltpattern2: "5X115" })).toBe(
      "5X110/115"
    )
  })

  it("joins three and four patterns the same way", () => {
    expect(
      atdBoltPatternRaw({
        spec_boltpattern1: "5X110",
        spec_boltpattern2: "5X115",
        spec_boltpattern3: "5X120",
        spec_boltpattern4: "5X127",
      })
    ).toBe("5X110/115/120/127")
  })

  it("produces a string canonicalBoltPatterns expands CORRECTLY", () => {
    // The property that actually matters. Asserting against the real
    // canonicaliser, not a restatement of it.
    const raw = atdBoltPatternRaw({ spec_boltpattern1: "5X110", spec_boltpattern2: "5X115" })
    expect(canonicalBoltPatterns(raw)).toEqual(["5x110", "5x115"])
  })

  it("does NOT produce the naive join that silently invents 5x127", () => {
    const raw = atdBoltPatternRaw({ spec_boltpattern1: "5X110", spec_boltpattern2: "5X115" })
    expect(raw).not.toBe("5X110/5X115")
    expect(canonicalBoltPatterns(raw)).not.toContain("5x127")
  })

  it("keeps only the first pattern when lug counts DIFFER", () => {
    // The dual format cannot express two different lug counts -- everything
    // after the slash inherits the first pattern's count. Emitting
    // "5X110/139.7" for a 5-lug plus a 6-lug wheel would advertise a 5x139.7
    // fitment the wheel does not have. Not seen in the sampled data (0 of 55
    // multi-pattern wheels), but cheap to refuse.
    expect(
      atdBoltPatternRaw({ spec_boltpattern1: "5X114.3", spec_boltpattern2: "6X139.7" })
    ).toBe("5X114.3")
  })

  it("handles inch-form circles without mangling them", () => {
    expect(atdBoltPatternRaw({ spec_boltpattern1: "5X4.50", spec_boltpattern2: "5X4.75" })).toBe(
      "5X4.50/4.75"
    )
    // 4.75in is exactly 120.65mm, itself a standard PCD, so the canonicaliser
    // snaps to it rather than rounding to 120.7.
    expect(canonicalBoltPatterns("5X4.50/4.75")).toEqual(["5x114.3", "5x120.65"])
  })

  it("tolerates the spaced form the SDK documents", () => {
    // The guide's example is "4 x 112"; the live API sends "4X112".
    expect(atdBoltPatternRaw({ spec_boltpattern1: "4 x 112" })).toBe("4X112")
  })

  it("ignores blank, missing and junk entries", () => {
    expect(atdBoltPatternRaw({})).toBe("")
    expect(atdBoltPatternRaw({ spec_boltpattern1: "   " })).toBe("")
    expect(atdBoltPatternRaw({ spec_boltpattern1: "5X110", spec_boltpattern2: "" })).toBe("5X110")
    expect(atdBoltPatternRaw({ spec_boltpattern1: "5X110", spec_boltpattern2: "BLANK" })).toBe(
      "5X110"
    )
  })

  it("skips a gap rather than stopping at it", () => {
    // boltpattern2 absent but boltpattern3 present must not lose pattern 3.
    expect(
      atdBoltPatternRaw({ spec_boltpattern1: "5X110", spec_boltpattern3: "5X120" })
    ).toBe("5X110/120")
  })

  it("de-duplicates a repeated circle", () => {
    expect(
      atdBoltPatternRaw({ spec_boltpattern1: "5X110", spec_boltpattern2: "5X110" })
    ).toBe("5X110")
  })

  it("falls back to the raw first value when it cannot be parsed at all", () => {
    // Never silently blank a pattern we do not understand -- pass it through
    // so canonicalBoltPatterns and a human both get a chance at it.
    expect(atdBoltPatternRaw({ spec_boltpattern1: "MULTI" })).toBe("MULTI")
  })
})
