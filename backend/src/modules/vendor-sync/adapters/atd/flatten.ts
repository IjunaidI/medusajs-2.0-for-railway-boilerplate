import { ParsedRow } from "../types"
import { AtdProduct } from "./types"
import { ATD_WAREHOUSES, atdStockByWarehouse } from "./availability"

/**
 * Coerce any vendor value to the string `ParsedRow.raw` requires.
 *
 * Arrays are joined rather than stringified: `capsboltpattern` is the one
 * array-valued spec ATD returns, and `String(["5X110","5X115"])` would be
 * lossy in a way that only shows up as a broken facet much later.
 */
const s = (v: unknown): string => {
  if (v === null || v === undefined) return ""
  if (Array.isArray(v)) return v.map((x) => s(x)).filter(Boolean).join(",")
  if (typeof v === "boolean") return v ? "true" : "false"
  return String(v)
}

/**
 * Pull the first image URL for one size.
 *
 * Accepts BOTH `image` (what the live API returns, verified 2026-08-23) and
 * `images` (what the SDK's response table documents). Reading only one is a
 * trap in either direction: if ATD ever "fixes" the API to match its own
 * docs, a strict reader would silently return no image for every product,
 * and the WB-115 reachability gate would then drop the entire ATD catalog as
 * "no-image". Accepting both costs one line.
 */
function imageUrlForSize(p: AtdProduct, size: string): string {
  const entry: any = (p as any)?.images?.[size]
  const list = entry?.image ?? entry?.images
  if (!Array.isArray(list)) return ""
  const first = list[0]?.url
  return typeof first === "string" ? first.trim() : ""
}

/**
 * WB-131 -- flatten one ATD product into the flat `Record<string, string>`
 * that `ParsedRow.raw` already expects, so the ATD adapters plug into the
 * existing pipeline without widening the shared interface.
 *
 * Nested objects get stable prefixes (`price_`, `avail_`, `spec_`). The
 * prefixes are not cosmetic: ATD has a top-level `style` and could ship a
 * `style` productspec, and an unprefixed merge would let one silently
 * overwrite the other.
 *
 * Returns null when the product carries no `atdproductnumber`. That is the
 * only globally unique id ATD publishes -- `mfgproductnumber` repeats across
 * brands -- so a row without one cannot be keyed at all.
 */
export function flattenAtdProduct(p: AtdProduct): ParsedRow | null {
  const partNumber = s(p?.atdproductnumber).trim()
  if (!partNumber) return null

  const raw: Record<string, string> = {
    atdproductnumber: partNumber,
    mfgproductnumber: s(p.mfgproductnumber),
    brand: s(p.brand),
    brandid: s(p.brandid),
    style: s(p.style),
    styleid: s(p.styleid),
    productgroup: s(p.productgroup),
    description: s(p.description),
    discontinued: s(!!p.discontinued),
    replaced: s(!!p.replaced),
  }

  // Absent keys stay absent rather than becoming "0": stage.ts and
  // pricing.ts both branch on whether a cost exists at all, so a missing
  // price must not be indistinguishable from a zero one.
  for (const [k, v] of Object.entries(p.price ?? {})) raw[`price_${k}`] = s(v)
  for (const [k, v] of Object.entries(p.availability ?? {})) raw[`avail_${k}`] = s(v)
  for (const [k, v] of Object.entries(p.productspecs ?? {})) raw[`spec_${k}`] = s(v)

  const large = imageUrlForSize(p, "large")
  const small = imageUrlForSize(p, "small")
  const thumb = imageUrlForSize(p, "thumbnail")
  raw.image_large = large
  raw.image_small = small
  raw.image_thumbnail = thumb
  // Largest first -- 250x250 is already small for a PDP hero, so never
  // volunteer a 50x50 thumbnail when a 250x250 exists.
  raw.image_url = large || small || thumb

  const stock = atdStockByWarehouse(p.availability)
  const warehouseColumns: string[] = [
    ATD_WAREHOUSES.LOCAL,
    ATD_WAREHOUSES.LOCALPLUS,
    ATD_WAREHOUSES.NATIONWIDE,
  ]
  // Written as "0" rather than omitted: the pipeline reads these columns by
  // name off every row, and a missing key would read as undefined.
  for (const wh of warehouseColumns) raw[wh] = s(stock[wh] ?? 0)

  return { partNumber, raw, warehouseColumns }
}
