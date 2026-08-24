// WB-131 -- flattened ATD row -> TireNormalizedRecord. Fixture is a REAL
// sandbox product (01912.1, Michelin Primacy Tour A/S).
//
// The contrast with the WheelPros tire adapter is the point: WheelPros ships
// a free-text PartDescription that model-key.ts has to scrape a model out of
// with a confidence heuristic. ATD ships `style` as a clean field and every
// tire dimension pre-parsed, so there is no extraction step here.
import { normalizeAtdTireRow } from "../normalize"
import { canonicalTireSize, tireSizeLabel, classifyTireType } from "../../../pipeline/tire-facets"

const PRICING = { markupMultiplier: 1.4 }

const row = (over: Record<string, string> = {}) => ({
  partNumber: "01912.1",
  warehouseColumns: ["ATD_LOCAL", "ATD_LOCALPLUS", "ATD_NATIONWIDE"],
  raw: {
    atdproductnumber: "01912.1",
    mfgproductnumber: "1912",
    brand: "Michelin",
    style: "Primacy Tour A/S",
    styleid: "725247",
    productgroup: "passenger tires",
    description: "225/55R18 98V MIC PRIMACY TOUR A/S CPJ BW 55K",
    discontinued: "false",
    price_cost: "180.00",
    price_map: "0",
    price_msrp: "0",
    avail_local: "0",
    avail_localplus: "12",
    avail_nationwide: "40",
    ATD_LOCAL: "0",
    ATD_LOCALPLUS: "12",
    ATD_NATIONWIDE: "40",
    image_url: "https://images.atdonline.com/t.jpg",
    spec_size: "225/55R18",
    spec_tirewidth: "225",
    spec_aspectratio: "55",
    spec_rimdiameter: "18",
    spec_loadindex: "98",
    spec_speedrating: "V",
    spec_tireply: "SL",
    spec_radialbiasflag: "R",
    spec_sidewall: "BW",
    spec_seasonaldesignation: "All Season",
    ...over,
  },
})

