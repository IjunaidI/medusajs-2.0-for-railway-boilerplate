# ATD production test runbook (WB-131)

> **Purpose:** take the ATD adapter from "verified in isolation" to "proven on the
> live pipeline", in stages, with a check and a rollback at every step.
>
> **Read first:** [`atd-connect-api.md`](atd-connect-api.md) for the API,
> [`the plan`](../in-progress/plans/2026-08-23-wb-131-atd-adapter-plan.md) for what was built.

---

## Read this before you start

**What is already proven.** Fetch → parse → normalize → staging gate, against the live
sandbox, 1,997 rows, 0 skips, 0 errors. That is roughly the first half of the pipeline.

**What is NOT proven.** Everything after the staging gate: **stage → diff → apply**. No
ATD row has ever created a Medusa product, collection, stock location or inventory
level. That is what this runbook tests.

**Two facts that shape every step below:**

1. **Products are created `PUBLISHED`** ([`apply.ts:435`](../../backend/src/modules/vendor-sync/pipeline/apply.ts)).
   The moment you apply, ATD products are live on the storefront and a customer can buy
   them. There is no staging shelf.
2. **Prices are computed, not supplied.** ATD gives wholesale cost only —
   `msrp` and `retail` are `0.00` on every product, and `map` is absent on **100% of
   wheels**. Everything you publish is priced at `cost × VENDOR_ATD_MARKUP` with no
   manufacturer floor to check it against.

**So the pricing markup needs a human decision before Phase 5, not after.** That is a
business call, not a technical one. Until then, stop at Phase 4 — Phases 1–4 write
nothing to the Medusa catalog and are safe to run today.

---

## Phase 0 — Decide two things

**0.1 The markup.** `VENDOR_ATD_MARKUP` defaults to `1.4` (cost + 40%). That number was
a placeholder chosen to make the pipeline work, **not a margin anyone signed off**. Ask
the client what markup ATD product should carry. If they want per-brand or per-category
margins, that is WB-024 and this should wait for it.

**0.2 Scope of the first apply.** Recommended: **wheels only, one page (~500 products)**.
Do not enable tires on the first pass — `atd-tires` is ~13,000 products and would triple
the catalog before you know the wheel path works.

---

## Phase 1 — Deploy the code with ATD switched OFF

```bash
git push origin main
```

Then in **Railway → backend service → Variables**, set:

```
VENDOR_ATD_BASE_URL=https://testws.atdconnect.com/rs/3_6/
VENDOR_ATD_USERNAME=<from the ATD email>
VENDOR_ATD_PASSWORD=<from the ATD email>
VENDOR_ATD_CLIENT_ID=<from the ATD email>
VENDOR_ATD_LOCATION_NUMBER=1208146
VENDOR_ATD_MARKUP=1.4
VENDOR_ATD_PAGE_SIZE=500
VENDOR_ATD_MAX_PAGES=1
VENDOR_ATD_ENABLED=false
VENDOR_ATD_TIRES_ENABLED=false
```

> ⚠️ **`VENDOR_ATD_MAX_PAGES=1` is a safety belt, and it must be set BEFORE you ever set
> `ENABLED=true`.** The 12-hourly cron picks up any enabled vendor automatically. Enable
> ATD without a page cap and the next cron tick pulls and applies the entire catalog with
> nobody watching.
>
> ⚠️ **Leaving `MAX_PAGES` set in the long run silently truncates the catalog** — `diff.ts`
> reads the missing pages as "the vendor discontinued everything past page 1". Remove it
> only when you deliberately go full-catalog (Phase 9).

**No migration is needed.** ATD adds no tables.

**Check:** deploy completes; backend boots; the site still works. Nothing about ATD is
active yet — this step only ships dormant code.

---

## Phase 2 — Prove the deployed backend can reach ATD

From your machine, pointed at production:

```bash
cd backend && npx medusa exec ./src/scripts/atd-probe.ts
```

**Expect:**
```
[atd-probe] location 1208146 "METROPLEX WHEELS AND TIRES" dc=605 localplus=17
[atd-probe] catalog page 1/17051 products=2 firstSku=...
[atd-probe] bad-location error surfaced: ...Please enter a valid location
```

**If it fails:**
- `401` → one of the three secrets is wrong. Remember `clientId` is separate from the
  password and fails identically to a bad password.
