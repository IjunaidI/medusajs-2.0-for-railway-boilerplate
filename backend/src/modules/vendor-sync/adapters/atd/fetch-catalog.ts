import { AtdCatalogPage, AtdClient } from "./types"

/** ATD documents pagesize as capped at 1000; exceeding it is an error. */
export const ATD_MAX_PAGE_SIZE = 1000

const DEFAULT_PAGE_SIZE = 500

/**
 * Backstop against an unbounded request loop if ATD ever returns a nonsense
 * `totalpages`. The whole catalog for our location is ~69 pages at 500, so
 * 2000 is far above any real run while still being finite.
 */
const HARD_PAGE_CEILING = 2000

export interface FetchAtdCatalogOptions {
  client: AtdClient
  locationNumber: string
  productGroups: string[]
  pageSize?: number
  maxPages?: number
  onPage?: (page: number, totalPages: number, count: number) => void
}

const toPositiveInt = (v: unknown, fallback: number): number => {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback
}

/**
 * WB-131 -- page `POST /product/productcatalog` and hand each product to
 * `write` as one NDJSON line.
 *
 * NDJSON rather than a single JSON array because the existing pipeline
 * STREAMS the feed file (see adapters/csv-stream.ts) and the full ATD catalog
 * is ~34,000 products. Buffering that as one parsed array would undo the
 * streaming work WB-015 did for the CSV feeds.
 *
 * Paging is SEQUENTIAL. Appendix 3 tells integrators to make the cache-build
 * calls concurrently, but that advice is about the brands/styles fan-out,
 * where the work is independent. Here page N+1 cannot be requested until
 * page 1 reveals `totalpages`, our filtered pulls are single-digit page
 * counts, and ATD has not told us their rate limit (open question 4). Adding
 * concurrency now would buy little and risk being throttled.
 *
 * Errors PROPAGATE. A half-fetched feed that looked complete would read to
 * diff.ts as "the vendor discontinued everything from page 2 onward", which
 * would draft most of the catalog.
 */
export async function fetchAtdCatalog(
  opts: FetchAtdCatalogOptions,
  write: (line: string) => void
): Promise<{ pages: number; products: number }> {
  // A bad env value must not produce pagesize 0 -- that is what elicits
  // ATD's "java.lang.ArithmeticException: / by zero".
  const pageSize = Math.min(
    toPositiveInt(opts.pageSize, DEFAULT_PAGE_SIZE),
    ATD_MAX_PAGE_SIZE
  )
  const ceiling = Math.min(toPositiveInt(opts.maxPages, HARD_PAGE_CEILING), HARD_PAGE_CEILING)

  let pageNumber = 1
  let totalPages = 1
  let pages = 0
  let products = 0

  while (pageNumber <= totalPages && pages < ceiling) {
    const body: Record<string, unknown> = {
      locationnumber: opts.locationNumber,
      pagenumber: pageNumber,
      pagesize: pageSize,
    }
    // Omitted rather than sent empty: an empty array could read as "match
    // nothing" rather than "no filter", and we would not find out cheaply.
    if (opts.productGroups.length) body.productgroup = opts.productGroups

    const res = await opts.client.post<AtdCatalogPage>("product/productcatalog", body)
    pages++

    // An absent or nonsense totalpages must not become an infinite loop:
    // fall back to the page we just read, which ends the walk.
    const reported = Number(res?.totalpages)
    totalPages = Number.isFinite(reported) && reported > 0 ? Math.floor(reported) : pageNumber

    let onThisPage = 0
    for (const product of res?.products ?? []) {
      // No atdproductnumber means no key -- see flatten.ts. Writing it would
      // only push the same decision downstream.
      if (!String(product?.atdproductnumber ?? "").trim()) continue
      // JSON.stringify escapes embedded newlines, so one product is always
      // exactly one line.
      write(JSON.stringify(product))
      products++
      onThisPage++
    }

    opts.onPage?.(pageNumber, totalPages, onThisPage)
    pageNumber++
  }

  return { pages, products }
}