describe("normalizeAtdTireRow", () => {
  it("produces a tire record keyed on the ATD product number", () => {
    const r = normalizeAtdTireRow(row() as any, PRICING)
    expect(r.productType).toBe("tire")
    expect(r.vendorCode).toBe("atd-tires")
    expect(r.partNumber).toBe("01912.1")
    expect(r.brand).toBe("Michelin")
  })

  it("keeps the dot in an ATD product number rather than truncating it", () => {
    // atdproductnumber may contain a period; "01912.1" and "01912" would be
    // two different SKUs.
    expect(normalizeAtdTireRow(row() as any, PRICING).partNumber).toBe("01912.1")
  })

  it("COMPUTES msrpUsd from cost -- otherwise stage.ts drops every ATD row", () => {
    const r = normalizeAtdTireRow(row() as any, PRICING)
    expect(r.msrpUsd).toBe(251.99)
    expect(r.msrpUsd).toBeGreaterThan(0)
  })

  it("respects map as a floor -- ~38% of ATD tires carry one", () => {
    const r = normalizeAtdTireRow(row({ price_map: "299.99" }) as any, PRICING)
    expect(r.mapUsd).toBe(299.99)
    expect(r.msrpUsd).toBe(299.99)
  })

  it("reads the model straight off `style` -- no scraping needed", () => {
    expect(normalizeAtdTireRow(row() as any, PRICING).model).toBe("Primacy Tour A/S")
  })

  it("parses every tire dimension from its own discrete field", () => {
    const r = normalizeAtdTireRow(row() as any, PRICING)
    expect(r.tireWidthMm).toBe(225)
    expect(r.aspectRatio).toBe(55)
    expect(r.rimDiameterIn).toBe(18)
    expect(r.loadIndex).toBe(98)
    expect(r.speedRating).toBe("V")
    expect(r.plyRating).toBe("SL")
    expect(r.constructionType).toBe("R")
    expect(r.sizeToken).toBe("225/55R18")
    expect(r.manufacturerPartNumber).toBe("1912")
  })

  it("handles a fractional rim diameter -- 22.5 is a real truck size", () => {
    expect(normalizeAtdTireRow(row({ spec_rimdiameter: "22.5" }) as any, PRICING).rimDiameterIn)
      .toBe(22.5)
  })

  it("uppercases the speed rating and construction flag", () => {
    const r = normalizeAtdTireRow(
      row({ spec_speedrating: "v", spec_radialbiasflag: "r" }) as any,
      PRICING
    )
    expect(r.speedRating).toBe("V")
    expect(r.constructionType).toBe("R")
  })

  it("nulls a missing dimension rather than emitting NaN or 0", () => {
    // 0 would read as a real measurement; null reads as unknown.
    const r = normalizeAtdTireRow(
      row({ spec_aspectratio: "", spec_loadindex: "", spec_speedrating: "" }) as any,
      PRICING
    )
    expect(r.aspectRatio).toBeNull()
    expect(r.loadIndex).toBeNull()
    expect(r.speedRating).toBeNull()
  })

  it("leaves tirePrefix null -- ATD never ships the P/LT prefix", () => {
    // ATD's size is "225/55R18", never "P225/55R18". Guessing a prefix would
    // feed classifyTireType a fact we do not have; it infers from width +
    // aspect instead, which ATD always supplies.
    expect(normalizeAtdTireRow(row() as any, PRICING).tirePrefix).toBeNull()
  })

  it("feeds the real tire facet helpers correctly", () => {
    // The property that matters: these are what build the variant axis and
    // the discovery facets, so assert against them rather than restating.
    const r = normalizeAtdTireRow(row() as any, PRICING)
    expect(canonicalTireSize(r)).toBe("225/55R18")
    expect(tireSizeLabel(r)).toBe("225/55R18 98V")
    expect(classifyTireType(r)).toBeTruthy()
  })

  it("groups every size of one brand+model into a single product", () => {
    const a = normalizeAtdTireRow(row() as any, PRICING)
    const b = normalizeAtdTireRow(
      row({ atdproductnumber: "01913.1", spec_size: "235/55R18" }) as any,
      PRICING
    )
    expect(a.groupKey).toBe(b.groupKey)
    expect(tireSizeLabel(a)).not.toBe(tireSizeLabel(b))
  })

  it("keeps different models of one brand apart", () => {
    const a = normalizeAtdTireRow(row() as any, PRICING)
    const b = normalizeAtdTireRow(row({ style: "Defender T+H" }) as any, PRICING)
    expect(a.groupKey).not.toBe(b.groupKey)
  })

  it("falls back to a per-SKU key when style is missing", () => {
    const r = normalizeAtdTireRow(row({ style: "" }) as any, PRICING)
    expect(r.model).toBeNull()
    expect(r.groupKey).toBe("sku:01912.1")
  })

  it("takes the stock reading that does not overcount", () => {
    // localplus 12 + nationwide 40: max(40, 12) = 40.
    const r = normalizeAtdTireRow(row() as any, PRICING)
    expect(r.totalQoh).toBe(40)
    expect(r.stockByWarehouse).toEqual({ ATD_LOCALPLUS: 12, ATD_NATIONWIDE: 40 })
  })

  it("marks a discontinued row for the pipeline's discontinue path", () => {
    expect(normalizeAtdTireRow(row({ discontinued: "true" }) as any, PRICING).invOrderType)
      .toBe("D")
  })

  it("throws without a brand or a size, so a junk feed fails loudly", () => {
    expect(() => normalizeAtdTireRow(row({ brand: "" }) as any, PRICING)).toThrow()
    expect(() => normalizeAtdTireRow(row({ spec_size: "" }) as any, PRICING)).toThrow()
  })
})