- `missing ATD configuration: ...` → the named env var is not set.

**Rollback:** nothing to undo.

---

## Phase 3 — Full pipeline rehearsal, zero database writes

```bash
cd backend && npx medusa exec ./src/scripts/atd-verify.ts
```

This runs fetch → parse → normalize → staging gate and writes **nothing**.

**Expect** (numbers from 2026-08-24):
```
[verify] atd-wheels: fetched 1000 ... STAGED 1000 | skipped {} | normalize threw 0
[verify] atd-wheels: 141 product groups | price $95.99..$1218 (median $341.99)
[verify] NO database writes performed
```

**Check:** `STAGED` must be close to `fetched`. A large `skipped` count with
`invalid-price` means the markup is not reaching the adapter; with `no-image` means the
image gate is biting harder than the 1.7% measured.

**This is your last completely safe step.** Everything after this writes to production.

**Rollback:** nothing to undo.

---

## Phase 4 — Dry run (writes staging tables, does NOT touch the catalog)

```bash
cd backend && pnpm vendor-sync:dry-run atd-wheels
```

This fetches, stages and diffs. **It creates no products.** It does write ~500 rows to
`vendor_feed_staging` and one `vendor_feed_run` row.

> ⚠️ Those staging tables are append-only and are what WB-129 found had grown to 17.6 GB.
> A few dry runs are fine; if you run many, prune afterwards with
> `pnpm exec medusa exec ./src/scripts/vendor-sync-prune-staging.ts`.

**Note the run id it prints.**

**Check the staged rows carry real prices:**

```sql
select part_number,
       (normalized->>'msrpUsd')::numeric as price,
       (normalized->>'totalQoh')::int    as qoh,
       normalized->>'brand'              as brand,
       normalized->>'groupKey'           as group_key
from vendor_feed_staging
where vendor_code = 'atd-wheels'
  and deleted_at is null              -- MANDATORY: every index here is partial
order by created_at desc
limit 20;
```

**Expect:** 20 rows, every `price > 0`, sane brands, `group_key` repeating across rows
(that repetition is what collapses SKUs into one product).

**Also check the diff summary the command printed:** for a brand-new vendor it should be
almost entirely *new groups* and *zero discontinued*. Any large discontinue count on a
first run means something is wrong — stop.

**Rollback:**
```sql
delete from vendor_feed_staging where vendor_code = 'atd-wheels';
delete from vendor_feed_run     where vendor_code = 'atd-wheels';
```

---

## 🛑 Gate: do not continue without the Phase 0.1 markup decision

Everything below publishes buyable products at that price.

---

## Phase 5 — Apply the bounded slice

```bash
cd backend && pnpm vendor-sync:apply <run-id-from-phase-4>
```

**What this creates:**
- ~140 products (from ~500 SKUs grouped by brand + styleid), **status PUBLISHED**
- New brand collections for any ATD brand not already present
- **3 new stock locations** — `Warehouse ATD_LOCAL`, `Warehouse ATD_LOCALPLUS`,
  `Warehouse ATD_NATIONWIDE` — auto-created and linked to the default sales channel
- Inventory levels against those locations

**Check the apply summary:** `0 errors`. Any non-zero error count, stop and read the run
record before doing anything else.

**Rollback** — ATD products are identifiable because `vendor_code` is written into
**product** metadata (verified 2026-08-24 on a real apply; it is NOT on the variant,
which is where an earlier draft of this runbook wrongly looked):

```sql
-- Count first. NEVER delete without looking.
select count(*) from product
where deleted_at is null and metadata->>'vendor_code' = 'atd-wheels';
```

Then unpublish rather than delete (reversible, and it evicts them from search):

```sql
update product set status = 'draft'
where deleted_at is null and metadata->>'vendor_code' = 'atd-wheels';
```

Handy alternative: `npx medusa exec ./src/scripts/atd-catalog-delta.ts` prints the
product / variant / stock-location counts in one line.

Follow with a Meilisearch reconcile (Phase 7) so the index drops them.

---

## Phase 6 — Verify in the Medusa admin

Open `/app` on the backend and check **one** ATD product end to end:

