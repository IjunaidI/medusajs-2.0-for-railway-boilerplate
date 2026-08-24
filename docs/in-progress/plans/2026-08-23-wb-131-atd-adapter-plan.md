# ATD Vendor-Sync Adapter Implementation Plan (WB-131)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add American Tire Distributors as a second inventory vendor by building two new `VendorAdapter` implementations (`atd-wheels`, `atd-tires`) that pull from the ATDConnect REST API, so ATD products flow through the existing stage → diff → apply pipeline exactly like WheelPros CSV products do.

**Architecture:** The existing `VendorAdapter` interface is **file-oriented** — `fetch()` produces a file and returns a descriptor, `parse()` streams rows out of that file. Rather than change the interface, the ATD `fetch()` pages the API and writes the results as **NDJSON** (one product per line) to the same archive location WheelPros writes CSV to. `parse()` streams that NDJSON back and flattens each product into the flat `Record<string, string>` that `ParsedRow.raw` already expects. Everything downstream — archiving, replay, staging, diffing, applying, retention, the image gate — works unchanged.

**Tech Stack:** TypeScript, Node 22 global `fetch` (no new dependency), Jest (`@swc/jest`), Zod for row validation (already used by the WheelPros adapters).

> **STATUS 2026-08-24 — Tasks 1-9 COMPLETE and committed. Task 10 (live dry run)
> is BLOCKED pending a decision: `backend/.env` points at the PRODUCTION database
> (`trolley.proxy.rlwy.net`), and a dry run writes ~1,500 rows to
> `vendor_feed_staging` plus a run record — the append-only tables WB-129 found had
> grown to 17.6 GB. A zero-write end-to-end verification ran instead; results in
> section "Verification without a database" below.**

**Spec:** [`docs/reference/atd-connect-api.md`](../../reference/atd-connect-api.md) — the distilled API reference, including §20 (live sandbox measurements). Backlog item: **WB-131** in [`docs/future/BACKLOG.md`](../../future/BACKLOG.md).

---

## Global Constraints

- **`msrpUsd` MUST be > 0 or the row is silently dropped.** [`pipeline/stage.ts:89`](../../../backend/src/modules/vendor-sync/pipeline/stage.ts) — `if (!(normalized.msrpUsd > 0)) return "invalid-price"`. ATD's `price.msrp` is `0.00` on **every** product (measured: 0/399). Without Task 2 the adapter imports **nothing** while reporting success.
- **Prices are dollars in Medusa, integer cents in Meilisearch.** `msrpUsd` is written straight to `prices.amount` in major units. Do not convert.
- **`atdproductnumber` is the vendor SKU.** It is the only globally unique id. `mfgproductnumber` is NOT unique across brands.
- **Never name a `.env.template` value that is a real secret.** Template gets commented placeholders only; real values live in `backend/.env` (gitignored).
- **Path aliases:** `tsconfig.json` sets `paths: { "*": ["./src/*"] }`. Import as `modules/vendor-sync/...`, never `@/`.
- **No `wb-` prefix** on any identifier.
- **Tests run via `pnpm test:sync`** (`jest --passWithNoTests src/modules/vendor-sync`). Test files are `*.test.ts` under `__tests__/`.
- **Vendor codes:** `atd-wheels` and `atd-tires` (mirroring `wheelpros-wheels` / `wheelpros-tires`).
- **Sandbox base URL:** `https://testws.atdconnect.com/rs/3_6/`. Credentials are in `backend/.env` as `VENDOR_ATD_USERNAME` / `VENDOR_ATD_PASSWORD` / `VENDOR_ATD_CLIENT_ID` / `VENDOR_ATD_LOCATION_NUMBER` (`1208146`).

---

## File Structure

```
backend/src/modules/vendor-sync/adapters/
├── atd/                          ← shared by both ATD adapters
│   ├── client.ts                 — HTTP: auth headers, error normalization, timeout
│   ├── pricing.ts                — computeAtdRetailPrice (THE GATE UNBLOCKER)
│   ├── availability.ts           — atdTotalQoh + stockByWarehouse mapping
│   ├── fetch-catalog.ts          — paginate productcatalog → NDJSON file
│   ├── parse.ts                  — stream NDJSON → flat ParsedRow
│   ├── flatten.ts                — one ATD product → Record<string,string>
│   └── types.ts                  — AtdProduct, AtdClientConfig, AtdCatalogPage
├── atd-wheels/
│   ├── index.ts                  — AtdWheelAdapter (implements VendorAdapter)
│   ├── normalize.ts              — ParsedRow → WheelNormalizedRecord
│   ├── group-key.ts              — Brand + style + finish grouping
│   └── schema.ts                 — Zod guard on required raw fields
└── atd-tires/
    ├── index.ts                  — AtdTireAdapter
    ├── normalize.ts              — ParsedRow → TireNormalizedRecord
    └── schema.ts
```

Modified: `adapters/registry.ts`, `backend/medusa-config.js`, `backend/.env.template`.

**Why `atd/` is shared and `atd-wheels/` / `atd-tires/` are not:** ATD is one API but two `NormalizedRecord` shapes with different grouping rules. The transport, pricing and pagination are identical; only normalization differs. This mirrors how `wheelpros-wheels` and `wheelpros-tires` share `utils/parse-helpers.ts`.

---

## Open ambiguity this plan resolves conservatively

**Is `availability.nationwide` inclusive of `local` + `localplus`?** The guide says *"Quantity of product at all distribution centers nationwide"*, which reads as inclusive, but never states it. Summing all three would **overcount and risk overselling** if it is inclusive.

Task 3 resolves this as `max(nationwide, local + localplus)`, which is never an overcount under **either** interpretation, and isolates the decision in one tested function so it can be changed in one place once ATD answers. This is added to the vendor question list in Task 8.

---

### Task 1: ATD HTTP client

**Files:**
- Create: `backend/src/modules/vendor-sync/adapters/atd/types.ts`
- Create: `backend/src/modules/vendor-sync/adapters/atd/client.ts`
- Test: `backend/src/modules/vendor-sync/adapters/atd/__tests__/client.test.ts`

**Interfaces:**
- Consumes: nothing (first task).
- Produces:
  - `interface AtdClientConfig { baseUrl: string; username: string; password: string; clientId: string; timeoutMs?: number }`
  - `interface AtdClient { post<T>(path: string, body: unknown): Promise<T> }`
  - `function createAtdClient(config: AtdClientConfig, fetchImpl?: typeof fetch): AtdClient`
  - `class AtdApiError extends Error { readonly status: number; readonly vendorMessage: string }`
  - `function extractAtdErrorMessage(status: number, payload: unknown): string`

- [ ] **Step 1: Write the failing test**

Create `backend/src/modules/vendor-sync/adapters/atd/__tests__/client.test.ts`:

```ts
import { createAtdClient, extractAtdErrorMessage, AtdApiError } from "../client"

const CONFIG = {
  baseUrl: "https://testws.atdconnect.com/rs/3_6/",
  username: "u",
  password: "p",
  clientId: "CID",
}

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
  text: async () => JSON.stringify(body),
})

describe("createAtdClient", () => {
  it("sends Basic auth, the clientId header and the documented Accept headers", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(okResponse({ ok: 1 }))
    const client = createAtdClient(CONFIG, fetchImpl as any)

    await client.post("product/productcatalog", { pagenumber: 1 })

    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe("https://testws.atdconnect.com/rs/3_6/product/productcatalog")
    expect(init.method).toBe("POST")
    // ATD is HTTP Basic -- base64("u:p")
    expect(init.headers.Authorization).toBe(
      "Basic " + Buffer.from("u:p").toString("base64")
    )
    // clientId is a SEPARATE secret from the password; omitting it fails
    // identically to a wrong password, so it must always be present.
    expect(init.headers.clientId).toBe("CID")
    expect(init.headers["Content-Type"]).toBe("application/json")
    expect(init.headers.Accept).toBe("application/json")
    expect(init.headers["Accept-Language"]).toBe("en-US")
    expect(JSON.parse(init.body)).toEqual({ pagenumber: 1 })
  })

  it("joins baseUrl and path without doubling or dropping the slash", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(okResponse({}))
    // .env carries a TRAILING slash; a leading slash on the path is also plausible.
    for (const [base, path] of [
      ["https://x/rs/3_6/", "product/a"],
      ["https://x/rs/3_6", "product/a"],
      ["https://x/rs/3_6/", "/product/a"],
    ]) {
      await createAtdClient({ ...CONFIG, baseUrl: base }, fetchImpl as any).post(path, {})
    }
    for (const call of fetchImpl.mock.calls) {
      expect(call[0]).toBe("https://x/rs/3_6/product/a")
    }
  })

  it("throws AtdApiError carrying the vendor message on the {error,message} shape", async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: "401", message: "Unable to authenticate User's Credentials" }),
      text: async () => "",
    })
    const client = createAtdClient(CONFIG, fetchImpl as any)

    await expect(client.post("product/productcatalog", {})).rejects.toThrow(AtdApiError)
    await expect(client.post("product/productcatalog", {})).rejects.toThrow(
      /Unable to authenticate/
    )
  })

  it("also handles the OTHER documented error shape, {errorMessage}", async () => {
    // ATD is inconsistent: some failures use {error,message}, some {errorMessage}.
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ errorMessage: "Please enter a valid location" }),
      text: async () => "",
    })
    const client = createAtdClient(CONFIG, fetchImpl as any)
    await expect(client.post("location/location-by-criteria", {})).rejects.toThrow(
      /valid location/
    )
  })

  it("never lets a credential reach the error message", async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ message: "denied" }),
      text: async () => "",
    })
    const client = createAtdClient(CONFIG, fetchImpl as any)
    const err = await client.post("product/x", {}).catch((e) => e)
    expect(String(err.message)).not.toContain("p")
    expect(String(err.stack ?? "")).not.toContain(
      Buffer.from("u:p").toString("base64")
    )
  })
})

describe("extractAtdErrorMessage", () => {
  it("prefers message, falls back to errorMessage, then to a generic", () => {
    expect(extractAtdErrorMessage(401, { message: "a" })).toBe("a")
    expect(extractAtdErrorMessage(400, { errorMessage: "b" })).toBe("b")
    expect(extractAtdErrorMessage(500, null)).toBe("ATD returned HTTP 500")
    expect(extractAtdErrorMessage(500, "raw text")).toBe("raw text")
  })

  it("surfaces the raw stack leak ATD emits on bad pagination", () => {
    // Real observed body. It must not be swallowed into a generic message --
    // it is the only signal that pagination arguments were wrong.
    const payload = { errorMessage: "java.lang.ArithmeticException: / by zero" }
    expect(extractAtdErrorMessage(500, payload)).toMatch(/ArithmeticException/)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd --silent`
