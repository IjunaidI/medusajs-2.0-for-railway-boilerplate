# ATDConnect API — working reference

> **Source:** *ATDConnect Ship-To-Store (STS) REST API Technical Guide*, doc control
> `3.6.1`, published 2026-04-10, covering **ATDConnect version 3.6** (102 pages).
> © American Tire Distributors.
>
> **Why this file exists:** the source PDF is large and slow to re-open. This is the
> distilled, implementation-facing subset — everything needed to build a second
> vendor-sync adapter — so nobody has to page through the original again.
>
> **Vendor #2.** Vendor #1 (WheelPros) delivers a CSV over SFTP; ATD is a REST API.
> The pipeline shape (`fetch → stage → diff → apply`) is unchanged — only the fetch
> stage differs. See [`vendor-sync-implementation`](vendor-sync-implementation.md).

---

## 1. The one call that matters most

**`POST /product/productcatalog`** returns attributes, specs, pricing *and* inventory
for every product the account can buy, paginated. It is the direct analogue of the
WheelPros CSV feed and should be the backbone of the adapter.

```
Production  https://ws.atdconnect.com/rs/3_6/product/productcatalog
Sandbox     https://testws.atdconnect.com/rs/3_6/product/productcatalog
```

```jsonc
// Request
{
  "locationnumber": "118424",   // REQUIRED
  "pagenumber": 1,              // REQUIRED, 1-based
  "pagesize": 500,              // REQUIRED, 1..1000 — DO NOT EXCEED 1000
  "brand": ["Falken", "Toyo"],           // optional filter (array)
  "productgroup": ["Light truck tires"]  // optional filter (array)
}
```

The response carries `"page"` and `"totalpages"` — loop until `page === totalpages`.

> ⚠️ **This endpoint is documented only in Appendix 3**, not in the Product Search
> service chapter. The main chapter instead pushes a **3-step** cache build
> (`/brands` → `/styles` → `/product-by-criteria` per brand+style). That path is far
> chattier. Prefer `productcatalog`; keep the 3-step as fallback if ATD restricts it
> per-account.

### Response shape (one product)

```jsonc
{
  "atdproductnumber": "007122",   // ATD's own SKU — unique, alphanumeric + '.'
  "mfgproductnumber": "007122",   // manufacturer part no — NOT unique across brands
  "brand": "Firestone",
  "brandid": "228278",
  "style": "Performer EVO",
  "styleid": "615097",
  "productgroup": "farm tires",
  "description": "420/85R30 140D FRS PERFORMER EVO R-1W",
  "discontinued": false,
  "replaced": false,
  "price": {
    "retail": 0.00,      // only if configured via ATDOnline
    "fet": 0.00,         // federal excise tax
    "map": 0.00,         // minimum advertised price (0/absent if mfr didn't supply)
    "msrp": 0.00,        // (0/absent if mfr didn't supply)
    "cost": 890.71,      // OUR wholesale cost
    "discountpct": 0.00
  },
  "availability": {
    "local": 0,          // local DC
    "localplus": 0,      // adjacent DCs
    "nationwide": 11,    // all DCs
    "onhand": 0,         // dealer's own stock — needs prior ATD coordination
    "sthinventory": 11   // ship-to-home eligible qty
  },
  "images": {},          // often EMPTY here — see section 6
  "productspecs": { /* varies by product group — see section 5 */ },
  "rebates": [],
  "privatebrand": false,
  "preferredbrand": false,
  "flaggedbrand": false,
  "valuebuysproduct": false,
  "discountflag": "N",
  "pricewithvendordiscount": 890.71
}
```

**Errors seen on this endpoint:**
- `Invalid Page Number. Page Number must not be greater than totalPageCount: 1000`
- `Invalid Page Number. Page Number must be greater than 0`
- `java.lang.ArithmeticException: / by zero` — raw stack leak; treat as a hard failure

---

## 2. Environments, auth and headers

```
Production  https://ws.atdconnect.com/rs/3_6/<service>/<method>
Sandbox     https://testws.atdconnect.com/rs/3_6/<service>/<method>
```

**HTTP Basic auth** — not OAuth, no token exchange, no refresh.

```
Authorization: Basic base64(username:password)
Content-Type: application/json
Accept: application/json
Accept-Language: en-US
clientId: <CLIENT_ID>          # issued by ATD, separate from the password
```

Three secrets: **username**, **password** (case-sensitive), **clientId**.

> **Production access is gated.** Sandbox needs only valid credentials + clientId.
> Production is released *only after joint testing and mutual sign-off with ATD* —
> no client gets production credentials before ATD signs off. Plan for a sandbox
> build-out phase.

### Common auth/location errors

| Condition | Response |
|---|---|
| Bad username / password / clientId | `{"error":"401","message":"Unable to authenticate User's Credentials…"}` |
| Invalid location | `{"errorMessage":"…Failure to initialise handler Please enter a valid location"}` |
| User lacks access to that location | `{"errorMessage":"…The user making this call does not have access to this location."}` |

Note the response shape is **inconsistent** — sometimes `error`+`message`, sometimes
`errorMessage`. Any error parser must handle both.

---

## 3. `locationnumber` is mandatory and load-bearing

Nearly every call requires `locationnumber` — a specific **ship-to location** of the
dealer (us). It determines:

