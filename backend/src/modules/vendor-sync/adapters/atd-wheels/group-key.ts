/**
 * WB-131 -- ATD wheel grouping.
 *
 * Multiple rows that share a group key collapse into ONE Medusa product with
 * N variants. WheelPros groups on Brand + DisplayStyleNo (+ Finish, until
 * WB-059 dropped finish so colours collapse into one product).
 *
 * ATD's equivalent of DisplayStyleNo is `styleid`: a stable numeric id, which
 * is strictly better than the free-text style name -- the SDK itself notes
 * that searching by style NAME returns fuzzy matches while styleid returns
 * exact ones.
 *
 * Finish is deliberately NOT in the key, matching WB-059.
 */
export function computeAtdWheelGroupKey(o: {
  brand: string
  styleId: string | null
  style: string | null
  partNumber: string
}): string {
  const brand = (o.brand ?? "").trim().toLowerCase()
  const styleId = (o.styleId ?? "").trim().toLowerCase()

  // No styleid means we cannot PROVE two rows belong together. Give the row
  // its own group rather than merging unrelated wheels that happen to share
  // a brand -- the same fallback the WheelPros key uses for an empty
  // DisplayStyleNo.
  if (!styleId) return `sku:${(o.partNumber ?? "").trim().toLowerCase()}`

  return `${brand}|${styleId}`
}
