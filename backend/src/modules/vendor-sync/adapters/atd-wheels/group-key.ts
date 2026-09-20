import { canonicalBoltPatterns } from "../../search/bolt-pattern-canonical"

/**
 * WB-131 -- ATD wheel grouping.
 *
 * Multiple rows sharing a group key collapse into ONE Medusa product with N
 * variants. WheelPros groups on Brand + DisplayStyleNo (finish dropped by
 * WB-059 so colours collapse into one product), and ATD's equivalent of
 * DisplayStyleNo is `styleid` -- a stable numeric id, better than the
 * free-text style name, which the SDK itself notes matches only fuzzily.
 *
 * BUT styleid alone is TOO COARSE, and that was measured on production data
 * rather than reasoned about. ATD's styleid spans BOLT PATTERNS: one Konig
 * 47BZ Hypergram styleid covers 5x100, 5x114.3 and more, where a WheelPros
 * DisplayStyleNo covers exactly one drilling. Grouping on styleid alone
 * therefore merged wheels that are not mutually substitutable, and the PDP's
 * Diameter x Width grid -- which has no bolt-pattern dimension -- defaulted
 * to a cell with no variant behind it. The live result was stark: of 75
 * applied products, the 28 with a single bolt pattern were buyable and the
 * 47 with more than one rendered "Out of stock" with no add-to-cart, despite
 * holding real inventory.
 *
 * So bolt pattern is part of the key. This produces more, smaller products
 * whose variants are genuinely interchangeable -- the same shape WheelPros
 * products already have.
 *
 * The key uses the CANONICAL pattern, not the raw string. ATD ships the same
 * drilling in either unit ("5X4.50" and "5X114.3" are one pattern), so
 * keying on raw text would split one product in two purely on how the vendor
 * happened to write it.
 *
 * Finish is still NOT in the key, matching WB-059.
 */
export function computeAtdWheelGroupKey(o: {
  brand: string
  styleId: string | null
  style: string | null
  partNumber: string
  boltPatternRaw: string | null
}): string {
  const brand = (o.brand ?? "").trim().toLowerCase()
  const styleId = (o.styleId ?? "").trim().toLowerCase()
  const sku = (o.partNumber ?? "").trim().toLowerCase()

  // No styleid means we cannot PROVE two rows belong together. Give the row
  // its own group rather than merging unrelated wheels that share a brand --
  // the same fallback the WheelPros key uses for an empty DisplayStyleNo.
  if (!styleId) return `sku:${sku}`

  const raw = (o.boltPatternRaw ?? "").trim()
  const canonical = raw ? canonicalBoltPatterns(raw) : []

  // A dual-drilled wheel yields several canonical entries; they are sorted so
  // the key does not depend on the order ATD listed boltpattern1..4 in.
  const bolt = canonical.length
    ? [...canonical].sort().join(",")
    : // Unparseable but present: fall back to the normalised raw text rather
      // than dropping the dimension, which would re-merge the very products
      // this key exists to separate.
      raw.toUpperCase().replace(/\s+/g, "")

  // No bolt pattern at all -- cannot prove substitutability, so isolate it.
  if (!bolt) return `sku:${sku}`

  return `${brand}|${styleId}|${bolt}`
}
