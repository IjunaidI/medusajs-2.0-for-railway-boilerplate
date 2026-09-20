// WB-131 -- flattened ATD row -> WheelNormalizedRecord. The fixture is a REAL
// sandbox product (A172495, Maxxim 41MB Ferris) run through flattenAtdProduct,
// so the field names and value formats are the ones ATD actually sends.
import { computeAtdWheelGroupKey } from "../group-key"
import { normalizeAtdWheelRow } from "../normalize"

const PRICING = { markupMultiplier: 1.4 }

const row = (over: Record<string, string> = {}) => ({
  partNumber: "A172495",
  warehouseColumns: ["ATD_LOCAL", "ATD_LOCALPLUS", "ATD_NATIONWIDE"],
  raw: {
    atdproductnumber: "A172495",
    mfgproductnumber: "41MB-4S77T15405",
    brand: "Maxxim",
    style: "41MB Ferris",
    styleid: "43758",
    productgroup: "custom wheels",
    description: "41MB-4S77T15405 17X7 5X110 / 5X115 (+40) MAX 41MB Ferris (HB 73)",
    discontinued: "false",
    replaced: "false",
    price_cost: "203.3",
    price_map: "0",
    price_msrp: "0",
    avail_local: "0",
    avail_localplus: "0",
    avail_nationwide: "28",
    ATD_LOCAL: "0",
    ATD_LOCALPLUS: "0",
    ATD_NATIONWIDE: "28",
    image_url: "https://images.atdonline.com/a.jpg",
    spec_atdfinish: "Black",
    spec_mfgfinish: "Machined Face and Lip with Gloss Black Accents",
    spec_size: "17X7",
    spec_wheeldiameter: "17",
    spec_wheelwidth: "7",
    spec_boltpattern1: "5X110",
    spec_boltpattern2: "5X115",
    spec_hubbore: "73",
    spec_offset: "+40",
    spec_loadrating: "1518",
    spec_shippingweight: "22",
    ...over,
  },
})

// The bolt-pattern dimension was added AFTER a live apply proved styleid
// alone is too coarse: of 75 applied products the 28 with one bolt pattern
// were buyable and the 47 with more than one rendered "Out of stock" with no
// add-to-cart, because the PDP's Diameter x Width grid has no bolt-pattern
// dimension and defaulted to an empty cell.
describe("computeAtdWheelGroupKey", () => {
  const key = (o: Partial<Parameters<typeof computeAtdWheelGroupKey>[0]>) =>
    computeAtdWheelGroupKey({
      brand: "Maxxim", styleId: "43758", style: "41MB Ferris",
      partNumber: "A1", boltPatternRaw: "5X114.3", ...o,
    })

  it("groups sizes of one style+drilling into ONE product", () => {
    expect(key({ partNumber: "A1" })).toBe(key({ partNumber: "A2" }))
  })

  it("SPLITS a style that ATD sells in more than one bolt pattern", () => {
    // The whole reason this dimension exists.
    expect(key({ boltPatternRaw: "5X114.3" })).not.toBe(key({ boltPatternRaw: "5X100" }))
  })

  it("does NOT split on unit -- 5X4.50 and 5X114.3 are the same drilling", () => {
    // Keying on raw text would split one product in two purely on how the
    // vendor happened to write the pattern.
    expect(key({ boltPatternRaw: "5X4.50" })).toBe(key({ boltPatternRaw: "5X114.3" }))
  })

  it("is independent of the order ATD listed boltpattern1..4 in", () => {
    expect(key({ boltPatternRaw: "5X110/115" })).toBe(key({ boltPatternRaw: "5X115/110" }))
  })

  it("keeps a dual-drilled wheel apart from a single-drilled one", () => {
    expect(key({ boltPatternRaw: "5X110/115" })).not.toBe(key({ boltPatternRaw: "5X110" }))
  })

  it("keeps different styles of the same brand apart", () => {
    expect(key({ styleId: "1" })).not.toBe(key({ styleId: "2" }))
  })

  it("keeps the same styleid apart across brands", () => {
    // styleid is only unique WITHIN a brand as far as we know.
    expect(key({ brand: "Ultra" })).not.toBe(key({ brand: "Pacer" }))
  })

  it("falls back to a per-SKU key when styleid is missing", () => {
    const a = key({ styleId: null, partNumber: "A1" })
    const b = key({ styleId: "", partNumber: "A2" })
    expect(a).not.toBe(b)
    expect(a).toContain("a1")
  })

  it("isolates a row with no bolt pattern rather than merging on style alone", () => {
    expect(key({ boltPatternRaw: "", partNumber: "A9" })).toBe("sku:a9")
    expect(key({ boltPatternRaw: null, partNumber: "A9" })).toBe("sku:a9")
  })

  it("keeps an unparseable pattern as a dimension instead of dropping it", () => {
    const a = key({ boltPatternRaw: "MULTI" })
    const b = key({ boltPatternRaw: "SPECIAL" })
    expect(a).not.toBe(b)
    expect(a).not.toMatch(/^sku:/)
  })

  it("is case- and whitespace-insensitive", () => {
    expect(key({ brand: " maxxim ", styleId: "43758" }))
      .toBe(key({ brand: "MAXXIM", styleId: " 43758" }))
  })
})

