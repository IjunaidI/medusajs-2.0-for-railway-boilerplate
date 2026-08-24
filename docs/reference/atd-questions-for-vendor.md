# ATDConnect integration — open questions

**To:** ATD Integrations (`ATDIntegrations@atd.com`)
**From:** Wheel Builds / Metroplex Wheels and Tires — Ahmad Haj
**Date:** 2026-08-23
**Re:** ATDConnect SDK v3.6 (doc control 3.6.1) — test-environment integration

| | |
|---|---|
| Company | Wheel Builds — METROPLEX WHEELS AND TIRES |
| Customer # | `519926` |
| Location # | `1208146` (325 S Belt Line Rd, Irving, TX 75060) |
| Environment | Test — `https://testws.atdconnect.com/rs/3_6/` |
| Test User ID | `metroplexapi` · Client ID `METROPLEX_WHEEL` |

---

## Where we are

We have read the v3.6 guide in full and successfully connected to the test
environment. Working so far:

- Authentication (Basic + `clientId` header) — **confirmed**
- `location/location-by-criteria` — returns our location `1208146`, servicing DC `605`
  plus 17 local-plus DCs
- `product/productcatalog` — returns **34,101 products** for our location, paginated,
  with specs, cost, availability and images

So we are past setup. The questions below are the things the documentation does not
answer, blocking us from finishing the build.

---

## Blocking questions

### 1. Retail / MSRP pricing — is it populated in production?

This is our most important question.

We sampled **200 `custom wheels`** and **199 `passenger tires`** from
`productcatalog` on the test environment and checked every price field:

| Field | Custom wheels | Passenger tires |
|---|---|---|
| `cost` | 200 / 200 | 199 / 199 |
| `msrp` | **0 / 200** | **0 / 199** |
| `retail` | **0 / 200** | **0 / 199** |
| `map` | **0 / 200** | 76 / 199 |

**Questions:**
- Are `msrp` and `retail` populated in the **production** environment, or is this the
  expected behaviour there too?
- Is `retail` something we configure ourselves on ATDOnline? If so, how?
- Is there any other field that carries a manufacturer list or suggested retail price?
- Is `map` populated more completely in production, particularly for wheels?

**Why it matters:** wholesale cost alone does not let us publish a storefront price. We
need to know whether ATD supplies pricing guidance or whether we must compute every
retail price ourselves.

### 2. `consumerdata` — the drop-ship block

`preview-order` and `place-order` both document a `consumerdata` object containing
`consumershipto`, `consumerbillto` and `consumerattributes`. In every parameter table
and every sample payload in the guide, all three appear as empty `{}`. The field-level
schema is never given.

**Questions:**
- Can you provide the field-level schema for `consumerdata`?
- Is this the mechanism for shipping an order **direct to an end consumer** rather than
  to our location?
- Are there prerequisites — account flags, a separate agreement, program enrolment —
  before drop-ship orders can be placed?

**Why it matters:** we sell online and ship to the customer's address, so this block is
central to how we would place orders.

### 3. Fitment service — how do we get access?

The guide lists a Fitment service (`vehicle-by-vin`, `vehicle-by-license-plate`,
`product-by-fitment`, `plus-size`, and the Y/M/M/T lookups) but marks it as requiring
additional permissions and a separate supplemental SDK.

**Questions:**
- What is required to obtain access — agreement, additional cost, minimum volume?
- Can we receive the supplemental documentation to evaluate it?

**Why it matters:** we currently license vehicle-fitment data from a third party. If
ATD's service covers the same ground we would rather consolidate onto yours.

### 4. Rate limits and concurrency

Appendix 3 instructs that catalog calls "must be made concurrently" but does not state
any ceiling.

**Questions:**
- What is the limit — requests per second, concurrent connections, or daily volume?
- Is there a preferred `pagesize`? We are using 500; the guide caps it at 1000.
- Is there an off-peak window you would prefer bulk catalog pulls to run in?

