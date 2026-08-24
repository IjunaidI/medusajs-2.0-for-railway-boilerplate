/**
 * WB-131 -- decide what a vendor adapter is constructed WITH.
 *
 * This exists because of a real bug. The service was written when every
 * vendor was a CSV over SFTP, so it resolved a feed FILE and handed the
 * adapter `{ csvPath }`. ATD is an API: there is no feed file, and what the
 * adapter actually needs is credentials from module options.
 *
 * The result was silent and confusing rather than a clean failure --
 * `resolveFeed()` found no ATD file, fell through to the BUNDLED SAMPLE FEED
 * (logging "USING BUNDLED SAMPLE FEED for atd-wheels"), and only then did
 * the adapter throw for missing credentials. A wheels feed that has nothing
 * to do with ATD was one `allowSample` flag away from being staged under
 * ATD's vendor code.
 *
 * It is a pure function so the wiring can be tested without a database --
 * the registry test missed this precisely because it constructed adapters
 * by hand and never went through the service.
 */

/** Module options for one vendor, as declared in medusa-config.js. */
export interface VendorOptions {
  enabled?: boolean
  /** CSV vendors. */
  feedPath?: string
  sftp?: unknown
  maxDeadRatio?: number
  /** API vendors -- presence of baseUrl is what marks a vendor as API-backed. */
  baseUrl?: string
  username?: string
  password?: string
  clientId?: string
  locationNumber?: string
  pageSize?: number
  maxPages?: number
  productGroups?: string[]
  pricing?: { markupMultiplier: number; roundTo?: number }
}

/**
 * A vendor is API-backed when its options carry a `baseUrl`.
 *
 * Deliberately a property of the CONFIG, not a hardcoded list of vendor
 * codes: a third API vendor should work by adding a config block, without
 * editing this file.
 */
export function isApiVendor(vendorOpts: VendorOptions | undefined): boolean {
  return !!vendorOpts?.baseUrl?.trim()
}

/**
 * What to pass as the adapter's constructor deps.
 *
 * - API vendor  -> the whole vendor options block (credentials, location,
 *                  paging, pricing).
 * - CSV vendor  -> `{ csvPath }` when a real file was resolved.
 * - otherwise   -> undefined, preserving the previous behaviour.
 */
export function adapterDepsFor(
  vendorOpts: VendorOptions | undefined,
  feed: { kind: string; csvPath?: string } | undefined
): unknown {
  if (isApiVendor(vendorOpts)) return vendorOpts
  if (feed?.kind === "file" && feed.csvPath) return { csvPath: feed.csvPath }
  return undefined
}
