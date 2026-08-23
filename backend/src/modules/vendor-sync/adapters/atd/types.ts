/**
 * WB-131 -- shapes returned by the ATDConnect REST API (SDK v3.6).
 *
 * Everything is optional because ATD omits keys rather than nulling them:
 * `map` and `msrp` are simply absent when the manufacturer never supplied
 * them, so "key missing" must never be read as "the value is zero".
 *
 * Reference: docs/reference/atd-connect-api.md
 */

/** One product as returned by POST /product/productcatalog. */
export interface AtdProduct {
  /** The ONLY globally unique product id. Alphanumeric, may contain '.'. */
  atdproductnumber: string
  /** Manufacturer part number -- NOT unique across brands. Never key on it. */
  mfgproductnumber?: string
  brand?: string
  brandid?: string
  style?: string
  /** Stable numeric style id. Beats `style` for grouping -- exact, not fuzzy. */
  styleid?: string
  productgroup?: string
  description?: string
  discontinued?: boolean
  replaced?: boolean
  price?: {
    retail?: number
    /** Federal excise tax. */
    fet?: number
    /** Minimum advertised price -- a contractual FLOOR, not a sell price. */
    map?: number
    msrp?: number
    /** Our wholesale cost. Measured as the only reliably populated field. */
    cost?: number
    discountpct?: number
  }
  availability?: {
    local?: number
    localplus?: number
    nationwide?: number
    /** The DEALER's own stock. Requires prior coordination with ATD. */
    onhand?: number
    sthinventory?: number
  }
  /**
   * NOTE: the inner key is `image` (SINGULAR), not `images` as the SDK's
   * response table claims. Verified against the live sandbox 2026-08-23.
   * There can be several images per size.
   */
  images?: Record<string, { image?: Array<{ id?: number; url?: string }> }>
  /**
   * Free-form spec bag; the key set varies by product group. Values are
   * strings except `capsboltpattern`, the one array-valued spec.
   */
  productspecs?: Record<string, string | string[]>
  rebates?: unknown[]
  privatebrand?: boolean
  preferredbrand?: boolean
  flaggedbrand?: boolean
  valuebuysproduct?: boolean
  discountflag?: string
  pricewithvendordiscount?: number
}

/** One page of POST /product/productcatalog. */
export interface AtdCatalogPage {
  locationnumber?: string
  products?: AtdProduct[]
  page?: number
  totalpages?: number
}

export interface AtdClientConfig {
  /** e.g. https://testws.atdconnect.com/rs/3_6/ -- trailing slash optional. */
  baseUrl: string
  username: string
  password: string
  /** A SEPARATE secret from the password, sent as its own header. */
  clientId: string
  timeoutMs?: number
}

export interface AtdClient {
  post<T>(path: string, body: unknown): Promise<T>
}

/**
 * Config for BOTH ATD adapters. Lives here rather than in either adapter so
 * neither has to import it from its sibling.
 */
export interface AtdAdapterDeps extends AtdClientConfig {
  /** Scopes visibility, COST and INVENTORY. Required on nearly every call. */
  locationNumber: string
  pageSize?: number
  maxPages?: number
  productGroups?: string[]
  pricing?: { markupMultiplier: number; roundTo?: number }
}