Expected: FAIL — `Cannot find module '../client'`

- [ ] **Step 3: Write the types**

Create `backend/src/modules/vendor-sync/adapters/atd/types.ts`:

```ts
/** One product as returned by POST /product/productcatalog. */
export interface AtdProduct {
  atdproductnumber: string
  mfgproductnumber?: string
  brand?: string
  brandid?: string
  style?: string
  styleid?: string
  productgroup?: string
  description?: string
  discontinued?: boolean
  replaced?: boolean
  price?: {
    retail?: number
    fet?: number
    map?: number
    msrp?: number
    cost?: number
    discountpct?: number
  }
  availability?: {
    local?: number
    localplus?: number
    nationwide?: number
    onhand?: number
    sthinventory?: number
  }
  /**
   * NOTE: the inner key is `image` (SINGULAR), not `images` as the SDK's
   * response table claims. Verified against the live sandbox 2026-08-23.
   */
  images?: Record<string, { image?: Array<{ id?: number; url?: string }> }>
  productspecs?: Record<string, string | string[]>
}

export interface AtdCatalogPage {
  locationnumber?: string
  products?: AtdProduct[]
  page?: number
  totalpages?: number
}

export interface AtdClientConfig {
  baseUrl: string
  username: string
  password: string
  clientId: string
  timeoutMs?: number
}

export interface AtdClient {
  post<T>(path: string, body: unknown): Promise<T>
}

/**
 * Config for BOTH ATD adapters. Lives here rather than in either adapter so
 * neither has to import from its sibling.
 */
export interface AtdAdapterDeps extends AtdClientConfig {
  locationNumber: string
  pageSize?: number
  maxPages?: number
  productGroups?: string[]
  pricing?: { markupMultiplier: number; roundTo?: number }
}
```

- [ ] **Step 4: Write the client**

Create `backend/src/modules/vendor-sync/adapters/atd/client.ts`:

```ts
import { AtdClient, AtdClientConfig } from "./types"

const DEFAULT_TIMEOUT_MS = 60_000

/**
 * ATD reports failures in two different shapes -- `{error, message}` for auth
 * and `{errorMessage}` for location/validation problems -- so a parser that
 * knows only one of them turns half of all failures into "undefined".
 * A non-object body (ATD leaks raw text on some 5xx) is returned verbatim
 * because it can carry the only diagnostic there is, e.g.
 * "java.lang.ArithmeticException: / by zero" for bad pagination arguments.
 */
export function extractAtdErrorMessage(status: number, payload: unknown): string {
  if (typeof payload === "string" && payload.trim()) return payload.trim()
  if (payload && typeof payload === "object") {
    const p = payload as Record<string, unknown>
    for (const key of ["message", "errorMessage", "error_description", "error"]) {
      const v = p[key]
      if (typeof v === "string" && v.trim()) return v.trim()
    }
  }
  return `ATD returned HTTP ${status}`
}

export class AtdApiError extends Error {
  readonly status: number
  readonly vendorMessage: string

  constructor(status: number, vendorMessage: string, path: string) {
    super(`[atd] ${path} failed (HTTP ${status}): ${vendorMessage}`)
    this.name = "AtdApiError"
    this.status = status
    this.vendorMessage = vendorMessage
  }
}

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`
}

/**
 * `fetchImpl` is injected so tests never touch the network. Node 22 ships a
 * global fetch, so there is no new dependency here.
 *
 * Credentials are assembled per-request and never interpolated into an error
 * message or the thrown stack -- a vendor-sync failure is logged loudly and
 * ends up in run records, so a leaked Authorization header would be durable.
 */
export function createAtdClient(
  config: AtdClientConfig,
  fetchImpl: typeof fetch = fetch
): AtdClient {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS

  return {
    async post<T>(path: string, body: unknown): Promise<T> {
      const url = joinUrl(config.baseUrl, path)
      const auth = Buffer.from(`${config.username}:${config.password}`).toString("base64")

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)

      let res: any
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: {
            Authorization: `Basic ${auth}`,
            clientId: config.clientId,
            "Content-Type": "application/json",
            Accept: "application/json",
            "Accept-Language": "en-US",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        } as any)
      } catch (err: any) {
        throw new AtdApiError(0, err?.name === "AbortError"
          ? `request timed out after ${timeoutMs}ms`
          : `network error: ${err?.message ?? err}`, path)
      } finally {
        clearTimeout(timer)
      }

      let payload: unknown = null
      try {
        payload = await res.json()
      } catch {
        try { payload = await res.text() } catch { payload = null }
      }

      if (!res.ok) {
        throw new AtdApiError(res.status, extractAtdErrorMessage(res.status, payload), path)
      }
      return payload as T
    },
  }
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd --silent`
Expected: PASS (7 tests)

- [ ] **Step 6: Verify against the live sandbox**

Create a throwaway script at `backend/src/scripts/atd-probe.ts`:

```ts
import { createAtdClient } from "../modules/vendor-sync/adapters/atd/client"

export default async function atdProbe() {
  const client = createAtdClient({
    baseUrl: process.env.VENDOR_ATD_BASE_URL!,
    username: process.env.VENDOR_ATD_USERNAME!,
    password: process.env.VENDOR_ATD_PASSWORD!,
    clientId: process.env.VENDOR_ATD_CLIENT_ID!,
  })

  const locations: any = await client.post("location/location-by-criteria", {})
  console.log("locations:", JSON.stringify(locations.locations?.map((l: any) => ({
    locationnumber: l.locationnumber, locationname: l.locationname,
  }))))

  const page: any = await client.post("product/productcatalog", {
    locationnumber: process.env.VENDOR_ATD_LOCATION_NUMBER,
    pagenumber: 1,
    pagesize: 2,
  })
  console.log("page:", page.page, "of", page.totalpages,
    "| first sku:", page.products?.[0]?.atdproductnumber)
}
```

Run: `cd backend && npx medusa exec ./src/scripts/atd-probe.ts`
Expected: prints location `1208146` / `METROPLEX WHEELS AND TIRES`, then `page: 1 of 17051 | first sku: 000278`.

- [ ] **Step 7: Commit**

```bash
git add backend/src/modules/vendor-sync/adapters/atd backend/src/scripts/atd-probe.ts
git commit -m "feat(WB-131): ATD HTTP client with dual-shape error handling"
```

---

### Task 2: Pricing rule — the staging-gate unblocker

**Files:**
- Create: `backend/src/modules/vendor-sync/adapters/atd/pricing.ts`
- Test: `backend/src/modules/vendor-sync/adapters/atd/__tests__/pricing.test.ts`

**Interfaces:**
- Consumes: nothing (pure).
- Produces:
  - `interface AtdPricingConfig { markupMultiplier: number; roundTo?: number }`
  - `function computeAtdRetailPrice(input: { costUsd: number; mapUsd: number }, config: AtdPricingConfig): number`
  - `const DEFAULT_ATD_MARKUP = 1.4`

- [ ] **Step 1: Write the failing test**

Create `backend/src/modules/vendor-sync/adapters/atd/__tests__/pricing.test.ts`:

```ts
// WB-131. This module exists because of a hard gate in the pipeline:
// pipeline/stage.ts drops any row with msrpUsd <= 0 as "invalid-price".
// ATD's price.msrp is 0.00 on every product (measured: 0/399 populated
// across 200 custom wheels + 199 passenger tires on 2026-08-23), so
// without a computed price EVERY ATD row is silently discarded and the
// adapter reports a clean, empty success.
import { computeAtdRetailPrice, DEFAULT_ATD_MARKUP } from "../pricing"

const cfg = { markupMultiplier: 1.4 }

