import { ParsedRow, WheelNormalizedRecord } from "../types"
import { AtdPricingConfig, computeAtdRetailPrice } from "../atd/pricing"
import { atdStockByWarehouse, atdTotalQoh } from "../atd/availability"
import { parseBoltPattern, parseOptionalNumber } from "../../utils/parse-helpers"
import { atdBoltPatternRaw } from "./bolt-pattern"
import { computeAtdWheelGroupKey } from "./group-key"
import { atdWheelRawRowSchema } from "./schema"

const VENDOR_CODE = "atd-wheels"

/**
 * Parse a numeric spec, tolerating the signs and units ATD ships:
 * "+40", "-12", "73.00", "1518".
 */
const numOr = (v: string | undefined, fallback: number): number => {
  const cleaned = (v ?? "").replace(/[^0-9.+-]/g, "")
  const n = parseFloat(cleaned)
  return Number.isFinite(n) ? n : fallback
}

/**
 * WB-131 -- turn one flattened ATD row into the WheelNormalizedRecord the
 * pipeline consumes. The discriminated union means everything downstream
 * (grouping, variant axes, search document) already knows what to do with it.
 */
export function normalizeAtdWheelRow(
  row: ParsedRow,
  pricing: AtdPricingConfig
): WheelNormalizedRecord {
  const raw = row.raw
  atdWheelRawRowSchema.parse(raw)

  const availability = {
    local: numOr(raw.avail_local, 0),
    localplus: numOr(raw.avail_localplus, 0),
    nationwide: numOr(raw.avail_nationwide, 0),
  }

  const costUsd = numOr(raw.price_cost, 0)
  const mapUsd = numOr(raw.price_map, 0)

  // THE load-bearing line of this whole adapter. ATD's price.msrp is 0.00 on
  // every product and pipeline/stage.ts drops any row with msrpUsd <= 0 as
  // "invalid-price", so without this the ATD catalog imports as nothing.
  const msrpUsd = computeAtdRetailPrice({ costUsd, mapUsd }, pricing)

  // ATD splits multi-drilled patterns across boltpattern1..4; this collapses
  // them into the one raw string canonicalBoltPatterns can expand. See
  // bolt-pattern.ts for why the join format is not the obvious one.
  const boltPatternRaw = atdBoltPatternRaw(raw)
  const bolt = parseBoltPattern(boltPatternRaw)

  // atdfinish is a coarse six-value bucket that includes a literal
  // "More Colors" -- useless as a finish label, and WB-059 makes finish a
  // real variant axis. mfgfinish is always present and actually descriptive
  // ("Machined Face and Lip with Gloss Black Accents"), so it wins.
  const finish =
    (raw.spec_mfgfinish ?? "").trim() || (raw.spec_atdfinish ?? "").trim() || null

  const brand = (raw.brand ?? "").trim()
  const styleId = (raw.styleid ?? "").trim() || null
  const style = (raw.style ?? "").trim() || null

  return {
    productType: "wheel",
    partNumber: row.partNumber,
    vendorCode: VENDOR_CODE,
    title: (raw.description ?? "").trim() || row.partNumber,
    brand,
    imageUrl: (raw.image_url ?? "").trim() || null,
    // No InvOrderType equivalent in ATD; `discontinued` is the boolean the
    // pipeline's discontinue path already keys off.
    invOrderType: raw.discontinued === "true" ? "D" : "S",
    totalQoh: atdTotalQoh(availability),
    msrpUsd,
    mapUsd,
    // ATD publishes no feed date. Consequence: the pipeline's RunDate
    // "same feed = no-op" short-circuit cannot dedupe ATD runs -- every pull
    // looks new. Acceptable (the diff still no-ops when nothing changed);
    // recorded as a known gap in the plan.
    runDateVendor: new Date(),
    stockByWarehouse: atdStockByWarehouse(availability),
    groupKey: computeAtdWheelGroupKey({
      brand,
      styleId,
      style,
      partNumber: row.partNumber,
      boltPatternRaw,
    }),
    displayStyleNo: styleId,
    finish,
    diameterIn: numOr(raw.spec_wheeldiameter, 0),
    widthIn: numOr(raw.spec_wheelwidth, 0),
    boltCount: bolt?.boltCount ?? null,
    boltCircleIn: bolt?.boltCircleIn ?? null,
    boltPatternRaw,
    offsetMm: numOr(raw.spec_offset, 0),
    centerBoreMm: parseOptionalNumber(raw.spec_hubbore ?? ""),
    loadRatingLb: parseOptionalNumber(raw.spec_loadrating ?? ""),
    shippingWeightLb: parseOptionalNumber(raw.spec_shippingweight ?? ""),
    style,
  }
}