- which **brands and products** are visible (ATD applies per-account access rules),
- **cost** (pricing is per-location),
- **inventory** (local / localplus are relative to that location's DC).

There is no "global catalog" call. **We must know our location number before anything
works**, and if Wheel Builds ever has more than one ship-to location, the catalog must
be built per location.

---

## 4. Product groups — 11 of them, split into two spec families

Attributes from different families **cannot be mixed in one search** (e.g. searching
`passenger tires` with `wheeldiameter` throws).

| Family | Product groups |
|---|---|
| **Tire specs** | `passenger tires`, `light truck tires`, `medium truck tires`, `small tires`, `boat trailer tires`, `farm tires`, `industrial tires`, `trailer tires`, `otr,grader,em tires` |
| **Wheel specs** | `ag wheels`, `steel wheels`, `custom wheels` |
| **Other** | `supplies`, `tire repair`, `tools`, `tubes and flaps`, `wheel accessories` |

⚠️ Product group values are **case-sensitive** in requests.

**For Wheel Builds the relevant groups are `custom wheels` (+ maybe `steel wheels`)
and the passenger/light-truck tire groups.** Filtering `productcatalog` by these
avoids pulling farm/OTR/industrial stock we will never sell.

---

## 5. `productspecs` — the fields we actually map

Sending an empty `"productspec": {}` in a request returns **all** available keys. Not
every key is present on every product; ATD returns what it has.

### Wheel keys → our model

| ATD key | Example | Maps to |
|---|---|---|
| `size` | `"17x7.5"` | diameter × width (our format `18X9`) |
| `wheeldiameter` | `"17"` | `diameter` (inches) |
| `wheelwidth` | `"7.5"` | `width` (inches) |
| `boltpattern1`, `boltpattern2` | `"4 x 112"`, `"5x4.50"` | bolt patterns — **multi-pattern, numbered keys** |
| `boltcircle` | `"multi"` | bolt-circle descriptor |
| `hubbore` | `"73.00"` | `centerBoreMm` (mm) |
| `offset` | `"+42"` | `offsetMm` (mm, signed) |
| `backspacing` | `"5.90"` | backspacing (inches) |
| `atdfinish` | `"anthracite"` | generic finish → `normalizeFinish` |
| `mfgfinish` | `"anthracite grey w/diamond cut and clear coat"` | raw finish label |
| `loadrating` | `"1400"` | `loadRatingLb` |
| `material` | `"aluminum"` | construction |
| `numberoflugholes` | `"5"` | lug count |
| `lugnuttype` | `"Cone seat"` | — |
| `hubcentricflag`, `hubcentricringincludedflag`, `hubcover` | `"y"` / `"n"` | — |
| `staggeredflag` | `"y"` | staggered fitment |
| `replacementcappartnumber` | `"cap-216s"` | — |
| `shippingweight` | `"25"` | weight (lb) |
| `productlength` / `productwidth` / `productheight` | | package dims |
| `countryoforigin` | `"china"` | metadata |
| `upc` | | metadata |
| `offsetdescription`, `lipwidth`, `specialnotes` | | — |

### Tire keys → our model

| ATD key | Example | Maps to |
|---|---|---|
| `size` | `"225/45r17xl"` | canonical size (our `205/60R15` format) |
| `tirewidth` | `"225"` | section width (mm) |
| `aspectratio` | `"65"` | aspect ratio |
| `rimdiameter` | `"22.5"` | rim diameter (inches) |
| `loadindex` | `"142"` | load index |
| `speedrating` | `"D"` | speed rating |
| `radialbiasflag` | `"R"` | construction |
| `loadrange` | `"M"` | load range |
| `tireply` | `"xl"` | ply rating |
| `sidewall` / `sidewalldescription` | `"BW"` / `"Black Wall"` | sidewall |
| `winterdesignation` | `summer` \| `winter` \| `3 peak mt. snowflake` \| `all other` | season |
| `seasonaldesignation` | `"All Season"` | season |
| `runflat` | `"N"` | run-flat |
| `minrimwidth` / `maxrimwidth` | `"6.5"` / `"8.5"` | fitment window |
| `overalltirediameter`, `outerdiameter` | `"45.3"` | — |
| `singlemaxloadlbs` / `dualmaxloadlbs` | `"12800@130"` | load @ pressure |
| `maxtirepressure` | `"130"` | PSI |
| `treaddepth` | `"10.2"` | 1/32 inch |
| `treadwear`, `tractionrating`, `temperaturerating`, `utqgl` | `"540"`, `"a"`, `"a"`, `"260AA"` | UTQG |
| `rpm` | `"494"` | revs/mile |
| `mileagewarranty` | `"55K"` | miles (US) / km (CAN) |
| `smartwaydesignation`, `tubelessflag`, `splcode`, `specialnotes` | | — |

> **Values are lowercase in search keys but mixed-case in responses** (`"BW"` vs
> `"black wall"`, `"R"` vs `"r"`). Normalise on both sides.

---

## 6. Images — better than the PDF implies

> **Corrected 2026-08-23 by live sandbox probe.** The PDF's samples show
> `"images": {}` and its response table names the inner key `images`. **Both are
> wrong in practice.** See section 20.

`productcatalog` returns **all three sizes unprompted** — no `options.images` block
needed. Every product sampled had them (399/399 across wheels and tyres).

```jsonc
"images": {
  "thumbnail": { "image": [ { "id": 1, "url": "https://images.atdonline.com/…" },
                            { "id": 2, "url": "…" } ] },
  "small":     { "image": [ … ] },
  "large":     { "image": [ … ] }
}
```

> ⚠️ **The inner key is `image` (singular), not `images`.** The PDF's response table
> says `images`. Code against `images.<size>.image[]`.

There can be **more than one image per size** (`id: 1`, `id: 2`, …). Pick deliberately;
do not assume index 0 is canonical.

| Size | Documented | **Measured** |
|---|---|---|
| `thumbnail` | 50×50 | 50×50 (2.1 KB) |
| `small` | 138×138 | 138×138 (9.9 KB) |
| `large` | 250×250 | **250×250 (29 KB)** |

**The 250×250 ceiling is real** — measured off the actual JPEG headers, not just the
docs. That is small for a PDP hero next to WheelPros CDN art, and it is the one image
concern that survives contact with the live API. Host is `images.atdonline.com`
(Akamai), and URLs resolve.

Images are **style-level, not per-SKU**, so every finish of a style may share one
image — our per-finish PDP imagery (WB-059) assumes per-variant URLs.

**⚠️ Our WB-115 image-reachability gate must still run against ATD URLs** — a first
probe returned a transient connection failure that succeeded on retry, which is
exactly the fail-open case that gate is built for (only 404/410 marks an image dead).

---

## 7. Inventory semantics — differs from WheelPros

`availability` has five buckets, not a per-warehouse table:

| Field | Meaning |
|---|---|
| `local` | local DC |
| `localplus` | selected adjacent DCs |
| `nationwide` | all DCs |
| `onhand` | dealer's own stock — **needs prior ATD coordination** |
| `sthinventory` | ship-to-home eligible |

**"Inventory values fluctuate frequently. Inventory captured at the beginning of the
day cannot be assumed accurate at the end of the day."** ATD explicitly recommends
re-checking availability at the moment of user interest (product view / search), not
relying on the cache.

**Cost, by contrast, does *not* change during the day** — ATD says fetch cost once at
the start of the day and omit it from later calls to reduce response time.

That split maps neatly onto our existing design: a **12-hourly full sync** (cost +
attributes) and a **3-hourly stock tick** (availability only).

### Lighter availability-only call

**`POST /product/product-availability`** — quantities only, no product detail.

```jsonc
{ "locationnumber": "1139496", "criteria": { "atdproductnumber": ["1014364"] } }
```

Returns `{ "locationnumber", "products": [ { local, localplus, nationwide, onhand,
atdproductnumber, brand, mfgproductnumber } ] }`.

Good candidate for the 3-hourly stock tick and for a pre-checkout stock preflight.

---

## 8. Ordering (for later — we are not placing ATD orders yet)

```
Production  https://ws.atdconnect.com/rs/3_6/order
Sandbox     https://testws.atdconnect.com/rs/3_6/order
```

| Method | Purpose |
|---|---|
| `POST /preview-order` | Validate + get totals/tax/delivery. **Not** a prerequisite for placing. |
| `POST /place-order` | Submit for processing |
| `POST /order-status` | Header-level status |
| `POST /order-status-detail` | Full detail |

### Fill-or-Kill / Fill-and-Kill — the important semantics

`fillkill` = `fok` | `fak`. Settable at **order level OR line level, never both**.

| | Order level | Line level |
|---|---|---|
| `fok` | any unavailable item ⇒ **entire order cancelled** | unavailable line removed **entirely**, even if partially fillable |
| `fak` | unavailable items dropped, rest processed (incl. partials) | all available qty processed, incl. partials |
| *omitted* | shortfall is **backordered**, sourced from localplus/nationwide | |

> For a dropship storefront, `fok` at line level is usually safest: never silently
> backorder a customer's wheel. **This is a business decision to confirm.**

### Sourcing controls

- `localplus` (default **true**) — allow filling from adjacent DCs, no extra cost, slightly slower.
- `quickship` (default **false**) — expand to nationwide DCs. **Incurs freight charges**, 3–5 day delivery.

| Desired sourcing | Settings |
|---|---|
| Local only | `localplus=false`, `quickship=false` |
| Local + localplus | `localplus=true`, `quickship=false` |
| Local + localplus + nationwide | `localplus=true`, `quickship=true` |

*(The PDF's own table has a typo here — it lists `quickship = false` for the
nationwide row, contradicting the surrounding prose. `true` is correct.)*

### Order request essentials

```jsonc
{
  "locationnumber": "118424",
  "vehicleid": "3508",         // optional, validates add-ons against the vehicle
  "order": {
    "customerponumber": "…",   // optional, <=50 chars, echoed back — use OUR order id
    "customercomment": "…",    // optional, <=255 chars, special chars allowed
    "needbydate": "2026-07-29",// optional, YYYY-MM-DD, min +2 days, cannot be pickup, must be fok
    "fillkill": "fok",
    "pickup": false,
    "localplus": true,
    "ordertype": "d",          // dealer
    "shippingmethod": "cheapest_freight",  // header OR lines, NOT both
    "lineitems": [
      { "cartlinenumber": "1", "atdproductnumber": "A209652", "quantity": 1,
        "fillkill": "fok", "quickship": 1 }
    ]
  }
}
```

`cartlinenumber` — either we assign it, or ATD numbers from 1. If omitted in
`preview-order`, responses come back with `cartlinenumber: 0`. **Assign our own** so
we can reconcile lines to our order items.

`customerpartnumber` may replace `atdproductnumber` on a line, but only if we have
coordinated our part numbers with ATD in advance.

---

## 9. Full service inventory (9 services, 39 methods)

Only the ones we are likely to touch are detailed above.

| Service | Base | Methods |
|---|---|---|
| **Location** | `location` | `POST /location-by-criteria`, `GET /distribution-center/{dc}`, `GET /cut-off-times/{loc}` |
| **Delivery** | `delivery` | `POST /route/delivery-days`, `GET /next-delivery-date/{loc}`, `POST /shipping-methods` |
| **Message** | `messages` | `GET /messages/{loc}`, `PUT /messages/{loc}/{id}` |
| **Product Search** | `product` | `POST /brands`, `POST /styles`, `POST /product-by-criteria`, `POST /product-by-keyword`, `GET /product-availability/…`, `POST /staggered-pair`, `POST /value-buys`, **`POST /productcatalog`** |
| **Rebates** | `rebates` | `GET {loc}` |
| **Marketing** | `marketing` | `POST /marketing-info`, `GET /marketing-programs/{loc}` |
| **Order** | `order` | `POST /preview-order`, `POST /place-order`, `POST /order-status`, `POST /order-status-detail` |
| **Returns** | `rma-return` | `POST get-returnable-quantity`, `POST get-rmafee`, `POST /place-rma` |
| **Fitment** 🔒 | `fitment` | `/installation-spec`, `/addons`, `/product-by-fitment`, `/vehicle-by-license-plate/{state}/{plate}`, `/vehicle-by-vin/{VIN}`, `/vehicle-by-vehicleid/{id}`, `/year`, `/make`, `/model`, `/trim`, `/trim-option`, `/plus-size` |
| **Approvals** 🔒 | `approvals` | `GET /order-approval-status/{loc}`, `POST /order-approval/approve-order` |

🔒 **Fitment and Approvals need additional permissions and a separate supplemental
SDK** — not covered by this document.

> **The Fitment service is strategically interesting.** It offers VIN, licence-plate
> and Y/M/M/T vehicle lookup plus `product-by-fitment`. We currently pay
> wheel-size.com for the equivalent. Worth evaluating as a replacement or
> cross-check — **but it is gated, so ask ATD for access early** if we want it.

---

## 10. Notes that will bite during implementation

- **Concurrency is expected.** ATD explicitly says the cache-build calls "must be made
  concurrently" — don't serialise brand-by-brand.
- **Per-customer access rules.** If an app serves multiple ATD customers, the whole
  catalog build must be repeated per customer. We are one customer, one location —
  but don't hardcode assumptions that break that.
- **`mfgproductnumber` is NOT unique across brands.** Always pair it with `brand`.
  `atdproductnumber` is the only globally unique key — **use it as our vendor SKU**.
- **`discontinued` and `replaced` are booleans on every product** — feed them straight
  into our existing discontinue path.
- **Wildcards** `*` are allowed on `atdproductnumber` / `mfgproductnumber` (min 4
  alphanumerics) and at the *end* of tire `size` values.
- **Key names are case-sensitive** and must match the doc exactly.
- **`styleid` beats `style`.** Searching by style *name* returns fuzzy matches;
  `styleid` returns exact ones.
- Prices are **plain JSON numbers in dollars** (`890.71`) — matches our
  dollars-in-Medusa convention; no cents conversion at ingest.

## 11. Contacts

| Purpose | Address |
|---|---|
| Enhancements / feedback | `ATDIntegrations@atd.com` |
| Technical support / outages | `SupportATDConnect@atd.com` |

---

## 12. Location service — how we find our `locationnumber`

```
Production  https://ws.atdconnect.com/rs/3_6/location/
```

### `POST /location/location-by-criteria`

> **Call this first, with an empty body.** "It is also possible to return all
> available locations by not specifying any request criteria." That is the
> bootstrap: we do not need ATD to tell us our location number out-of-band.

```jsonc
// Request — omit "criteria" entirely to list every location we can see
{ "criteria": { "locationnumber": "118424" } }
```

Filterable criteria keys: `locationnumber`, `storenumber` (our own store no., must be
registered with ATD first), `customernumber`, `locationname`, `phonenumber`,
`address`, `city`, `state`, `zipcode`, `servicingdc`.

```jsonc
// Response
{ "locations": [ {
  "locationnumber": "118424",
  "locationname": "ATDOnline Pro Demo",
  "customernumber": "176238",          // one customer -> many locations
  "address": { "address1", "address2", "address3", "city", "state", "zipcode", "plus4" },
  "servicingdc": "070",                 // 3-char id of OUR local DC
  "localplusdcs": ["040","132","085", ...],  // the DCs behind `availability.localplus`
  "locationLogoURL": "…",
  "locationattributes": []
} ] }
```

`servicingdc` + `localplusdcs` are what give the `availability.local` /
`availability.localplus` numbers their meaning — worth storing on the vendor record.

### `GET /location/distribution-center/{servicingdc}`

Returns `{ servicingdc, phonenumber, address{...} }` for a DC. Useful for showing a
real ship-from origin.

### `GET /location/cut-off-times/{locationnumber}` — delivery-promise data

```jsonc
{ "location": "118424", "cutofftimes": [
  { "sourcetype": "LOCAL",     "cutofftime": "02:00-04:00",
    "cutoffdate": "2020-04-07T04:00:00Z", "deliverdate": "2020-04-07T04:00:00Z" },
  { "sourcetype": "LOCALPLUS", "cutofftime": "12:00-04:00",
    "cutoffdate": "2020-04-09T04:00:00Z", "deliverdate": "2020-04-10T04:00:00Z" }
] }
```

**`cutofftime` is not a plain clock time.** The format is
`(UTC time) - (hours the DC is behind UTC)`, i.e. `02:00-04:00` = 02:00 UTC at a DC
four hours behind UTC. Parse it as two parts, do not `Date.parse` it.

Order before `cutofftime` on `cutoffdate` ⇒ delivery by `deliverdate`. **This is the
real source for an "order within X hours for delivery Tuesday" badge** — no guessing.

Error: invalid location ⇒ `Failure to initialize handler Please enter a valid location`.

---

## 13. Delivery service — shipping options and freight cost

```
Production  https://ws.atdconnect.com/rs/3_6/delivery/
```

| Method | Returns |
|---|---|
| `POST /route/delivery-days` `{locationnumber}` | `{ deliverydays: { deliveryday: ["Monday", …] } }` — which weekdays the route truck serves us |
| `GET /next-delivery-date/{locationnumber}` | next calendar delivery date |
| `POST /shipping-methods` | per-source shipping options + **freight cost** |

### `POST /delivery/shipping-methods` — the useful one

```jsonc
// Request
{ "locationnumber": "118424", "atdproductnumber": "90000020262", "quantity": "10" }
```

```jsonc
// Response — note ATD may SPLIT a quantity across DCs
{ "atdproductnumber": "90000020262", "sources": [
  { "sourcedc": "070", "sourcedcname": "CHARLOTTE NC", "sourcetype": "LOCAL",
    "quantity": "8", "status": "FILLED",
    "shippingmethod": [ { "name": "ATD Route Truck", "freightcost": "0.00",
                          "expecteddeliverydate": "2020-04-30T04:00:00Z" } ] },
  { "sourcedc": "013", "sourcedcname": "KNOXVILLE TN", "sourcetype": "NATIONAL",
    "quantity": "2", "status": "FILLED",
    "shippingmethod": [ { "name": "Lowest Cost", "freightcost": "0.00", … },
                        { "name": "Two Day Air", "freightcost": "65.46", … },
                        { "name": "One Day Air", "freightcost": "101.33", … } ] }
] }
```

Three traps:

1. **`status: "FILLED"` does NOT mean an order was placed.** The PDF calls this out
   explicitly. It means "this DC can fill this much".
2. **The response key is `shippingmethod` (singular)** in the sample payload even
   though the parameter table calls it `shippingmethods`. Code against the sample.
3. **`freightcost` is a STRING of dollars** (`"65.46"`), while `price.cost` on a
   product is a JSON *number* (`890.71`). Inconsistent — coerce both.

Local route-truck freight is `0.00`; national air is real money. If we ever surface
ATD shipping to customers, quote from here rather than a flat rate.

---

## 14. Message service — operational alerts

```
GET  /rs/3_6/messages/{locationnumber}      # list
PUT  /rs/3_6/messages/{locationnumber}/{id} # mark read
```

```jsonc
{ "messages": [ {
  "messageid": 8808970889677,
  "isalert": false,        // true = ALERT, false = message
  "isread": true,
  "subject": "…",          // messages only
  "description": "…",      // alerts only
  "body": "<p>…",          // messages only — HTML, comes HTML-ESCAPED
  "datefrom": "2020-05-25", "dateto": "2020-05-26",
  "attachments": [ { "attachment": [ { "filename": "…pdf", "fileurl": "https://…" } ] } ]
} ] }
```

**Alerts are worth polling.** They carry *"DC closures due to weather, cancelled
routes, holiday closure reminders"* — exactly the things that would otherwise show up
as an unexplained inventory or fulfilment anomaly. Cheap to log `isalert: true`
messages into the vendor-run record so a weird sync has an explanation attached.

Note the doc's own sample JSON here is malformed (curly quotes, unbalanced braces,
`&amp;nbsp;` double-escaping) — do not copy it verbatim as a fixture.

