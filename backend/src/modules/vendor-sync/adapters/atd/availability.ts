import { AtdProduct } from "./types"

/**
 * WB-131 -- synthetic warehouse keys for ATD's inventory buckets.
 *
 * ATD reports five named buckets, not per-warehouse columns like the
 * WheelPros CSV. Both vendors' stock lands in the same per-warehouse tables,
 * so these are prefixed to make a collision with a WheelPros warehouse
 * column impossible -- an ambiguous key would silently merge two vendors'
 * inventory into one level.
 */
export const ATD_WAREHOUSES = {
  LOCAL: "ATD_LOCAL",
  LOCALPLUS: "ATD_LOCALPLUS",
  NATIONWIDE: "ATD_NATIONWIDE",
} as const

type Availability = AtdProduct["availability"]

/**
 * Coerce a vendor quantity to a usable integer. Anything non-finite,
 * negative or unparseable becomes 0 rather than propagating NaN into an
 * inventory level, where it would write a broken stock row.
 */
const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/**
 * WB-131 -- OPEN QUESTION with ATD (question 11 in
 * docs/reference/atd-questions-for-vendor.md): is `nationwide` inclusive of
 * `local` and `localplus`?
 *
 * The SDK describes it as "quantity of product at all distribution centers
 * nationwide", which reads as inclusive but never says so.
 *
 * MEASURED 2026-08-24 over 399 sampled sandbox products: of the 90 carrying
 * any local/localplus stock, 18 had `nationwide` LESS THAN local + localplus.
 * That DISPROVES the simple inclusive reading -- if nationwide covered all
 * DCs it could never be the smaller number. The starkest case is A176337
 * (localplus 2, nationwide 0): real stock at an adjacent DC that nationwide
 * reports as nothing.
 *
 * So the buckets are neither nested subsets nor safely additive, and for
 * A101219 (localplus 28, nationwide 24) the true total is somewhere in
 * 28..52 without ATD telling us where.
 *
 * `max(nationwide, local + localplus)` takes the largest quantity we can
 * actually PROVE exists: it never invents stock by summing overlapping
 * buckets, and never hides stock by trusting nationwide alone. Undercounting
 * costs a sale; overcounting costs a cancelled customer order.
 *
 * Change THIS FUNCTION once ATD answers -- nothing else encodes the
 * assumption.
 *
 * `onhand` is deliberately excluded: it is the DEALER's own stock, requires
 * prior coordination with ATD, and is not inventory ATD can ship us.
 * `sthinventory` is excluded too -- it is a ship-to-home ELIGIBILITY figure,
 * not additional stock.
 */
export function atdTotalQoh(a: Availability): number {
  if (!a) return 0
  return Math.max(num(a.nationwide), num(a.local) + num(a.localplus))
}

/**
 * Build the per-warehouse stock map the pipeline expects. Zero buckets are
 * omitted rather than written as 0, matching how the WheelPros adapter
 * builds this map.
 */
export function atdStockByWarehouse(a: Availability): Record<string, number> {
  const out: Record<string, number> = {}
  if (!a) return out

  const local = num(a.local)
  const localplus = num(a.localplus)
  const nationwide = num(a.nationwide)

  if (local > 0) out[ATD_WAREHOUSES.LOCAL] = local
  if (localplus > 0) out[ATD_WAREHOUSES.LOCALPLUS] = localplus
  if (nationwide > 0) out[ATD_WAREHOUSES.NATIONWIDE] = nationwide

  return out
}