describe("normalizeAtdWheelRow", () => {
  it("produces a wheel record keyed on the ATD product number", () => {
    const r = normalizeAtdWheelRow(row() as any, PRICING)
    expect(r.productType).toBe("wheel")
    expect(r.vendorCode).toBe("atd-wheels")
    expect(r.partNumber).toBe("A172495")
    expect(r.brand).toBe("Maxxim")
    expect(r.title).toContain("41MB Ferris")
  })

  it("COMPUTES msrpUsd from cost -- otherwise stage.ts drops every ATD row", () => {
    const r = normalizeAtdWheelRow(row() as any, PRICING)
    expect(r.msrpUsd).toBe(284.99)
    expect(r.msrpUsd).toBeGreaterThan(0)
  })

  it("does NOT read ATD's own msrp, which is always 0", () => {
    const r = normalizeAtdWheelRow(row({ price_msrp: "0" }) as any, PRICING)
    expect(r.msrpUsd).not.toBe(0)
  })

  it("carries ATD's map through as mapUsd and respects it as a floor", () => {
    const r = normalizeAtdWheelRow(row({ price_map: "389.99" }) as any, PRICING)
    expect(r.mapUsd).toBe(389.99)
    expect(r.msrpUsd).toBeGreaterThanOrEqual(389.99)
  })

  it("parses the dimensions the variant axes need", () => {
    const r = normalizeAtdWheelRow(row() as any, PRICING)
    expect(r.diameterIn).toBe(17)
    expect(r.widthIn).toBe(7)
    expect(r.offsetMm).toBe(40)
    expect(r.centerBoreMm).toBe(73)
    expect(r.loadRatingLb).toBe(1518)
    expect(r.shippingWeightLb).toBe(22)
  })

  it("handles a NEGATIVE offset, which is a real wheel spec", () => {
    expect(normalizeAtdWheelRow(row({ spec_offset: "-12" }) as any, PRICING).offsetMm).toBe(-12)
  })

  it("treats a missing offset as 0 rather than NaN", () => {
    expect(normalizeAtdWheelRow(row({ spec_offset: "" }) as any, PRICING).offsetMm).toBe(0)
  })

  it("prefers the descriptive mfgfinish over the coarse atdfinish", () => {
    // atdfinish is a six-value bucket including a literal "More Colors",
    // which is not a finish at all. mfgfinish is always present and real.
    expect(normalizeAtdWheelRow(row() as any, PRICING).finish).toBe(
      "Machined Face and Lip with Gloss Black Accents"
    )
  })

  it("falls back to atdfinish when mfgfinish is absent", () => {
    expect(normalizeAtdWheelRow(row({ spec_mfgfinish: "" }) as any, PRICING).finish).toBe("Black")
  })

  it("is null-finish rather than empty-string when neither exists", () => {
    expect(
      normalizeAtdWheelRow(row({ spec_mfgfinish: "", spec_atdfinish: "" }) as any, PRICING).finish
    ).toBeNull()
  })

  it("collapses multi-drilled patterns into one correctly-joined raw string", () => {
    const r = normalizeAtdWheelRow(row() as any, PRICING)
    expect(r.boltPatternRaw).toBe("5X110/115")
    expect(r.boltCount).toBe(5)
  })

  it("sums stock without overcounting nationwide", () => {
    const r = normalizeAtdWheelRow(row() as any, PRICING)
    expect(r.totalQoh).toBe(28)
    expect(r.stockByWarehouse).toEqual({ ATD_NATIONWIDE: 28 })
  })

  it("keeps localplus stock that nationwide under-reports", () => {
    const r = normalizeAtdWheelRow(
      row({ avail_local: "0", avail_localplus: "75", avail_nationwide: "25" }) as any,
      PRICING
    )
    expect(r.totalQoh).toBe(75)
  })

  it("marks a discontinued row so the pipeline's discontinue path sees it", () => {
    expect(normalizeAtdWheelRow(row() as any, PRICING).invOrderType).toBe("S")
    expect(
      normalizeAtdWheelRow(row({ discontinued: "true" }) as any, PRICING).invOrderType
    ).toBe("D")
  })

  it("uses the image url the flattener chose", () => {
    expect(normalizeAtdWheelRow(row() as any, PRICING).imageUrl).toBe(
      "https://images.atdonline.com/a.jpg"
    )
  })

  it("is null-image rather than empty-string, so the WB-115 gate fires", () => {
    // stageSkipReason tests `!normalized.imageUrl`, so "" would work too --
    // but null is what the WheelPros adapters emit and the contract says
    // `string | null`.
    expect(normalizeAtdWheelRow(row({ image_url: "" }) as any, PRICING).imageUrl).toBeNull()
  })

  it("groups two SKUs of one style together", () => {
    const a = normalizeAtdWheelRow(row() as any, PRICING)
    const b = normalizeAtdWheelRow(
      row({ atdproductnumber: "A172496", spec_wheelwidth: "8" }) as any,
      PRICING
    )
    expect(a.groupKey).toBe(b.groupKey)
  })

  it("throws on a row with no brand, so a junk feed fails loudly", () => {
    expect(() => normalizeAtdWheelRow(row({ brand: "" }) as any, PRICING)).toThrow()
  })

  it("throws when the variant axes are missing", () => {
    expect(() => normalizeAtdWheelRow(row({ spec_wheeldiameter: "" }) as any, PRICING)).toThrow()
    expect(() => normalizeAtdWheelRow(row({ spec_wheelwidth: "" }) as any, PRICING)).toThrow()
  })
})
