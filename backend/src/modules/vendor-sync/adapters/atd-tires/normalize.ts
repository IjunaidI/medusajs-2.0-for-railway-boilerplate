import { ParsedRow, TireNormalizedRecord } from "../types"
import { AtdPricingConfig, computeAtdRetailPrice } from "../atd/pricing"
import { atdStockByWarehouse, atdTotalQoh } from "../atd/availability"
import { computeTireGroupKey } from "../wheelpros-tires/group-key"
import { atdTireRawRowSchema } from "./schema"

const VENDOR_CODE = "atd-tires"

const numOr = (v: string | undefined, fallback: number): number => {
  const n = parseFloat((v ?? "").replace(/[^0-9.+-]/g, ""))
  return Number.isFinite(n) ? n : fallback
}

const optNum = (v: string | undefined): number | null => {
  const n = numOr(v, NaN)
  return Number.isFinite(n) ? n : null
}

const optStr = (v: string | undefined): string | null => (v ?? "").trim() || null

/**
 * WB-131 -- turn one flattened ATD row into a TireNormalizedRecord.
 *
 * ATD's tire data is markedly cleaner than the WheelPros feed. WheelPros
 * ships a free-text PartDescription that `wheelpros-tires/model-key.ts` has
 * to scrape a model out of, with a confidence heuristic and a per-SKU
 * fallback when nothing survives. ATD gives discrete fields -- `style` is
 * already the model ("Primacy Tour A/S"), and tirewidth / aspectratio /
 * rimdiameter / loadindex / speedrating arrive parsed.
 *
 * So there is no extraction step here and no confidence question: if `style`
 * is present it IS the model. The per-SKU fallback still applies when it is
 * absent, so keyless rows never merge.
 */
export function normalizeAtdTireRow(
  row: ParsedRow,
  pricing: AtdPricingConfig
): TireNormalizedRecord {
  const raw = row.raw
  atdTireRawRowSchema.parse(raw)

  const availability = {
    local: numOr(raw.avail_local, 0),
    localplus: numOr(raw.avail_localplus, 0),
    nationwide: numOr(raw.avail_nationwide, 0),
  }

  const costUsd = numOr(raw.price_cost, 0)
  const mapUsd = numOr(raw.price_map, 0)

  // Same load-bearing line as the wheel adapter: ATD's price.msrp is 0.00 on
  // every product and stage.ts drops any row with msrpUsd <= 0. MAP is
  // populated on ~38% of tires (vs 0% of wheels) and acts as the floor.
  const msrpUsd = computeAtdRetailPrice({ costUsd, mapUsd }, pricing)

  const brand = (raw.brand ?? "").trim()
  // `style` is a clean field here, not something scraped out of prose.
  const model = optStr(raw.style)

  return {
    productType: "tire",
    partNumber: row.partNumber,
    vendorCode: VENDOR_CODE,
    title: (raw.description ?? "").trim() || row.partNumber,
    brand,
    imageUrl: (raw.image_url ?? "").trim() || null,
    invOrderType: raw.discontinued === "true" ? "D" : "S",
    totalQoh: atdTotalQoh(availability),
    msrpUsd,
    mapUsd,
    // ATD publishes no feed date -- see the wheel adapter for the
    // consequence for the RunDate short-circuit.
    runDateVendor: new Date(),
    stockByWarehouse: atdStockByWarehouse(availability),
    groupKey: computeTireGroupKey({
      brand,
      model,
      // No confidence heuristic needed: ATD's `style` is a real field, so
      // its presence IS the confidence signal.
      confident: !!model,
      partNumber: row.partNumber,
    }),
    model,
    manufacturerPartNumber: optStr(raw.mfgproductnumber),
    // ATD has no "division" concept; productgroup is the nearest thing and
    // is what distinguishes passenger from light-truck lines.
    division: optStr(raw.productgroup),
    tireWidthMm: optNum(raw.spec_tirewidth),
    aspectRatio: optNum(raw.spec_aspectratio),
    // "R" (radial) / "B" (bias) -- already a single letter, unlike the
    // WheelPros feed where it has to be pulled out of the size string.
    constructionType: optStr(raw.spec_radialbiasflag)?.toUpperCase() ?? null,
    rimDiameterIn: optNum(raw.spec_rimdiameter),
    loadIndex: optNum(raw.spec_loadindex),
    speedRating: optStr(raw.spec_speedrating)?.toUpperCase() ?? null,
    plyRating: optStr(raw.spec_tireply),
    // ATD's `size` carries no P/LT prefix (it ships "225/55R18", never
    // "P225/55R18"), so there is nothing to populate this with. Left null
    // rather than guessed -- classifyTireType falls back to inferring from
    // width + aspect, which ATD always supplies.
    tirePrefix: null,
    sizeToken: optStr(raw.spec_size),
  }
}