## 15. `product-by-criteria` — the fallback path, and the `options` node

`POST /rs/3_6/product/product-by-criteria`. Every search key goes inside a `criteria`
object; what comes back is controlled by a sibling `options` object.

```jsonc
{
  "locationnumber": "118424",
  "criteria": {
    "brand": ["Michelin"],
    "productgroup": ["medium truck tires"],
    "productspec": {}            // {} = return ALL available spec keys
  },
  "options": {
    "availability": { "local": 1 },                 // omit the rest to shrink the response
    "price": { "cost": 1, "retail": 1, "specialdiscount": 1,
               "fet": 1, "map": 1, "msrp": 1 },
    "images": { "large": "true" }                   // thumbnail | small | large
  }
}
```

> ⚠️ **`product-by-criteria` has NO pagination.** `pagenumber` / `pagesize` /
> `totalpages` exist **only** on `productcatalog`. That is the real reason the 3-step
> path is a fallback rather than the primary: it can only be bounded by narrowing
> criteria (brand × style × product group), not by paging.

**`options` is a response-shaping toggle, and it is worth using.** Every price and
availability field is opt-in. Two consequences:

- The full-sync call should ask for everything once; the **3-hourly stock tick should
  ask for availability only** (ATD's own advice: cost is stable all day, so exclude it
  after the first pull and the response gets smaller and faster).