describe("computeAtdRetailPrice", () => {
  it("marks cost up and rounds to a .99 retail-looking price", () => {
    // 203.30 * 1.4 = 284.62 -> 284.99
    expect(computeAtdRetailPrice({ costUsd: 203.3, mapUsd: 0 }, cfg)).toBe(284.99)
  })

  it("returns a POSITIVE price for any positive cost -- the whole point", () => {
    for (const costUsd of [0.01, 1, 9.99, 203.3, 890.71, 12345.67]) {
      expect(computeAtdRetailPrice({ costUsd, mapUsd: 0 }, cfg)).toBeGreaterThan(0)
    }
  })

  it("never prices BELOW map -- MAP is a contractual floor, not a suggestion", () => {
    // cost*markup = 140.00, but the manufacturer forbids advertising under 189.99
    expect(computeAtdRetailPrice({ costUsd: 100, mapUsd: 189.99 }, cfg)).toBe(189.99)
  })

  it("keeps the marked-up price when it already clears map", () => {
    expect(computeAtdRetailPrice({ costUsd: 200, mapUsd: 100 }, cfg)).toBe(279.99)
  })

  it("returns 0 for a non-positive cost so the row is DROPPED, not sold at $0", () => {
    // A $0 price would sail through apply() and land a "From $0.00" card in
    // the storefront that a customer can actually add to a cart. Returning 0
    // hands the row to stage.ts's invalid-price gate, which is correct.
    for (const costUsd of [0, -1, NaN, Infinity]) {
      expect(computeAtdRetailPrice({ costUsd, mapUsd: 0 }, cfg)).toBe(0)
    }
  })

  it("still honours map when cost is missing -- a real price beats dropping the row", () => {
    expect(computeAtdRetailPrice({ costUsd: 0, mapUsd: 149.99 }, cfg)).toBe(0)
  })

  it("treats a malformed markup as the default rather than producing $0", () => {
    // A bad env value must not silently empty the catalog.
    for (const bad of [NaN, 0, -1, undefined as any]) {
      const out = computeAtdRetailPrice({ costUsd: 100, mapUsd: 0 }, { markupMultiplier: bad })
      expect(out).toBe(computeAtdRetailPrice({ costUsd: 100, mapUsd: 0 }, {
        markupMultiplier: DEFAULT_ATD_MARKUP,
      }))
      expect(out).toBeGreaterThan(0)
    }
  })

  it("rounds to whole dollars when roundTo is 1", () => {
    expect(computeAtdRetailPrice({ costUsd: 203.3, mapUsd: 0 },
      { markupMultiplier: 1.4, roundTo: 1 })).toBe(285)
  })

  it("returns at most 2 decimal places -- Medusa prices are dollars", () => {
    const out = computeAtdRetailPrice({ costUsd: 33.33, mapUsd: 0 }, cfg)
    expect(Number(out.toFixed(2))).toBe(out)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd/__tests__/pricing --silent`
Expected: FAIL — `Cannot find module '../pricing'`

- [ ] **Step 3: Write the implementation**

Create `backend/src/modules/vendor-sync/adapters/atd/pricing.ts`:

```ts
/**
 * WB-131 -- ATD supplies wholesale `cost` and NOTHING else. Measured on the
 * live sandbox 2026-08-23 across 200 custom wheels + 199 passenger tires:
 * `cost` populated 399/399; `msrp` 0/399; `retail` 0/399; `map` 76/199 on
 * tires and 0/200 on wheels.
 *
 * That collides with a hard gate: pipeline/stage.ts drops any row whose
 * `msrpUsd` is not > 0 as "invalid-price". So plugging ATD in without a
 * computed price produces a run that succeeds, logs no error, and imports
 * exactly zero products.
 *
 * MAP is a FLOOR, not a price -- it is the minimum the manufacturer permits
 * us to advertise. Pricing below it is a contract breach, so it clamps
 * upward and never downward.
 */
export interface AtdPricingConfig {
  /** Multiplier applied to wholesale cost. 1.4 = cost + 40%. */
  markupMultiplier: number
  /** Rounding granularity in dollars. Default 1 (round up to the next .99). */
  roundTo?: number
}

export const DEFAULT_ATD_MARKUP = 1.4

function isPositiveFinite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0
}

/**
 * Round UP to the next `.99` at the given dollar granularity, which is what
 * the rest of the catalog looks like. `roundTo: 1` gives whole dollars.
 */
function roundToRetail(amount: number, roundTo: number): number {
  if (roundTo === 1) return Math.round(amount)
  return Math.ceil(amount) - 0.01
}

export function computeAtdRetailPrice(
  input: { costUsd: number; mapUsd: number },
  config: AtdPricingConfig
): number {
  const markup = isPositiveFinite(config.markupMultiplier)
    ? config.markupMultiplier
    : DEFAULT_ATD_MARKUP

  if (!isPositiveFinite(input.costUsd)) return 0

  const roundTo = isPositiveFinite(config.roundTo) ? config.roundTo! : 0.99
  const marked = roundToRetail(input.costUsd * markup, roundTo === 1 ? 1 : 0.99)

  const floor = isPositiveFinite(input.mapUsd) ? input.mapUsd : 0
  const price = Math.max(marked, floor)

  return Number(price.toFixed(2))
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd/__tests__/pricing --silent`
Expected: PASS (9 tests)

- [ ] **Step 5: Commit**

```bash
git add backend/src/modules/vendor-sync/adapters/atd/pricing.ts backend/src/modules/vendor-sync/adapters/atd/__tests__/pricing.test.ts
git commit -m "feat(WB-131): compute ATD retail price from cost, clamped up to MAP"
```

---

### Task 3: Availability mapping

**Files:**
- Create: `backend/src/modules/vendor-sync/adapters/atd/availability.ts`
- Test: `backend/src/modules/vendor-sync/adapters/atd/__tests__/availability.test.ts`

**Interfaces:**
- Produces:
  - `function atdTotalQoh(a: AtdProduct["availability"]): number`
  - `function atdStockByWarehouse(a: AtdProduct["availability"]): Record<string, number>`
  - `const ATD_WAREHOUSES: { LOCAL: "ATD_LOCAL"; LOCALPLUS: "ATD_LOCALPLUS"; NATIONWIDE: "ATD_NATIONWIDE" }`

- [ ] **Step 1: Write the failing test**

```ts
import { atdTotalQoh, atdStockByWarehouse } from "../availability"

describe("atdTotalQoh", () => {
  it("never OVERCOUNTS, because nationwide may or may not include local", () => {
    // The SDK says nationwide is "quantity at all distribution centers
    // nationwide", which reads as INCLUSIVE of local + localplus but is
    // never stated. Summing would double-count under that reading and
    // oversell. max() is correct-or-conservative under BOTH readings.
    expect(atdTotalQoh({ local: 3, localplus: 8, nationwide: 99 })).toBe(99)
    expect(atdTotalQoh({ local: 50, localplus: 60, nationwide: 40 })).toBe(110)
  })

  it("handles the common sandbox shape: nothing local, stock nationwide", () => {
    expect(atdTotalQoh({ local: 0, localplus: 0, nationwide: 28 })).toBe(28)
  })

  it("is 0 for an absent, empty or fully zero availability block", () => {
    expect(atdTotalQoh(undefined)).toBe(0)
    expect(atdTotalQoh({})).toBe(0)
    expect(atdTotalQoh({ local: 0, localplus: 0, nationwide: 0 })).toBe(0)
  })

  it("ignores onhand -- it is OUR stock, not ATD's, and needs prior coordination", () => {
    expect(atdTotalQoh({ local: 0, localplus: 0, nationwide: 0, onhand: 99 })).toBe(0)
  })

  it("coerces junk to 0 rather than NaN", () => {
    expect(atdTotalQoh({ local: NaN as any, nationwide: -5 as any })).toBe(0)
  })
})

describe("atdStockByWarehouse", () => {
  it("maps the three sellable buckets to stable synthetic warehouse keys", () => {
    expect(atdStockByWarehouse({ local: 3, localplus: 8, nationwide: 99 })).toEqual({
      ATD_LOCAL: 3, ATD_LOCALPLUS: 8, ATD_NATIONWIDE: 99,
    })
  })

  it("omits zero buckets, matching how the WheelPros adapter builds this map", () => {
    expect(atdStockByWarehouse({ local: 0, localplus: 0, nationwide: 28 })).toEqual({
      ATD_NATIONWIDE: 28,
    })
  })

  it("returns an empty map when there is no availability at all", () => {
    expect(atdStockByWarehouse(undefined)).toEqual({})
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd/__tests__/availability --silent`
Expected: FAIL — `Cannot find module '../availability'`

- [ ] **Step 3: Write the implementation**

```ts
import { AtdProduct } from "./types"

export const ATD_WAREHOUSES = {
  LOCAL: "ATD_LOCAL",
  LOCALPLUS: "ATD_LOCALPLUS",
  NATIONWIDE: "ATD_NATIONWIDE",
} as const

type Availability = AtdProduct["availability"]

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/**
 * WB-131 -- OPEN QUESTION with ATD: is `nationwide` inclusive of `local` and
 * `localplus`? The guide's wording ("all distribution centers nationwide")
 * reads as inclusive but never says so.
 *
 * Summing all three would DOUBLE-COUNT under the inclusive reading and
 * oversell stock we do not have. `max(nationwide, local + localplus)` is
 * exact under the inclusive reading and merely conservative under the
 * exclusive one -- it can never overcount. Change this one function once
 * ATD answers; nothing else encodes the assumption.
 *
 * `onhand` is deliberately excluded: it is the DEALER's own stock, requires
 * prior coordination with ATD, and is not ATD inventory we can sell from.
 */
export function atdTotalQoh(a: Availability): number {
  if (!a) return 0
  return Math.max(num(a.nationwide), num(a.local) + num(a.localplus))
}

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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd/__tests__/availability --silent`
Expected: PASS (8 tests)

- [ ] **Step 5: Commit**

```bash
git add backend/src/modules/vendor-sync/adapters/atd/availability.ts backend/src/modules/vendor-sync/adapters/atd/__tests__/availability.test.ts
git commit -m "feat(WB-131): map ATD availability buckets without overcounting"
```

---

### Task 4: Flatten an ATD product into a ParsedRow

**Files:**
- Create: `backend/src/modules/vendor-sync/adapters/atd/flatten.ts`
- Test: `backend/src/modules/vendor-sync/adapters/atd/__tests__/flatten.test.ts`

**Interfaces:**
- Consumes: `AtdProduct` (Task 1), `atdStockByWarehouse` / `atdTotalQoh` (Task 3).
- Produces: `function flattenAtdProduct(p: AtdProduct): ParsedRow | null`

`ParsedRow.raw` is `Record<string, string>`, so nested ATD JSON is flattened with stable prefixes: `price_*`, `avail_*`, `spec_*`, plus `image_large` / `image_small` / `image_thumbnail`. `warehouseColumns` carries the ATD bucket keys so the existing stock machinery works untouched. Returns `null` when there is no `atdproductnumber` (no usable SKU).

- [ ] **Step 1: Write the failing test**

```ts
import { flattenAtdProduct } from "../flatten"

const PRODUCT = {
  atdproductnumber: "A172495",
  mfgproductnumber: "41MB-4S77T15405",
  brand: "Maxxim",
  style: "41MB Ferris",
  styleid: "43758",
  productgroup: "custom wheels",
  description: "41MB-4S77T15405 17X7 5X110 / 5X115 (+40) MAX 41MB Ferris (HB 73)",
  discontinued: false,
  replaced: false,
  price: { retail: 0, fet: 0, map: 0, msrp: 0, cost: 203.3, discountpct: 0 },
  availability: { local: 0, localplus: 0, nationwide: 28, onhand: 0, sthinventory: 28 },
  images: {
    large: { image: [{ id: 1, url: "https://images.atdonline.com/a.jpg" },
                     { id: 2, url: "https://images.atdonline.com/b.jpg" }] },
    small: { image: [{ id: 1, url: "https://images.atdonline.com/s.jpg" }] },
  },
  productspecs: {
    atdfinish: "Black",
    mfgfinish: "Machined Face and Lip with Gloss Black Accents",
    size: "17X7",
    wheeldiameter: "17",
    wheelwidth: "7",
    boltpattern1: "5X110",
    boltpattern2: "5X115",
    capsboltpattern: ["5X110", "5X115"],
    hubbore: "73",
    offset: "+40",
  },
} as any

describe("flattenAtdProduct", () => {
  it("uses atdproductnumber as the part number -- the only globally unique id", () => {
    // mfgproductnumber is NOT unique across brands, so it must never be the key.
    expect(flattenAtdProduct(PRODUCT)!.partNumber).toBe("A172495")
  })

  it("flattens price, availability and specs with stable prefixes", () => {
    const { raw } = flattenAtdProduct(PRODUCT)!
    expect(raw.price_cost).toBe("203.3")
    expect(raw.price_map).toBe("0")
    expect(raw.avail_nationwide).toBe("28")
    expect(raw.spec_atdfinish).toBe("Black")
    expect(raw.spec_size).toBe("17X7")
    expect(raw.spec_boltpattern1).toBe("5X110")
    expect(raw.brand).toBe("Maxxim")
    expect(raw.productgroup).toBe("custom wheels")
  })

  it("picks the LARGEST available image and exposes the smaller ones too", () => {
    const { raw } = flattenAtdProduct(PRODUCT)!
    expect(raw.image_large).toBe("https://images.atdonline.com/a.jpg")
    expect(raw.image_small).toBe("https://images.atdonline.com/s.jpg")
    // image_url is what normalize() reads -- prefer large, fall back downward.
    expect(raw.image_url).toBe("https://images.atdonline.com/a.jpg")
  })

  it("reads the inner `image` key, NOT `images` as the SDK table claims", () => {
    const wrong = { ...PRODUCT, images: { large: { images: [{ url: "x" }] } } } as any
    expect(flattenAtdProduct(wrong)!.raw.image_url).toBe("")
  })

  it("falls back to small then thumbnail when large is missing", () => {
    const p = { ...PRODUCT, images: { thumbnail: { image: [{ url: "t.jpg" }] } } } as any
    expect(flattenAtdProduct(p)!.raw.image_url).toBe("t.jpg")
  })

  it("joins an array-valued spec rather than emitting [object Object]", () => {
    // capsboltpattern is the only array-valued spec ATD returns.
    expect(flattenAtdProduct(PRODUCT)!.raw.spec_capsboltpattern).toBe("5X110,5X115")
  })

  it("exposes the ATD warehouse buckets as warehouseColumns", () => {
    expect(flattenAtdProduct(PRODUCT)!.warehouseColumns).toEqual([
      "ATD_LOCAL", "ATD_LOCALPLUS", "ATD_NATIONWIDE",
    ])
    expect(flattenAtdProduct(PRODUCT)!.raw.ATD_NATIONWIDE).toBe("28")
  })

  it("carries the discontinued/replaced flags through as strings", () => {
    expect(flattenAtdProduct(PRODUCT)!.raw.discontinued).toBe("false")
    expect(flattenAtdProduct({ ...PRODUCT, discontinued: true } as any)!.raw.discontinued)
      .toBe("true")
  })

  it("returns null when there is no usable SKU", () => {
    expect(flattenAtdProduct({} as any)).toBeNull()
    expect(flattenAtdProduct({ atdproductnumber: "  " } as any)).toBeNull()
  })

  it("never emits undefined or null into raw -- every value is a string", () => {
    const sparse = { atdproductnumber: "X1" } as any
    const { raw } = flattenAtdProduct(sparse)!
    for (const [k, v] of Object.entries(raw)) {
      expect(typeof v).toBe("string")
      expect(k).not.toMatch(/undefined/)
    }
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd/__tests__/flatten --silent`
Expected: FAIL — `Cannot find module '../flatten'`

- [ ] **Step 3: Write the implementation**

```ts
import { ParsedRow } from "../types"
import { AtdProduct } from "./types"
import { ATD_WAREHOUSES, atdStockByWarehouse } from "./availability"

const s = (v: unknown): string => {
  if (v === null || v === undefined) return ""
  if (Array.isArray(v)) return v.map((x) => s(x)).filter(Boolean).join(",")
  if (typeof v === "boolean") return v ? "true" : "false"
  return String(v)
}

/**
 * The SDK's response table names the inner key `images`; the live API
 * returns `image` (singular). Verified against the sandbox 2026-08-23.
 * There can be several images per size -- we take the first.
 */
function imageUrlForSize(p: AtdProduct, size: string): string {
  const entry = p.images?.[size]
  const first = entry?.image?.[0]?.url
  return typeof first === "string" ? first.trim() : ""
}

/**
 * Flatten one ATD product into the flat `Record<string, string>` that
 * `ParsedRow.raw` already expects, so the ATD adapters plug into the
 * existing pipeline without widening the shared interface.
 *
 * Returns null when the product carries no `atdproductnumber` -- that is
 * the only globally unique id ATD publishes (`mfgproductnumber` repeats
 * across brands), so a row without one cannot be keyed at all.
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

  for (const [k, v] of Object.entries(p.price ?? {})) raw[`price_${k}`] = s(v)
  for (const [k, v] of Object.entries(p.availability ?? {})) raw[`avail_${k}`] = s(v)
  for (const [k, v] of Object.entries(p.productspecs ?? {})) raw[`spec_${k}`] = s(v)

  const large = imageUrlForSize(p, "large")
  const small = imageUrlForSize(p, "small")
  const thumb = imageUrlForSize(p, "thumbnail")
  raw.image_large = large
  raw.image_small = small
  raw.image_thumbnail = thumb
  // Largest first: 250x250 is already small for a PDP hero, so never
  // volunteer a 50x50 when a 250x250 exists.
  raw.image_url = large || small || thumb

  const stock = atdStockByWarehouse(p.availability)
  const warehouseColumns = [
    ATD_WAREHOUSES.LOCAL,
    ATD_WAREHOUSES.LOCALPLUS,
    ATD_WAREHOUSES.NATIONWIDE,
  ] as string[]
  for (const wh of warehouseColumns) raw[wh] = s(stock[wh] ?? 0)

  return { partNumber, raw, warehouseColumns }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd/__tests__/flatten --silent`
Expected: PASS (10 tests)

- [ ] **Step 5: Commit**

```bash
git add backend/src/modules/vendor-sync/adapters/atd/flatten.ts backend/src/modules/vendor-sync/adapters/atd/__tests__/flatten.test.ts
git commit -m "feat(WB-131): flatten ATD products into the shared ParsedRow shape"
```

---

### Task 5: Paginated catalog fetch to NDJSON

**Files:**
- Create: `backend/src/modules/vendor-sync/adapters/atd/fetch-catalog.ts`
- Test: `backend/src/modules/vendor-sync/adapters/atd/__tests__/fetch-catalog.test.ts`

**Interfaces:**
- Consumes: `AtdClient` (Task 1), `AtdCatalogPage` (Task 1).
- Produces: `function fetchAtdCatalog(opts: { client: AtdClient; locationNumber: string; productGroups: string[]; pageSize?: number; maxPages?: number; onPage?: (page: number, total: number, count: number) => void }, write: (line: string) => void): Promise<{ pages: number; products: number }>`

- [ ] **Step 1: Write the failing test**

```ts
import { fetchAtdCatalog, ATD_MAX_PAGE_SIZE } from "../fetch-catalog"

const page = (n: number, total: number, skus: string[]) => ({
  page: n, totalpages: total,
  products: skus.map((atdproductnumber) => ({ atdproductnumber })),
})

const clientReturning = (pages: any[]) => {
  const post = jest.fn().mockImplementation(async (_p, body: any) =>
    pages[(body.pagenumber ?? 1) - 1])
  return { client: { post } as any, post }
}

describe("fetchAtdCatalog", () => {
  it("walks every page and writes one NDJSON line per product", async () => {
    const { client } = clientReturning([
      page(1, 3, ["a", "b"]), page(2, 3, ["c"]), page(3, 3, ["d"]),
    ])
    const lines: string[] = []
    const out = await fetchAtdCatalog(
      { client, locationNumber: "1208146", productGroups: ["custom wheels"] },
      (l) => lines.push(l)
    )
    expect(out).toEqual({ pages: 3, products: 4 })
    expect(lines).toHaveLength(4)
    expect(JSON.parse(lines[0]).atdproductnumber).toBe("a")
    // NDJSON: exactly one object per line, no embedded newlines.
    for (const l of lines) expect(l).not.toContain("\n")
  })

  it("sends locationnumber and productgroup on every request", async () => {
    const { client, post } = clientReturning([page(1, 1, ["a"])])
    await fetchAtdCatalog(
      { client, locationNumber: "1208146", productGroups: ["custom wheels"] },
      () => {}
    )
    expect(post).toHaveBeenCalledWith("product/productcatalog", expect.objectContaining({
      locationnumber: "1208146",
      productgroup: ["custom wheels"],
      pagenumber: 1,
    }))
  })

  it("clamps pageSize to ATD's documented 1000 maximum", async () => {
    const { client, post } = clientReturning([page(1, 1, ["a"])])
    await fetchAtdCatalog(
      { client, locationNumber: "1", productGroups: [], pageSize: 99999 }, () => {}
    )
    expect(post.mock.calls[0][1].pagesize).toBe(ATD_MAX_PAGE_SIZE)
  })

  it("stops cleanly when the catalog is empty rather than looping", async () => {
    const { client } = clientReturning([{ page: 1, totalpages: 0, products: [] }])
    await expect(fetchAtdCatalog(
      { client, locationNumber: "1", productGroups: [] }, () => {}
    )).resolves.toEqual({ pages: 1, products: 0 })
  })

  it("refuses to run away when totalpages is absent or nonsense", async () => {
    // A missing totalpages must not become an infinite request loop against
    // a live vendor API.
    const { client } = clientReturning([{ page: 1, products: [{ atdproductnumber: "a" }] }])
    const out = await fetchAtdCatalog(
      { client, locationNumber: "1", productGroups: [] }, () => {}
    )
    expect(out.pages).toBe(1)
  })

  it("honours maxPages so a dev pull cannot drag down 34k products", async () => {
    const pages = Array.from({ length: 50 }, (_, i) => page(i + 1, 50, [`s${i}`]))
    const { client } = clientReturning(pages)
    const out = await fetchAtdCatalog(
      { client, locationNumber: "1", productGroups: [], maxPages: 3 }, () => {}
    )
    expect(out).toEqual({ pages: 3, products: 3 })
  })

  it("skips products with no SKU instead of writing an unkeyable line", async () => {
    const { client } = clientReturning([
      { page: 1, totalpages: 1, products: [{ atdproductnumber: "a" }, {}, { atdproductnumber: "" }] },
    ])
    const lines: string[] = []
    const out = await fetchAtdCatalog(
      { client, locationNumber: "1", productGroups: [] }, (l) => lines.push(l)
    )
    expect(out.products).toBe(1)
    expect(lines).toHaveLength(1)
  })

  it("reports progress so a 69-page pull is observable in the logs", async () => {
    const { client } = clientReturning([page(1, 2, ["a"]), page(2, 2, ["b"])])
    const onPage = jest.fn()
    await fetchAtdCatalog(
      { client, locationNumber: "1", productGroups: [], onPage }, () => {}
    )
    expect(onPage).toHaveBeenCalledTimes(2)
    expect(onPage).toHaveBeenLastCalledWith(2, 2, 1)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd/__tests__/fetch-catalog --silent`
Expected: FAIL — `Cannot find module '../fetch-catalog'`

- [ ] **Step 3: Write the implementation**

```ts
import { AtdCatalogPage, AtdClient } from "./types"

/** ATD documents pagesize as capped at 1000; exceeding it errors. */
export const ATD_MAX_PAGE_SIZE = 1000
const DEFAULT_PAGE_SIZE = 500
/**
 * Backstop against an unbounded loop if ATD ever returns a nonsense
 * totalpages. The whole catalog for our location is ~69 pages at 500.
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

/**
 * Page `POST /product/productcatalog` and hand each product to `write` as one
 * NDJSON line.
 *
 * NDJSON rather than a single JSON array because the existing pipeline
 * STREAMS the feed file (see adapters/csv-stream.ts) and the full catalog is
 * ~34,000 products -- buffering that as one parsed array would undo the
 * streaming work WB-015 did for the CSV feeds.
 */
export async function fetchAtdCatalog(
  opts: FetchAtdCatalogOptions,
  write: (line: string) => void
): Promise<{ pages: number; products: number }> {
  const pageSize = Math.min(
    Math.max(1, Math.floor(opts.pageSize ?? DEFAULT_PAGE_SIZE)),
    ATD_MAX_PAGE_SIZE
  )

  let pageNumber = 1
  let totalPages = 1
  let products = 0
  let pages = 0

  const ceiling = Math.min(opts.maxPages ?? HARD_PAGE_CEILING, HARD_PAGE_CEILING)

  while (pageNumber <= totalPages && pages < ceiling) {
    const body: Record<string, unknown> = {
      locationnumber: opts.locationNumber,
      pagenumber: pageNumber,
      pagesize: pageSize,
    }
    if (opts.productGroups.length) body.productgroup = opts.productGroups

    const res = await opts.client.post<AtdCatalogPage>("product/productcatalog", body)
    pages++

    const reported = Number(res?.totalpages)
    // An absent or nonsense totalpages must not become an infinite loop.
    totalPages = Number.isFinite(reported) && reported > 0 ? reported : pageNumber

    let onThisPage = 0
    for (const product of res?.products ?? []) {
      if (!String(product?.atdproductnumber ?? "").trim()) continue
      write(JSON.stringify(product))
      products++
      onThisPage++
    }

    opts.onPage?.(pageNumber, totalPages, onThisPage)
    pageNumber++
  }

  return { pages, products }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd/__tests__/fetch-catalog --silent`
Expected: PASS (8 tests)

- [ ] **Step 5: Commit**

```bash
git add backend/src/modules/vendor-sync/adapters/atd/fetch-catalog.ts backend/src/modules/vendor-sync/adapters/atd/__tests__/fetch-catalog.test.ts
git commit -m "feat(WB-131): paginate the ATD catalog into a streamed NDJSON feed"
```

---

### Task 6: NDJSON parser

**Files:**
- Create: `backend/src/modules/vendor-sync/adapters/atd/parse.ts`
- Test: `backend/src/modules/vendor-sync/adapters/atd/__tests__/parse.test.ts`

**Interfaces:**
- Consumes: `flattenAtdProduct` (Task 4).
- Produces: `async function* parseAtdNdjson(filePath: string): AsyncIterable<ParsedRow>`

Streams the file line by line with `readline`, `JSON.parse`s each line, flattens it, and skips unparseable or SKU-less lines rather than aborting the run.

- [ ] **Step 1: Write the failing test**

```ts
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { parseAtdNdjson } from "../parse"

const writeNdjson = (lines: string[]): string => {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "atd-")), "feed.ndjson")
  fs.writeFileSync(p, lines.join("\n"), "utf8")
  return p
}

const collect = async (p: string) => {
  const out: any[] = []
  for await (const row of parseAtdNdjson(p)) out.push(row)
  return out
}

describe("parseAtdNdjson", () => {
  it("yields one ParsedRow per line", async () => {
    const p = writeNdjson([
      JSON.stringify({ atdproductnumber: "a", brand: "Maxxim" }),
      JSON.stringify({ atdproductnumber: "b", brand: "Ultra" }),
    ])
    const rows = await collect(p)
    expect(rows.map((r) => r.partNumber)).toEqual(["a", "b"])
    expect(rows[0].raw.brand).toBe("Maxxim")
  })

  it("skips a corrupt line instead of failing the whole run", async () => {
    // One bad line in a 34,000-product feed must not discard the other 33,999.
    const p = writeNdjson([
      JSON.stringify({ atdproductnumber: "a" }),
      "{ not json",
      JSON.stringify({ atdproductnumber: "c" }),
    ])
    expect((await collect(p)).map((r) => r.partNumber)).toEqual(["a", "c"])
  })

  it("ignores blank lines and a trailing newline", async () => {
    const p = writeNdjson([JSON.stringify({ atdproductnumber: "a" }), "", "   ", ""])
    expect(await collect(p)).toHaveLength(1)
  })

  it("skips a line whose product has no SKU", async () => {
    const p = writeNdjson([JSON.stringify({ brand: "x" }),
                           JSON.stringify({ atdproductnumber: "b" })])
    expect((await collect(p)).map((r) => r.partNumber)).toEqual(["b"])
  })

  it("returns nothing for an empty file rather than throwing", async () => {
    expect(await collect(writeNdjson([]))).toEqual([])
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd/__tests__/parse --silent`
Expected: FAIL — `Cannot find module '../parse'`

- [ ] **Step 3: Write the implementation**

```ts
import * as fs from "fs"
import * as readline from "readline"
import { ParsedRow } from "../types"
import { AtdProduct } from "./types"
import { flattenAtdProduct } from "./flatten"

/**
 * Stream an NDJSON feed written by fetchAtdCatalog.
 *
 * A malformed line is skipped, not thrown: the full catalog is ~34,000
 * products and one corrupt line must not discard the other 33,999. Skips
 * are counted and warned once at the end so a systematically broken feed
 * is still visible rather than silently thinning the catalog.
 */
export async function* parseAtdNdjson(filePath: string): AsyncIterable<ParsedRow> {
  const stream = fs.createReadStream(filePath, { encoding: "utf8" })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })

  let skipped = 0
  try {
    for await (const line of rl) {
      const trimmed = line.trim()
      if (!trimmed) continue

      let product: AtdProduct
      try {
        product = JSON.parse(trimmed)
      } catch {
        skipped++
        continue
      }

      const row = flattenAtdProduct(product)
      if (!row) {
        skipped++
        continue
      }
      yield row
    }
  } finally {
    rl.close()
    stream.destroy()
    if (skipped > 0) {
      console.warn(`[atd] parse skipped ${skipped} unusable line(s) in ${filePath}`)
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd/__tests__/parse --silent`
Expected: PASS (5 tests)

- [ ] **Step 5: Commit**

```bash
git add backend/src/modules/vendor-sync/adapters/atd/parse.ts backend/src/modules/vendor-sync/adapters/atd/__tests__/parse.test.ts
git commit -m "feat(WB-131): stream the ATD NDJSON feed into ParsedRows"
```

---

### Task 7: Wheel normalizer + group key

**Files:**
- Create: `backend/src/modules/vendor-sync/adapters/atd-wheels/group-key.ts`
- Create: `backend/src/modules/vendor-sync/adapters/atd-wheels/schema.ts`
- Create: `backend/src/modules/vendor-sync/adapters/atd-wheels/normalize.ts`
- Test: `backend/src/modules/vendor-sync/adapters/atd-wheels/__tests__/normalize.test.ts`

**Interfaces:**
- Consumes: `computeAtdRetailPrice` (Task 2), `atdTotalQoh` / `atdStockByWarehouse` (Task 3), `ParsedRow` (existing).
- Produces:
  - `function computeAtdWheelGroupKey(o: { brand: string; styleId: string | null; style: string | null; partNumber: string }): string`
  - `function normalizeAtdWheelRow(row: ParsedRow, pricing: AtdPricingConfig): WheelNormalizedRecord`

**Grouping decision:** WheelPros groups on `Brand + DisplayStyleNo + Finish`; WB-059 then dropped finish so colours collapse into one product. ATD's equivalent of `DisplayStyleNo` is **`styleid`** — a stable numeric id, better than the free-text style name. So the ATD wheel group key is `brand + styleid`, falling back to `sku:<partNumber>` when `styleid` is missing, exactly as the WheelPros key falls back on an empty `DisplayStyleNo`.

- [ ] **Step 1: Write the failing test**

```ts
import { computeAtdWheelGroupKey } from "../group-key"
import { normalizeAtdWheelRow } from "../normalize"

const PRICING = { markupMultiplier: 1.4 }

const row = (over: Record<string, string> = {}) => ({
  partNumber: "A172495",
  warehouseColumns: ["ATD_LOCAL", "ATD_LOCALPLUS", "ATD_NATIONWIDE"],
  raw: {
    atdproductnumber: "A172495",
    brand: "Maxxim",
    style: "41MB Ferris",
    styleid: "43758",
    productgroup: "custom wheels",
    description: "17X7 5X110 MAX 41MB Ferris",
    discontinued: "false",
    price_cost: "203.3", price_map: "0", price_msrp: "0",
    avail_local: "0", avail_localplus: "0", avail_nationwide: "28",
    ATD_LOCAL: "0", ATD_LOCALPLUS: "0", ATD_NATIONWIDE: "28",
    image_url: "https://images.atdonline.com/a.jpg",
    spec_atdfinish: "Black",
    spec_mfgfinish: "Machined Face and Lip with Gloss Black Accents",
    spec_size: "17X7",
    spec_wheeldiameter: "17",
    spec_wheelwidth: "7",
    spec_boltpattern1: "5X110",
    spec_hubbore: "73",
    spec_offset: "+40",
    spec_loadrating: "1518",
    spec_shippingweight: "22",
    ...over,
  },
})

describe("computeAtdWheelGroupKey", () => {
  it("groups by brand + styleid, so every finish of a style is one product", () => {
    const a = computeAtdWheelGroupKey({ brand: "Maxxim", styleId: "43758", style: "41MB Ferris", partNumber: "A1" })
    const b = computeAtdWheelGroupKey({ brand: "Maxxim", styleId: "43758", style: "41MB Ferris", partNumber: "A2" })
    expect(a).toBe(b)
  })

  it("keeps different styles of the same brand apart", () => {
    expect(computeAtdWheelGroupKey({ brand: "Maxxim", styleId: "1", style: "x", partNumber: "A1" }))
      .not.toBe(computeAtdWheelGroupKey({ brand: "Maxxim", styleId: "2", style: "y", partNumber: "A1" }))
  })

  it("keeps the same styleid apart across brands", () => {
    expect(computeAtdWheelGroupKey({ brand: "Ultra", styleId: "1", style: "x", partNumber: "A1" }))
      .not.toBe(computeAtdWheelGroupKey({ brand: "Pacer", styleId: "1", style: "x", partNumber: "A1" }))
  })

  it("falls back to a per-SKU key when styleid is missing, never merging strangers", () => {
    const a = computeAtdWheelGroupKey({ brand: "Maxxim", styleId: null, style: null, partNumber: "A1" })
    const b = computeAtdWheelGroupKey({ brand: "Maxxim", styleId: "", style: null, partNumber: "A2" })
    expect(a).not.toBe(b)
    expect(a).toContain("A1")
  })

  it("is case- and whitespace-insensitive", () => {
    expect(computeAtdWheelGroupKey({ brand: " maxxim ", styleId: "43758", style: null, partNumber: "A1" }))
      .toBe(computeAtdWheelGroupKey({ brand: "MAXXIM", styleId: "43758", style: null, partNumber: "A1" }))
  })
})

describe("normalizeAtdWheelRow", () => {
  it("produces a wheel record keyed on the ATD product number", () => {
    const r = normalizeAtdWheelRow(row() as any, PRICING)
    expect(r.productType).toBe("wheel")
    expect(r.vendorCode).toBe("atd-wheels")
    expect(r.partNumber).toBe("A172495")
    expect(r.brand).toBe("Maxxim")
  })

  it("COMPUTES msrpUsd from cost -- otherwise stage.ts drops every ATD row", () => {
    const r = normalizeAtdWheelRow(row() as any, PRICING)
    expect(r.msrpUsd).toBe(284.99)
    expect(r.msrpUsd).toBeGreaterThan(0)
  })

  it("carries ATD's map through as mapUsd", () => {
    const r = normalizeAtdWheelRow(row({ price_map: "189.99" }) as any, PRICING)
    expect(r.mapUsd).toBe(189.99)
    expect(r.msrpUsd).toBeGreaterThanOrEqual(189.99)
  })

  it("parses the dimensions our variant axes need", () => {
    const r = normalizeAtdWheelRow(row() as any, PRICING)
    expect(r.diameterIn).toBe(17)
    expect(r.widthIn).toBe(7)
    expect(r.offsetMm).toBe(40)
    expect(r.centerBoreMm).toBe(73)
    expect(r.loadRatingLb).toBe(1518)
  })

  it("handles a NEGATIVE offset, which is a real wheel spec", () => {
    expect(normalizeAtdWheelRow(row({ spec_offset: "-12" }) as any, PRICING).offsetMm).toBe(-12)
  })

  it("prefers the descriptive mfgfinish over the coarse atdfinish", () => {
    // atdfinish is a 6-value bucket incl. a meaningless "More Colors";
    // mfgfinish is always present and actually describes the finish.
    const r = normalizeAtdWheelRow(row() as any, PRICING)
    expect(r.finish).toBe("Machined Face and Lip with Gloss Black Accents")
  })

  it("falls back to atdfinish when mfgfinish is absent", () => {
    expect(normalizeAtdWheelRow(row({ spec_mfgfinish: "" }) as any, PRICING).finish).toBe("Black")
  })

  it("keeps the raw bolt pattern and parses the leading count", () => {
    const r = normalizeAtdWheelRow(row() as any, PRICING)
    expect(r.boltPatternRaw).toBe("5X110")
    expect(r.boltCount).toBe(5)
  })

  it("sums stock without overcounting nationwide", () => {
    const r = normalizeAtdWheelRow(row() as any, PRICING)
    expect(r.totalQoh).toBe(28)
    expect(r.stockByWarehouse).toEqual({ ATD_NATIONWIDE: 28 })
  })

  it("uses the image url the flattener chose", () => {
    expect(normalizeAtdWheelRow(row() as any, PRICING).imageUrl)
      .toBe("https://images.atdonline.com/a.jpg")
  })

  it("throws on a row with no brand, so a junk feed fails loudly", () => {
    expect(() => normalizeAtdWheelRow(row({ brand: "" }) as any, PRICING)).toThrow()
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd-wheels --silent`
Expected: FAIL — `Cannot find module '../group-key'`

- [ ] **Step 3: Write `group-key.ts`**

```ts
/**
 * WB-131 -- ATD wheel grouping.
 *
 * WheelPros groups on Brand + DisplayStyleNo (+ Finish until WB-059 dropped
 * finish so colours collapse into one product). ATD's equivalent of
 * DisplayStyleNo is `styleid`: a stable numeric id, which is strictly better
 * than the free-text style name (the SDK itself notes that searching by
 * style NAME returns fuzzy matches while styleid returns exact ones).
 *
 * Finish is deliberately NOT in the key -- same reasoning as WB-059.
 */
export function computeAtdWheelGroupKey(o: {
  brand: string
  styleId: string | null
  style: string | null
  partNumber: string
}): string {
  const brand = (o.brand ?? "").trim().toLowerCase()
  const styleId = (o.styleId ?? "").trim().toLowerCase()

  // No styleid means we cannot prove two rows belong together, so give the
  // row its own group rather than merging unrelated wheels of one brand.
  if (!styleId) return `sku:${(o.partNumber ?? "").trim().toLowerCase()}`

  return `${brand}|${styleId}`
}
```

- [ ] **Step 4: Write `schema.ts`**

```ts
import { z } from "zod"

/**
 * Minimum a row must carry to become a wheel product. Deliberately small:
 * the pipeline's own gates (image reachability, price) handle the rest, and
 * over-validating here would drop rows the catalog wants.
 */
export const atdWheelRawRowSchema = z.object({
  atdproductnumber: z.string().min(1),
  brand: z.string().min(1),
  spec_wheeldiameter: z.string().min(1),
  spec_wheelwidth: z.string().min(1),
})
```

- [ ] **Step 5: Write `normalize.ts`**

```ts
import { ParsedRow, WheelNormalizedRecord } from "../types"
import { AtdPricingConfig, computeAtdRetailPrice } from "../atd/pricing"
import { atdStockByWarehouse, atdTotalQoh } from "../atd/availability"
import { parseBoltPattern, parseOptionalNumber } from "../../utils/parse-helpers"
import { computeAtdWheelGroupKey } from "./group-key"
import { atdWheelRawRowSchema } from "./schema"

const VENDOR_CODE = "atd-wheels"

const numOr = (v: string | undefined, fallback: number): number => {
  const n = parseFloat((v ?? "").replace(/[^0-9.+-]/g, ""))
  return Number.isFinite(n) ? n : fallback
}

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

  // THE load-bearing line. ATD's price.msrp is 0.00 on every product, and
  // pipeline/stage.ts drops any row with msrpUsd <= 0 as "invalid-price".
  const msrpUsd = computeAtdRetailPrice({ costUsd, mapUsd }, pricing)

  const boltPatternRaw = (raw.spec_boltpattern1 ?? "").trim()
  const bolt = parseBoltPattern(boltPatternRaw)

  // atdfinish is a coarse six-value bucket that includes a literal
  // "More Colors" -- useless as a finish label. mfgfinish is always present
  // and descriptive, so it wins; atdfinish is the fallback.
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
    invOrderType: raw.discontinued === "true" ? "D" : "S",
    totalQoh: atdTotalQoh(availability),
    msrpUsd,
    mapUsd,
    // ATD publishes no feed date, so the fetch time is the best available
    // stamp. Consequence: the pipeline's RunDate "same feed = no-op"
    // short-circuit cannot dedupe ATD runs -- every pull looks new.
    runDateVendor: new Date(),
    stockByWarehouse: atdStockByWarehouse(availability),
    groupKey: computeAtdWheelGroupKey({ brand, styleId, style, partNumber: row.partNumber }),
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
```

- [ ] **Step 6: Run test to verify it passes**

Run: `cd backend && npx jest src/modules/vendor-sync/adapters/atd-wheels --silent`
Expected: PASS (16 tests)

> If `parseBoltPattern` returns `null` for `"5X110"` (it was written for the WheelPros `5x114.3` inch form), add a normalization step converting ATD's `5X110` mm form via `canonicalBoltPatterns` from `search/bolt-pattern-canonical.ts` rather than loosening the shared helper — `parseBoltPattern` is used by the WheelPros adapters and must not change behaviour for them.

- [ ] **Step 7: Commit**

```bash
git add backend/src/modules/vendor-sync/adapters/atd-wheels
git commit -m "feat(WB-131): normalize ATD wheel rows, grouping on brand + styleid"
```

---

### Task 8: Tire normalizer

**Files:**
- Create: `backend/src/modules/vendor-sync/adapters/atd-tires/schema.ts`
- Create: `backend/src/modules/vendor-sync/adapters/atd-tires/normalize.ts`
- Test: `backend/src/modules/vendor-sync/adapters/atd-tires/__tests__/normalize.test.ts`

**Interfaces:**
- Consumes: `computeAtdRetailPrice` (Task 2), availability helpers (Task 3), `computeTireGroupKey` (existing, `adapters/wheelpros-tires/group-key.ts`).
- Produces: `function normalizeAtdTireRow(row: ParsedRow, pricing: AtdPricingConfig): TireNormalizedRecord`

ATD gives tire specs as discrete fields (`tirewidth`, `aspectratio`, `rimdiameter`, `loadindex`, `speedrating`) rather than the free-text description WheelPros ships, so **no size-string scraping is needed** — read the fields directly. Grouping reuses the existing `computeTireGroupKey` with ATD's `style` as the model, since `style` here is a clean field (`"Performer EVO"`) rather than something extracted from prose.

Full test code and implementation follow the same shape as Task 7, substituting the tire fields. **Write the tests first, mirroring Task 7's structure:** one test per parsed field (`tireWidthMm`, `aspectRatio`, `rimDiameterIn`, `loadIndex`, `speedRating`, `plyRating`), one asserting `msrpUsd > 0`, one asserting `mapUsd` passthrough, one asserting `productType === "tire"` and `vendorCode === "atd-tires"`, one asserting the group key merges two sizes of one style, and one asserting a missing brand throws.

- [ ] **Step 1: Write the failing test** (mirror Task 7's `row()` fixture with tire specs: `spec_tirewidth: "225"`, `spec_aspectratio: "45"`, `spec_rimdiameter: "17"`, `spec_loadindex: "94"`, `spec_speedrating: "W"`, `spec_tireply: "xl"`, `spec_size: "225/45R17"`)
- [ ] **Step 2: Run test to verify it fails** — `npx jest src/modules/vendor-sync/adapters/atd-tires --silent`
- [ ] **Step 3: Write `schema.ts`** requiring `atdproductnumber`, `brand`, `spec_size`
- [ ] **Step 4: Write `normalize.ts`** returning `TireNormalizedRecord` with `productType: "tire"`, `vendorCode: "atd-tires"`, the computed `msrpUsd`, and the discrete spec fields
- [ ] **Step 5: Run test to verify it passes**
- [ ] **Step 6: Commit** — `git commit -m "feat(WB-131): normalize ATD tire rows from discrete spec fields"`

---

### Task 9: Adapter classes, registry and configuration

**Files:**
- Create: `backend/src/modules/vendor-sync/adapters/atd-wheels/index.ts`
- Create: `backend/src/modules/vendor-sync/adapters/atd-tires/index.ts`
- Modify: `backend/src/modules/vendor-sync/adapters/registry.ts`
- Modify: `backend/medusa-config.js` (the `vendors` block, ~line 260)
- Modify: `backend/.env.template`
- Test: `backend/src/modules/vendor-sync/adapters/__tests__/registry.test.ts`

**Interfaces:**
- Consumes: everything from Tasks 1–8.
- Produces: `class AtdWheelAdapter implements VendorAdapter`, `class AtdTireAdapter implements VendorAdapter`, both resolvable via `resolveAdapter("atd-wheels" | "atd-tires", deps)`.

The adapter's `fetch()` creates the client, calls `fetchAtdCatalog` writing to a temp NDJSON file, archives it via the existing `archiveFeed`, and returns a `VendorFeedDescriptor` — so the descriptor's `archiveKey` is a local file path exactly as the WheelPros adapters produce.

- [ ] **Step 1: Write the failing registry test**

```ts
import { resolveAdapter } from "../registry"

const DEPS = {
  baseUrl: "https://testws.atdconnect.com/rs/3_6/",
  username: "u", password: "p", clientId: "c", locationNumber: "1208146",
}

describe("resolveAdapter", () => {
  it("resolves both ATD vendor codes", () => {
    expect(resolveAdapter("atd-wheels", DEPS).vendorCode).toBe("atd-wheels")
    expect(resolveAdapter("atd-tires", DEPS).vendorCode).toBe("atd-tires")
  })

  it("still resolves the WheelPros adapters", () => {
    expect(resolveAdapter("wheelpros-wheels").vendorCode).toBe("wheelpros-wheels")
    expect(resolveAdapter("wheelpros-tires").vendorCode).toBe("wheelpros-tires")
  })

  it("throws a NAMED error for an unknown code", () => {
    expect(() => resolveAdapter("nope")).toThrow(/nope/)
  })
})
```

- [ ] **Step 2: Run test to verify it fails** — `npx jest src/modules/vendor-sync/adapters/__tests__/registry --silent`

- [ ] **Step 3: Write `atd-wheels/index.ts`**

```ts
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import {
  VendorAdapter, VendorFeedDescriptor, ParsedRow, NormalizedRecord,
} from "../types"
import { createAtdClient } from "../atd/client"
import { fetchAtdCatalog } from "../atd/fetch-catalog"
import { parseAtdNdjson } from "../atd/parse"
import { AtdPricingConfig, DEFAULT_ATD_MARKUP } from "../atd/pricing"
// AtdAdapterDeps lives in atd/types.ts, NOT here -- atd-tires needs the same
// shape and must not import it from its sibling adapter.
import { AtdAdapterDeps } from "../atd/types"
import { normalizeAtdWheelRow } from "./normalize"
import { archiveFeed } from "../../utils/archive"

const VENDOR_CODE = "atd-wheels"
/** ATD product groups that are wheels we would actually sell. */
const WHEEL_PRODUCT_GROUPS = ["custom wheels"]

export class AtdWheelAdapter implements VendorAdapter {
  readonly vendorCode = VENDOR_CODE
  private deps: AtdAdapterDeps

  constructor(deps: AtdAdapterDeps) {
    this.deps = deps
  }

  private pricing(): AtdPricingConfig {
    return this.deps.pricing ?? { markupMultiplier: DEFAULT_ATD_MARKUP }
  }

  async fetch(): Promise<VendorFeedDescriptor> {
    const client = createAtdClient(this.deps)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atd-wheels-"))
    const filePath = path.join(dir, "atd-wheels.ndjson")
    const out = fs.createWriteStream(filePath, { encoding: "utf8" })

    let result: { pages: number; products: number }
    try {
      result = await fetchAtdCatalog(
        {
          client,
          locationNumber: this.deps.locationNumber,
          productGroups: this.deps.productGroups ?? WHEEL_PRODUCT_GROUPS,
          pageSize: this.deps.pageSize,
          maxPages: this.deps.maxPages,
          onPage: (page, total, count) =>
            console.log(`[${VENDOR_CODE}] page ${page}/${total} -> ${count} products`),
        },
        (line) => out.write(line + "\n")
      )
    } finally {
      await new Promise<void>((res) => out.end(res))
    }

    console.log(`[${VENDOR_CODE}] fetched ${result.products} products over ${result.pages} page(s)`)

    const archiveKey = await archiveFeed(VENDOR_CODE, filePath)
    return {
      vendorCode: VENDOR_CODE,
      archiveKey,
      sourceFilename: path.basename(filePath),
      byteLength: fs.statSync(filePath).size,
      fetchedAt: new Date(),
    }
  }

  async *parse(descriptor: VendorFeedDescriptor): AsyncIterable<ParsedRow> {
    yield* parseAtdNdjson(descriptor.archiveKey)
  }

  normalize(row: ParsedRow): NormalizedRecord {
    return normalizeAtdWheelRow(row, this.pricing())
  }

  async submitPurchaseOrder(_input: unknown): Promise<never> {
    // ATD's place-order needs the `consumerdata` drop-ship block, which the
    // v3.6 SDK documents only as `{}`. Open question #2 with the vendor.
    throw new Error("submitPurchaseOrder is not yet implemented for atd-wheels")
  }
}
```

- [ ] **Step 4: Write `atd-tires/index.ts`** — identical, with `VENDOR_CODE = "atd-tires"`, `TIRE_PRODUCT_GROUPS = ["passenger tires", "light truck tires"]`, and `normalizeAtdTireRow`.

- [ ] **Step 5: Extend `registry.ts`**

```ts
import { VendorAdapter } from './types'
import { WheelProsWheelAdapter } from './wheelpros-wheels'
import { WheelProsTireAdapter } from './wheelpros-tires'
import { AtdWheelAdapter } from './atd-wheels'
import { AtdTireAdapter } from './atd-tires'

export function resolveAdapter(vendorCode: string, deps?: any): VendorAdapter {
  switch (vendorCode) {
    case 'wheelpros-wheels':
      return new WheelProsWheelAdapter(deps)
    case 'wheelpros-tires':
      return new WheelProsTireAdapter(deps)
    case 'atd-wheels':
      return new AtdWheelAdapter(deps)
    case 'atd-tires':
      return new AtdTireAdapter(deps)
    default:
      throw new Error(`Unknown vendor adapter: ${vendorCode}`)
  }
}
```

- [ ] **Step 6: Wire `medusa-config.js`**

Add to the destructured env block at the top:

```js
  VENDOR_ATD_ENABLED,
  VENDOR_ATD_TIRES_ENABLED,
  VENDOR_ATD_BASE_URL,
  VENDOR_ATD_USERNAME,
  VENDOR_ATD_PASSWORD,
  VENDOR_ATD_CLIENT_ID,
  VENDOR_ATD_LOCATION_NUMBER,
  VENDOR_ATD_MARKUP,
  VENDOR_ATD_PAGE_SIZE,
  VENDOR_ATD_MAX_PAGES,
```

Add inside the `vendors: { ... }` object:

```js
          'atd-wheels': {
            enabled: VENDOR_ATD_ENABLED === 'true',
            baseUrl: VENDOR_ATD_BASE_URL,
            username: VENDOR_ATD_USERNAME,
            password: VENDOR_ATD_PASSWORD,
            clientId: VENDOR_ATD_CLIENT_ID,
            locationNumber: VENDOR_ATD_LOCATION_NUMBER,
            pageSize: parseInt(VENDOR_ATD_PAGE_SIZE ?? '500', 10),
            maxPages: VENDOR_ATD_MAX_PAGES ? parseInt(VENDOR_ATD_MAX_PAGES, 10) : undefined,
            // ATD ships wholesale cost only -- msrp/retail are 0.00 on every
            // product -- and pipeline/stage.ts drops any row with msrpUsd <= 0.
            // A malformed markup must NOT become 0, or the whole ATD catalog
            // is silently discarded; pricing.ts falls back to its default.
            pricing: { markupMultiplier: parseFloat(VENDOR_ATD_MARKUP ?? '1.4') },
          },
          'atd-tires': {
            enabled: VENDOR_ATD_TIRES_ENABLED === 'true',
            baseUrl: VENDOR_ATD_BASE_URL,
            username: VENDOR_ATD_USERNAME,
            password: VENDOR_ATD_PASSWORD,
            clientId: VENDOR_ATD_CLIENT_ID,
            locationNumber: VENDOR_ATD_LOCATION_NUMBER,
            pageSize: parseInt(VENDOR_ATD_PAGE_SIZE ?? '500', 10),
            maxPages: VENDOR_ATD_MAX_PAGES ? parseInt(VENDOR_ATD_MAX_PAGES, 10) : undefined,
            pricing: { markupMultiplier: parseFloat(VENDOR_ATD_MARKUP ?? '1.4') },
          },
```

Also extend the module-registration condition (currently `VENDOR_WHEELPROS_WHEELS_ENABLED === 'true' || VENDOR_WHEELPROS_TIRES_ENABLED === 'true'`) to include `|| VENDOR_ATD_ENABLED === 'true' || VENDOR_ATD_TIRES_ENABLED === 'true'`, or the module will not load for an ATD-only configuration.

- [ ] **Step 7: Document in `.env.template`**

```
# --- Vendor Sync (ATD / ATDConnect API) ---
# REST API rather than SFTP+CSV. Three secrets: username, password and a
# SEPARATE clientId header. Sandbox needs no allow-list; PRODUCTION access is
# released only after joint testing and sign-off with ATD.
# VENDOR_ATD_ENABLED=false
# VENDOR_ATD_TIRES_ENABLED=false
# VENDOR_ATD_BASE_URL=https://testws.atdconnect.com/rs/3_6/
# VENDOR_ATD_USERNAME=
# VENDOR_ATD_PASSWORD=
# VENDOR_ATD_CLIENT_ID=
# Ship-to location: scopes visibility, COST and INVENTORY. Discover it with an
# empty-criteria POST to location/location-by-criteria.
# VENDOR_ATD_LOCATION_NUMBER=
# ATD supplies wholesale cost ONLY (msrp/retail are 0.00 on every product),
# and the pipeline drops any row priced <= 0 -- so this markup is what makes
# the ATD catalog importable at all. 1.4 = cost + 40%.
# VENDOR_ATD_MARKUP=1.4
# VENDOR_ATD_PAGE_SIZE=500
# Dev only: cap the page count so a local pull isn't all 34k products.
# VENDOR_ATD_MAX_PAGES=2
```

- [ ] **Step 8: Run the full suite**

Run: `cd backend && pnpm test:sync && npx tsc --noEmit`
Expected: all green; test count risen by the ATD tests; tsc 0 errors.

- [ ] **Step 9: Commit**

```bash
git add backend/src/modules/vendor-sync/adapters backend/medusa-config.js backend/.env.template
git commit -m "feat(WB-131): register the ATD adapters and wire their configuration"
```

---

### Task 10: End-to-end dry run against the sandbox

**Files:**
- Modify: `backend/.env` (local only, gitignored) — set `VENDOR_ATD_ENABLED=true`, `VENDOR_ATD_MAX_PAGES=2`
- Modify: `docs/reference/atd-questions-for-vendor.md` — add the `nationwide` inclusivity question
- Modify: `docs/future/BACKLOG.md`, `docs/STATUS.md`

- [ ] **Step 1: Clear the stale-config trap**

```bash
rm -rf backend/.medusa/server
```

Medusa caches built config there. Without this, the new `vendors` block may not be seen and the run will behave as though ATD were never configured.

- [ ] **Step 2: Dry-run the wheels adapter**

Run: `cd backend && pnpm vendor-sync:dry-run atd-wheels`

Expected: a run id, a staged count, and **a non-zero applied-product count**. If it reports `0 staged` with skip reason `invalid-price`, Task 2 is not wired into `normalize` — that is the failure this whole plan is shaped around.

- [ ] **Step 3: Verify the staged rows carry real prices**

```sql
select part_number, (normalized->>'msrpUsd')::numeric as price,
       (normalized->>'totalQoh')::int as qoh,
       normalized->>'brand' as brand
from vendor_feed_staging
where vendor_code = 'atd-wheels' and deleted_at is null
order by created_at desc limit 10;
```

Note the mandatory `deleted_at is null` — every index on that table is partial, and omitting it seq-scans the whole table.

Expected: 10 rows, all with `price > 0`.

- [ ] **Step 4: Add the availability question to the vendor doc**

Append to the "Secondary questions" section of `docs/reference/atd-questions-for-vendor.md`:

```markdown
### 11. Is `nationwide` inclusive of `local` and `localplus`?

`availability` returns `local`, `localplus` and `nationwide`. The guide
describes `nationwide` as "quantity of product at all distribution centers
nationwide", which reads as including the local and local-plus DCs, but does
not say so explicitly.

**Question:** if a product shows `local: 3`, `localplus: 8`, `nationwide: 99`,
is the total available quantity 99 or 110?

**Why it matters:** we are currently taking the conservative reading to avoid
overselling stock we do not have.
```

- [ ] **Step 5: Update the docs**

Flip WB-131's status in `docs/future/BACKLOG.md` and add a STATUS.md active-work entry recording what the dry run measured (products staged, price range, stock coverage).

- [ ] **Step 6: Commit**

```bash
git add docs/
git commit -m "docs(WB-131): record the ATD sandbox dry-run result"
```

---

## Deferred — explicitly NOT in this plan

- **Ordering / fulfilment.** `submitPurchaseOrder` throws on both adapters. ATD's `place-order` needs the `consumerdata` drop-ship block, which the v3.6 SDK documents only as `{}`.
- **Meilisearch indexing of ATD products.** `buildSearchDocument` keys off wheel/tire shape, not vendor, so ATD products should index once they exist — but this needs verification with real ATD data before it can be claimed.
- **Finish normalization for ATD's vocabulary.** ATD returns `Grey/Anthracite`, `Polished/Machined` and a meaningless `More Colors`; our `normalizeFinish` has three buckets. Widening it is a WB-030 lockstep change across backend, storefront and the shared golden fixture, and deserves its own task once we see the real distribution.
- **The `runDateVendor` idempotency gap.** ATD publishes no feed date, so the "same feed = no-op" short-circuit cannot dedupe ATD runs. Acceptable for now; worth revisiting if run cost becomes a problem.
- **Retail price strategy.** Task 2 ships a flat configurable markup with a MAP floor. Per-brand or per-category margin rules are WB-024.


---

## Verification without a database (2026-08-24)

`backend/src/scripts/atd-verify.ts` runs **fetch → parse → normalize → staging gate**
against the live sandbox and performs **zero database writes**, so it can be run
safely while `.env` points at production. Measured:

| | atd-wheels | atd-tires |
|---|---|---|
| Fetched (2 pages) | 1,000 | 997 |
| Parsed | 1,000 | 997 |
| **Passed the staging gate** | **1,000** | **997** |
| Skipped | none | none |
| Normalize errors | 0 | 0 |
| Product groups | 141 | 106 |
| Price range | $95.99 — $1,218 (median $341.99) | $59.99 — $767.99 (median $296.99) |
| Facet health | bolt-canonical 999/1000 | size axis 997/997 |

The grouping ratios look right: ~7 variants per wheel product and ~9 sizes per tyre
product, which is the shape the wheel/tyre grouping models expect.

**One outlier:** 1 wheel of 1,000 produced no canonical bolt pattern. `bolt-pattern.ts`
passes an unparseable value through rather than blanking it, so that wheel is still
searchable by raw pattern — it just will not match a vehicle by canonical PCD. Not
chased further; it is 0.1% and the degradation is the designed one.

## Remaining for Task 10

1. Decide where the dry run should target (see status note above).
2. `rm -rf backend/.medusa/server` — the documented stale-config trap.
3. `pnpm vendor-sync:dry-run atd-wheels`, then confirm staged rows carry `price > 0`
   (remember `deleted_at is null`; every index on those tables is partial).
4. Add the `nationwide` question to the vendor doc — **done already**, it is question 11.