**Why it matters:** we want to size our sync schedule to sit comfortably inside your
limits rather than discover them by being throttled.

### 5. Incremental updates — is there a delta feed?

Today the only way we can see to refresh our catalog is to re-pull all 34,101 products.

**Questions:**
- Is there any way to request **only records changed since a given timestamp**?
- Is a push mechanism available (webhook or scheduled file drop) for price and
  inventory changes?
- If neither exists, how often do you recommend a full catalog pull?

**Why it matters:** a full re-pull every cycle is wasteful for both sides, and it puts
a hard floor on how fresh our inventory can be.

---

## Secondary questions

### 6. Brand entitlement — test vs production

Pulling the first 1,499 `custom wheels` in the test environment returns 20 brands:
Advanti Racing, Black Rock, Boyd Coddington, Bravado, Cragar, Dropstars Trail Series,
Edge Off Road, Focal, Gear Off Road, Konig, Mamba, Maxxim, Mickey Thompson, Motiv,
Motiv Off Road, OE Performance, Pacer, Platinum, TIS and Ultra. Tire brands include
Michelin, Continental, BFGoodrich, Uniroyal, Hercules and Vogue.

**Questions:**
- Is the test account brand-restricted, or does this reflect our actual entitlement?
- What is the full list of wheel brands available to customer `519926` in production?
- Are there brands we are eligible for but not currently enabled on?

**Why it matters:** we size merchandising and landing pages around the brands we can
actually list, so knowing the production set up front avoids building for a catalog
that turns out different.

### 7. Higher-resolution images

`productcatalog` returns three image sizes; the largest measures 250×250 pixels.

**Question:** is higher-resolution product imagery available through any other endpoint
or feed? Our product pages need roughly 1000px on the long edge.

### 8. `productcatalog` in production

`productcatalog` is documented only in Appendix 3 rather than in the Product Search
chapter.

**Question:** please confirm it is enabled for our account in **production** as well as
test, since our whole catalog build depends on it.

### 9. `onhand` inventory

The guide notes that `onhand` (our own stock) can only be used "with prior coordination
with ATD."

**Question:** what does that coordination involve, and is it worth enabling for us?

### 10. Shipping thresholds

`preview-order` can return a `thresholdmessage` for accounts configured with shipping
thresholds.

**Question:** is our account configured for these, and if so what are the thresholds?

### 11. Is `nationwide` inclusive of `local` and `localplus`?

`availability` returns `local`, `localplus` and `nationwide`. The guide
describes `nationwide` as "quantity of product at all distribution centers
nationwide", which reads as including the local and local-plus DCs — but we
found data that contradicts that reading.

Across 399 sampled products in the test environment, 90 carried local or
local-plus stock, and **18 of those reported a `nationwide` figure lower than
`local + localplus`**:

| `atdproductnumber` | `local` | `localplus` | `nationwide` |
|---|---|---|---|
| `A101220` | 0 | 75 | 25 |
| `A101219` | 0 | 28 | 24 |
| `A108803` | 0 | 54 | 17 |
| `A176337` | 0 | 2 | **0** |

**Questions:**
- What is the precise relationship between the three figures? Does
  `nationwide` exclude the local-plus DCs rather than include them?
- For `A176337`, which reports `localplus: 2` but `nationwide: 0` — are those
  2 units orderable?
- Given `local: 3`, `localplus: 8`, `nationwide: 99`, what is the total
  quantity we can actually sell: 99, or 110?

**Why it matters:** we are currently taking the most conservative reading
that is consistent with the data, which means we may be under-advertising
available stock. A definitive answer would let us list more inventory.

### 12. Path to production

**Question:** what is the process and expected timeline to move from test to production
credentials? What testing would you like to see from us, and is there a specific
sign-off checklist we should be working through?

---

*Prepared from ATDConnect SDK v3.6, doc control 3.6.1 (published 2026-04-10). Test
credentials received 2026-08-13. Findings above were measured against the test
environment on 2026-08-23.*