- `map` and `msrp` **silently omit** rather than return `0` when the manufacturer never
  supplied them. Do not treat "key missing" as "price is zero".

### Valid search-key combinations

Keys are grouped into product-number keys, global product-data keys, and productspec
keys — and not every combination is legal. Documented working combinations for wheels:

| Combination | Purpose |
|---|---|
| `productgroup` + `wheeldiameter` | wheels of a given diameter |
| `productgroup` + `boltpattern` | wheels by bolt pattern (`"4x112"`) |
| `productgroup` + `numberoflugholes` + `boltcircle` | bolt pattern expressed as its two halves |
| `brand` + `styleid` | exact style match (**`styleid` beats the style name**) |

`boltcircle` is a **bare number in either unit** — `4.50` (inches) or `120` (mm). The
API does not disambiguate; we must infer the unit by magnitude.

Tire-only searchable flags: `asymmetrical`, `directional`, `runflat` (all
`1`/`"true"`/`0`/`"false"`), and `size` (`"205/60R15"`).

### More spec keys than section 5 lists

Section 5 covers what we would map. The full key set is larger and includes families
we will probably ignore: `wheelvalvestems*` (7 keys), `wheelweights*` (3 keys),
`winterstudsize`, `setcode`, `setflapflag`, `settubesandflapflag`, `assemblyflag`,
`itemsubgroup`, `oemarkings`, `tirewheelsize`, `speedmaxtirepressure`.