| Check | What good looks like |
|---|---|
| Product exists | Search a brand you saw in Phase 4, e.g. `Maxxim` |
| Variants | Several — diameter × width × offset, not one variant per SKU |
| Price | Matches `cost × markup`, rounded to `.99` |
| Inventory | Non-zero against `Warehouse ATD_NATIONWIDE` |
| Image | Renders — it will be 250×250, noticeably smaller than WheelPros art |
| Collection | Brand collection exists and the product is in it |

**The variant count is the real test of grouping.** One variant per product means
`groupKey` is not collapsing and the catalog will be full of near-duplicates — stop and
investigate before widening.

---

## Phase 7 — Verify Meilisearch picked them up

The plugin indexes on `product.updated`, so an apply should index them automatically. If
they are missing, force a full reconcile:

```bash
cd backend && npx medusa exec ./src/scripts/meili-reconcile.ts
```
*(emits `meilisearch.sync`; the daily 04:00 `meilisearch-reconcile-tick` job does the same thing on a timer)*

**Check** in the Meilisearch dashboard or via the storefront: search a distinctly-ATD
brand (`Mickey Thompson`, `TIS`, `Advanti Racing` — none of these come from WheelPros).

**Expect:** results, with `product_type: "wheel"`, a `price_min` in **integer cents**, and
populated `bolt_patterns_canonical`.

> If `bolt_patterns_canonical` is empty on ATD products, the bolt-pattern join is wrong
> and **vehicle fitment will silently not match** — that is the single highest-value thing
> to check here.

---

## Phase 8 — Verify the storefront

| Surface | Check |
|---|---|
| `/store` | ATD brands appear in the Brand facet with sane counts |
| Filter by an ATD brand | Products render, prices show, images load |
| PDP | Open one — variant picker works, price matches admin, stock shows |
| **Fitment** | Pick a vehicle that should fit, confirm the ATD wheel appears under `?fit=1` |
| Add to cart | Add one, confirm the price in the cart matches the PDP |
| `/tires` | Unaffected — you have not enabled `atd-tires` yet |

**Do not skip the fitment check.** It is what proves the bolt-pattern canonicalisation
survived the whole pipeline, and it is invisible everywhere else.

---

## Phase 9 — Widen, deliberately

Only after Phases 5–8 are clean:

1. Raise `VENDOR_ATD_MAX_PAGES` gradually (2 → 4 → unset) rather than jumping to the
   full catalog.
2. **Remove `VENDOR_ATD_MAX_PAGES` entirely** once you want the whole catalog — leaving
   it set makes `diff.ts` treat the untouched pages as discontinued.
3. Only then set `VENDOR_ATD_TIRES_ENABLED=true`, and repeat Phases 4–8 for tires.
4. Set `VENDOR_ATD_ENABLED=true` last, so the 12-hourly cron takes over an
   already-proven path.

**Watch the first cron tick after enabling.** It is the first run nobody is driving.

---

## Phase 10 — When ATD answers

Sandbox is not production. When the answers land ([the question list](atd-questions-for-vendor.md)):

- **If production populates `msrp`/`retail`** → revisit `adapters/atd/pricing.ts`; we may
  not need a computed markup at all.
- **If `nationwide` semantics differ from our reading** → change `atdTotalQoh` in
  `adapters/atd/availability.ts`. Nothing else encodes that assumption.
- **Switch `VENDOR_ATD_BASE_URL`** to `https://ws.atdconnect.com/rs/3_6/` and swap in the
  production credentials. Expect the catalog to differ — re-run Phase 3 first.

---

## Fast reference

| Situation | Command |
|---|---|
| Can we reach ATD? | `npx medusa exec ./src/scripts/atd-probe.ts` |
| Does the pipeline work? (no writes) | `npx medusa exec ./src/scripts/atd-verify.ts` |
| Stage + diff, no catalog change | `pnpm vendor-sync:dry-run atd-wheels` |
| Apply a staged run | `pnpm vendor-sync:apply <run-id>` |
| Stuck run guard | `pnpm exec medusa exec ./src/scripts/vendor-sync-cleanup.ts` |
| Prune staging bloat | `pnpm exec medusa exec ./src/scripts/vendor-sync-prune-staging.ts` |

**Config changed but behaviour did not?** `rm -rf backend/.medusa/server` — Medusa caches
built config there and it is the documented stale-config trap.