Two corrections to note:

- **`boltpattern1` … `boltpattern4`** — up to **four** bolt patterns per wheel, not two.
  A multi-fit wheel must contribute *all* of them to our `bolt_patterns` facet.
- **`utqgl` is NOT a valid search key on its own.** It is the composite of
  `temperaturerating` + `tractionrating` + `treadwear`. Searching it throws.

### `breakdownqty` — availability by delivery date

Richer than the five flat buckets in section 7, and only returned when asked for:

```jsonc
"breakdownqty": {
  "pickup":   { "deliveryDate": "2026-03-16", "qty": 0 },   // collect at local DC
  "today":    { "deliveryDate": "2026-03-16", "qty": 0 },
  "tomorrow": { "deliveryDate": "2026-03-17", "qty": 8 },
  "multiday": [ { "deliveryDate": "2026-03-18", "qty": 4 } ],  // ARRAY — next 2-3 days
  "national": { "qty": 80 }                                   // courier, 3-5 days, NO date
}
```

**This is the best delivery-promise source in the whole API** — a real per-date
quantity, not a static lead time. Note the shape is inconsistent: `multiday` is an
array, `national` has no `deliveryDate`, the rest are single objects with one.

Also on the response but not in section 1's sample: `specialdiscount` (a *fraction* —
`0.07` = 7% off, **not** a percentage), and `marketingprograms[]`.

### Scale — what a full catalog pull actually costs

The PDF's own worked examples, at `pagesize: 500`:

| Query | `totalpages` | ≈ products |
|---|---|---|
| Unfiltered (whole catalog for one location) | **74** | **~37,000** |
| 3 brands × `Light truck tires` | 6 | ~3,000 |

So a full sync is on the order of **74 sequential-ish requests**, not thousands. That
is comfortably within a 12-hourly cron. Filtering to `custom wheels` + passenger/light
-truck tires will cut it further.

---

## 16. The other Product Search methods

### `POST /product/product-by-keyword` — free-text search

```jsonc
{ "locationnumber": "118424",
  "keywords": "Michelin Defender",
  "availabilty": "local",        // sic — ATD's own sample MISSPELLS availability
  "options": { "productspec": { "size": "" },   // "" = include this key in the response
               "availability": { "local": 1 } } }
```

Rules, and they matter:

- **Minimum 4 alphanumeric characters.** Shorter ⇒
  `product.keywords.length=The length of the search term should be at least 4.`
- Words are space-separated. Wildcard `*` allowed.
- **Matching is fuzzy and loose: ATD returns results if it matches at least 2 of the
  words, silently ignoring any word that does not match.** `"2055516 Falken wheels"`
  matches on the first two and drops `wheels`. `"2055516 medium Pacer"` returns
  nothing because zero words matched.
- The `availability` filter accepts only `Local`, `LocalPlus`, `Nationwide`, `All` —
  anything else ⇒ `product.criteria.invalidavailability`.

> ⚠️ **Do not put this behind our storefront search box.** The PDF's own worked
> example searches `"20555* Falken"` and the **first result is a Michelin** — because
> `20555` matched an ATD product number and `Falken` was ignored. Our search is
> Meilisearch over our own indexed catalog (WB-126), and it should stay that way.
> This endpoint is for internal/admin lookup at most.

### `POST /product/staggered-pair` — matched front/rear sets

```jsonc
{ "locationnumber": "118424", "frontsize": "2254018", "rearsize": "2553518",
  "productgroup": "passenger tires" }
```

Returns matched pairs for staggered fitments. **Note the size format here is
digits-only (`2254018` = 225/40R18)** — different from the `205/60R15` format used by
the `size` spec key. Directly useful if we ever build a staggered tire/wheel package
builder; the wheel side already carries a `staggeredflag` spec.

### `POST /product/value-buys` — promo products

`{ "locationnumber": "…", "options": {…} }` → only products with `valuebuysproduct:
true`. **Value buys vary by location.** A ready-made merchandising feed for a "Deals"
row, sourced from the vendor rather than hand-curated.

### `POST /product/brands` and `POST /product/styles`

The first two legs of the 3-step fallback. `styles` accepts an `options.images` block
and **does return style-level images** — which is the most likely place to get imagery
if `productcatalog` keeps returning `"images": {}` (see section 6).

```jsonc
{ "locationnumber": "118424", "brand": "Michelin",
  "options": { "images": { "large": "true" } } }
// -> { brand, productgroups: [ { productgroupname, styles: [ { id, name }, … ] } ] }
```

`styles[].id` is the `styleid` to feed back into `product-by-criteria`.

---

## 17. Orders in detail — responses, status and tracking

### `preview-order` vs `place-order`

Same request body. `preview-order` validates and returns **calculated totals, tax and
delivery data** without committing; it is explicitly **not** a prerequisite for
placing. Two things exist only on preview:

- **`thresholdmessage`** — e.g. *"Add 4 tire(s) or $400 to your cart to qualify for
  free shipping on your Local and Local Plus items."* Only present if our account has
  shipping thresholds configured. Real free-shipping-progress copy, from the vendor.
- `cartlinenumber` comes back as **`0` for every line** if we did not assign our own.

### `cartlinenumber`

Either ATD numbers the lines from 1 in cart order, or we assign them. It round-trips
through `preview-order`, `place-order` **and** `order-status-detail`. **Assign our
own, keyed to our Medusa line-item ids** — it is the only stable join back to our
order.

### `addons` — install kits

An order line may carry `addons: [{ cartlinenumber, atdproductnumber, quantity }]` —
products designed to fit a specific parent product (the PDF's example is *"install kit
for a wheel"*). **Addons require `vehicleid`**, which comes from the gated Fitment
service. ATD will try to ship an addon with its parent so they arrive together. If we
ever sell install kits or TPMS with a wheel, this is the mechanism — but it is behind
the Fitment gate.

### `place-order` response

```jsonc
{ "order": {
  "customerponumber": "testpo", "customercomment": "…", "needbydate": "…",
  "fillkill": "fok", "pickup": false, "localplus": true,
  "ordertype": "d",              // d = Dealer, r = Retail
  "ordertotal": 737.54,
  "consumerdata": { "consumershipto": {}, "consumerbillto": {}, "consumerattributes": {} },
  "orderlines": [ {
    "cartlinenumber": 1, "atdproductnumber": "A238077", "quickship": true,
    "billto": "Generic Tire Co.", "description": "P215/60R16 Goodride",
    "cost": 54.46, "fet": 0.01, "linetotal": 54.46,
    "quantityordered": 4, "discontinued": true, "replaced": false,
    "statusmessages": "Install kit required for product A238077",
    "fulfillments": [ {
      "status": "FILLED",                 // FILLED | KILLED | BACKORDERED
      "quantity": 1,                      // <= quantity ordered
      "freight": 25.00, "shipmethod": "One Day Air",
      "estimateddelivery": "2020-07-23T14:30:00Z",
      "sourcedc": "070", "sourcedcname": "CHARLOTTE NC"
    } ]
  } ]
} }
```

> **One ordered line can split into several `fulfillments`.** Each carries its own
> quantity, DC, ship method, freight and delivery date. Any order-tracking UI we build
> must model a line as *one-to-many* fulfilments from the start — a single
> status/tracking field per line will not survive contact with a split shipment.

`status` per fulfilment is **`FILLED` | `KILLED` | `BACKORDERED`** — `KILLED` is where
the fill-or-kill setting from section 8 actually shows up in the response.

> ⚠️ **`consumerdata` / `consumershipto` / `consumerbillto` / `consumerattributes` are
> listed in every table and appear in every sample as empty `{}` — the SDK never
> documents their fields.** For a dropship storefront that ships to the *customer's*
> address, this is exactly the block we would need. **Ask ATD for the consumerdata
> schema** before designing the fulfilment integration; do not assume it can be
> inferred.

### `POST /order/order-status` — find orders

```jsonc
{ "locationnumber": "118424",
  "criteria": { "confirmation number": ["ATD85899525"] } }
```

> ⚠️ **The criteria keys contain SPACES** and the values are **arrays**:
> `"confirmation number"`, `"customer po number"`, `"start date"`, `"end date"`,
> `"atd product number"`. Not camelCase, not snake_case. Easiest thing in the whole
> API to get wrong.

```jsonc
{ "orderstatuses": [ {
  "confirmationnumber": "ATD85899525",   // ATD's CART id — may hold several orders
  "customerponumber": "361090",
  "ordertotal": 83.82,
  "dateplaced": "2020-06-09T16:12:59Z",
  "status": "Open",                      // Open | Closed  (cart-level only)
  "ordernumbers": ["172215023"],
  "invoicenumbers": []
} ] }
```

Rules: `start date` and `end date` must be supplied **together**, `YYYY-MM-DD`, end
after start, and **the range cannot exceed 90 days**. Response keys are flattened
(`confirmationnumber`) even though request keys are spaced (`confirmation number`).

`dateplaced` is the same odd offset encoding as `cutofftime`: *(UTC time) − (hours the
dealer timezone is behind UTC)*.

### `POST /order/order-status-detail` — the tracking source

```jsonc
{ "locationnumber": "118424", "confirmationnumber": "ATD85918460" }
```

**One confirmation number per call, and confirmation number is the only way to search.**
So the flow is always `order-status` (find) → `order-status-detail` (drill in).

A confirmation number is a **shopping cart**, and it can contain several **order
numbers** — because lines filled from different DCs get separate order numbers so they
can be tracked and invoiced separately.

Header: `ordertotal` (**includes taxes**), `taxes`, `freight`, `pickup`
(`"Delivery"` / pickup), `createdby`, `approvedby` (the ATD sales rep),
`customercomments`, `dateplaced`.

Per `orderdetaillines[]`: `billto`, `cartlinenumber`, `quantity`, `cost`, `fet`,
`description`, `atdproductnumber`, `linetotal`, and `fulfillments[]` with:

| Field | Note |
|---|---|
| `status` | e.g. `Shipped` — **different vocabulary from place-order's `FILLED`/`KILLED`/`BACKORDERED`** |
| `quantityshipped` / `quantitybackordered` / `quantityreturnable` | the three that matter |
| `shipmethod`, `sourcetype`, `sourcetypedc` | |
| `ordernumber`, `invoicenumber` | ATD internal ids |
| **`trackingnumber`, `trackingurl`** | **the carrier tracking data** — this is the only place it appears |
| `estimateddeliverydate`, `actualdeliverydate` | full ISO with offset, e.g. `2015-12-02T00:00:00.000-05:00` |
| `deliveryreceiptnumber`, `carriername`, `transplacestatus` | **documented as "will always display as an empty field"** — ignore all three |

`order-status-detail` has **no returnable errors** documented.

---

## 18. Appendix 2 value vocabularies — what our facets must absorb

These are ATD's **closed value lists**. Anything we index from ATD has to be reconciled
against the vocabulary WheelPros already produces, or the two vendors will fragment
every facet on the storefront.

### ATD finish values (15, closed list)

```
Anthracite   Black    Blue      Bronze   Chrome
Galvanized   Gold     Green     Machined Finished
Opal         Orange   Polished  Red      Silver
Two-Tone White
```

> ⚠️ **Our `normalizeFinish` collapses to exactly three buckets — `black`, `bronze`,
> `silver`.** Nine of ATD's fifteen values (Blue, Gold, Green, Opal, Orange, Red,
> Two-Tone White, Galvanized, Anthracite) have no home in that mapping today.
> Extending the finish vocabulary is a **cross-app lockstep change**: the backend
> `search/normalize-finish.ts`, the storefront `lib/fitment/normalize-finish.ts`, and
> the shared `fixtures/finish-normalize-golden.json` all move together (WB-030). Plan
> that as its own task, not as a side effect of the adapter.
>
> The good news: `atdfinish` is a clean enum, unlike WheelPros' free-text finish
> strings — so ATD rows need *less* normalisation, not more.

### Bolt circle conversions (ATD's own chart)

| mm | inches | | mm | inches |
|---|---|---|---|---|
| 4x100 | 4x3.94 | | 5x120 | 5x4.72 |
| 5x100 | 5x3.94 | | 5x120.7 | 5x4.75 |
| 4x108 | 4x4.25 | | 5x127 | 5x5 |
| 5x108 | 5x4.25 | | 6x127 | 6x5 |
| 4x110 | 4x4.33 | | 5x130 | 5x5.12 |
| 5x110 | 5x4.33 | | 5x135 | 5x5.3 |
| 5x112 | 5x4.41 | | 6x135 | 6x5.3 |
| 4x114.3 | 4x4.5 | | 5x139.7 | 5x5.5 |
| 5x114.3 | 5x4.5 | | 6x139.7 | 6x5.5 |
| 6x114.3 | 6x4.5 | | 8x165.1 | 8x6.5 |
| 5x115 | 5x4.52 | | 8x170 | 8x6.69 |

**This lines up with our existing model.** `canonicalBoltPatterns()` already emits
`{count}x{pcd_mm}` and snaps to the nearest standard PCD — the mm column above *is*
that vocabulary, and it is the fitment join key with wheel-size.com. ATD gives us
either form (`boltpattern1: "4 x 112"` with spaces, or `boltpattern2: "5x4.50"` in
inches), so **both must go through `canonicalBoltPatterns` on ingest** — including
stripping the spaces and converting inch values.

### Speed rating chart

`B`=50km/h … in ascending order `B C D E F G J K L M N P Q R S T U` then **`H`=210**,
`V`=240, `W`=270, `Y`=300, `(Y)`=above 300.

> ⚠️ **`H` is out of alphabetical order** — it sits between `U` (200 km/h) and `V`
> (240 km/h), not between `G` and `J`. Any speed-rating sort must use this table, not
> a string sort.

### Ply rating → load range

| Ply | Range | Ply | Range |
|---|---|---|---|
| A | 2 | G | 14 |
| B | 4 | H | 16 |
| C | 6 | J | 18 |
| D | 8 | L | 20 |
| E | 10 | M | 22 |
| F | 12 | N | 24 |

(Note `I` and `K` are skipped.)

### Tire sidewall chart (25 values)

Black Wall · White Wall · Black Letter · Black Serrated Letter · Black Circumference
Serrated Letter · Serrated Black Letter · Raised Black Letter · Raised White · Raised
White Letter · Raised Ribbed Black Letter · Raised Outlined White Letter · Raised
Serrated Band · Outlined Raised Black Letter · Outlined Raised White Letter · Outlined
White Letter · Recessed Black · Solid Red Letter · Broken Serrated Band · Broken
Serrated Band - Emt · Diagonal Serrated Band · Vertical Serrated Band · Vertical
Serrated Undulating Band - Black Solid · Vertical Serrated Undulating Unevenly Broken
Band · Heavy Scruff Rib Black · Xtra Narrow White Stripe

Far more granular than a shopper needs. If we facet on sidewall at all, collapse to
something like BW / WW / RWL / OWL rather than exposing 25 options.

---

## 19. Open questions for ATD

Things the SDK does not answer that we will need before building. **Five were settled
by the 2026-08-23 sandbox probe (section 20); four remain open.**

> 📧 **Send-ready version for ATD:** [atd-questions-for-vendor.md](atd-questions-for-vendor.md)
> — the same questions written for an external audience, with our account identifiers
> and the measured evidence behind each one. Keep the two in sync when an answer lands.

**Still open — ask ATD:**

1. **Is `msrp` / `retail` populated in PRODUCTION?** In sandbox they are `0.00` on
   every product sampled. If that holds in production, **ATD gives us no sell price at
   all** and every ATD product's retail price must be computed by us. This is the
   single most consequential unknown. (See section 20.)
2. **What is the `consumerdata` / `consumershipto` schema?** Documented everywhere as
   `{}`; it is the dropship ship-to-customer block and is undefined in v3.6.
3. **Can we get the Fitment SDK?** Gated, needs extra approval — and it would overlap
   or replace our wheel-size.com dependency.
4. **Rate limits / concurrency ceiling.** The PDF tells us to call concurrently but
   never states a limit.

**Also worth asking, lower stakes:**

5. Is the sandbox brand list representative? Sandbox wheels are budget lines (Pacer,
   Ultra, Cragar, Konig, Maxxim) while sandbox tyres are premium (Michelin,
   Continental, BFGoodrich) — so is the wheel programme genuinely this narrow, or is
   the test account brand-restricted?
6. Are we set up for shipping thresholds? (`thresholdmessage` on `preview-order`.)
7. `onhand` inventory requires "prior coordination with ATD" — do we want it?
8. Is there any image source larger than 250×250?

**Answered by the probe — no longer blocking:** our `locationnumber` (**1208146**),
whether `productcatalog` is enabled for us (**yes**), whether images come back
(**yes, always**), whether sandbox data is real (**yes, 34,101 products with live
stock**), and the real `atdfinish` vocabulary.

---

## 20. Verified against the live sandbox (2026-08-23)

Probed `testws.atdconnect.com` with the ATD-issued test credentials (in
`backend/.env`, gitignored — `VENDOR_ATD_*`). Everything below is **measured, not read
off the PDF.**

### Account

```
locationnumber  1208146     METROPLEX WHEELS AND TIRES
customernumber  519926      325 S BELT LINE RD, IRVING, TX 75060
servicingdc     605         + 17 localplus DCs
```

`POST /location/location-by-criteria` with a body of `{}` returned exactly this one
location — the bootstrap works as documented.

### Sandbox is real data, not a fixture

| Query | Products |
|---|---|
| Whole catalog | **34,101** |
| `custom wheels` | ~4,200 |
| `passenger tires` | ~13,000 |

Stock is live, not zeroed: **45%** of sampled wheels and **60%** of sampled tyres had
non-zero `local`/`localplus`/`nationwide`. `productgroup` filtering works, lowercase,
exactly as documented.

### ⚠️ The pricing gap — the biggest finding

Measured across 200 `custom wheels` and 199 `passenger tires`:

| Field | Custom wheels | Passenger tyres |
|---|---|---|
| `cost` | **200/200** | **199/199** |
| `msrp` | **0/200** | **0/199** |
| `retail` | **0/200** | **0/199** |
| `map` | **0/200** | 76/199 (38%) |
| `fet` | 0/200 | 0/199 |

**ATD gives us wholesale cost and nothing else.** WheelPros supplies MSRP, which
vendor-sync writes straight onto Medusa `prices.amount`. There is no equivalent field
here — so **every ATD product needs a sell price we compute**, which makes
[WB-024 (markup/MAP/margin pricing)](../future/BACKLOG.md) a hard prerequisite for the
ATD adapter rather than the "remaining" nice-to-have it is today.

Where `map` *is* present (38% of tyres) it is a **floor, not a price** — minimum
advertised price. It constrains what we may display; it does not tell us what to
charge. Treat it as a contractual lower bound on any computed price.

> This is measured in **sandbox**. It is plausible that production populates `msrp`.
> Confirm before designing the pricing rule — but plan for the pessimistic case,
> because `cost` being populated with realistic values (e.g. `203.30`) suggests
> pricing is not simply blanked in the test environment.

### `atdfinish` — the real vocabulary differs from Appendix 2

Observed across 200 wheels:

```
Black    Chrome    Grey/Anthracite    More Colors    Polished/Machined    Silver
```

The PDF's Appendix 2 lists 15 single-word values (`Anthracite`, `Polished`,
`Machined Finished`, … separately). The live API returns **combined** buckets
(`Grey/Anthracite`, `Polished/Machined`) and — not in the PDF at all — **`More
Colors`**, which is a catch-all, not a finish. Any mapping into `normalizeFinish` must
handle the slash-joined forms and decide what to do with `More Colors` (probably fall
back to `mfgfinish`, which is always present and descriptive: *"Machined Face and Lip
with Gloss Black Accents"*).

### Formats — closer to ours than expected

- **`size` is `17X7`** — uppercase `X`, no spaces. That is already our `18X9`
  convention.
- **`boltpattern1..3` are `5X110` / `5X115`** — uppercase, no spaces. The PDF's
  `"4 x 112"` spaced form did not appear. Still normalise, but the input is cleaner
  than documented. Confirmed multi-pattern: **55/200 had `boltpattern2`, 17/200 had
  `boltpattern3`.**
- `boltcircle` returns the literal string `"Multi"` for multi-pattern wheels.
- `offset` is `+40` (signed, mm), `hubbore` `73` (mm), `loadrating` `1518` (lb).

### Undocumented spec keys seen in the wild

Not in the PDF's key tables:

| Key | Example | Note |
|---|---|---|
| `capsboltpattern` | `[5X110, 5X115]` | **an ARRAY** — the only array-valued spec |
| `capsfinish` | `B` | centre-cap finish code |
| `splcode` | `XX.` | unexplained |
| `offsetdescription` | `HPO` | high positive offset |

### Spec coverage on wheels (of 200)

Effectively complete for everything we index: `atdfinish` 200, `mfgfinish` 200,
`size` 200, `wheeldiameter`/`wheelwidth` 200, `offset` 200, `boltpattern1` 200,
`numberoflugholes` 200, `upc` 200, `backspacing` 200, `hubbore` 199, `loadrating` 199,
`material` 199, `lugnuttype` 199, `staggeredflag` 52, `lipwidth` 5.

**No `warranty`, no `construction`** — same gap the WheelPros feed has, so the PDP
specs grid (WB-029) will keep hiding those rows for ATD products too.

---

## Extraction status

**Complete, and verified against the live sandbox (section 20).** Every section of the 102-page SDK has been read and the
implementation-relevant content is captured above. Not summarised because we do not
need it: the Rebates, Marketing and Returns (RMA) service chapters, the version
history, and the verbatim long-form JSON sample payloads.
