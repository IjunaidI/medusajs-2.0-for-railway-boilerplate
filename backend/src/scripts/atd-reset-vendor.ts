import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

/**
 * WB-131 -- remove every product a given ATD vendor created, plus its
 * pipeline state, so the vendor can be re-applied from scratch.
 *
 * Needed because changing the GROUP KEY changes which SKUs collapse into
 * which product. Old products keep their old keys and handles, so without a
 * reset the next run would strand 75 orphans alongside the new ones.
 *
 * Deletes through the PRODUCT MODULE, not raw SQL: a SQL delete would leave
 * orphaned variants, options, price sets and inventory items behind.
 *
 * Refuses to run without --confirm-host=<the DATABASE_URL host>, the same
 * guard vendor-sync-dev-wipe.ts uses, so a copy-paste from shell history
 * cannot fire this at the wrong database.
 */
const flag = (name: string): string | undefined => {
  // process.argv, matching vendor-sync-dev-wipe.ts's convention.
  const hit = process.argv.find((a) => a.startsWith(`${name}=`))
  return hit ? hit.slice(name.length + 1) : undefined
}

export default async function reset({ container }: any) {
  const vendorCode = flag("--vendor")
  const confirmHost = flag("--confirm-host")
  const dbHost = (process.env.DATABASE_URL ?? "").replace(/^.*@/, "").split(/[:/?]/)[0]

  if (!vendorCode) return console.error("[reset] pass --vendor=atd-wheels")
  if (confirmHost !== dbHost)
    return console.error(`[reset] REFUSING: pass --confirm-host=${dbHost} to act on this database`)

  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const productService = container.resolve(Modules.PRODUCT)

  const { rows } = await knex.raw(
    `select id from product where deleted_at is null and metadata->>'vendor_code' = ?`,
    [vendorCode]
  )
  const ids = rows.map((r: any) => r.id)
  console.log(`[reset] ${vendorCode}: ${ids.length} products to delete`)

  for (let i = 0; i < ids.length; i += 20) {
    await productService.deleteProducts(ids.slice(i, i + 20))
    console.log(`[reset]   deleted ${Math.min(i + 20, ids.length)}/${ids.length}`)
  }

  // deleteProducts HARD-deletes variants but leaves their inventory behind:
  // the product_variant_inventory_item rows stay LIVE while pointing at a
  // variant row that no longer exists, and the inventory_item survives with
  // its SKU. A re-apply then dies with "Inventory item with sku: X, already
  // exists" for every one of them. Measured: 144 groups failed this way on
  // the first re-apply attempt.
  //
  // Note these dangling links are invisible to the obvious orphan query
  // (`pvii.deleted_at is null` looks healthy) -- the tell is that the JOIN to
  // product_variant returns nothing.
  const dangling = await knex.raw(`
    select pvii.inventory_item_id iid from product_variant_inventory_item pvii
    left join product_variant v on v.id = pvii.variant_id
    where v.id is null`)
  const iids: string[] = dangling.rows.map((r: any) => r.iid)
  console.log(`[reset] dangling inventory links (variant gone): ${iids.length}`)

  if (iids.length) {
    for (const [table, col] of [
      ["inventory_level", "inventory_item_id"],
      ["product_variant_inventory_item", "inventory_item_id"],
      ["inventory_item", "id"],
    ] as const) {
      let n = 0
      for (let i = 0; i < iids.length; i += 500) {
        const r = await knex.raw(
          `delete from ${table} where ${col} = ANY(?)`, [iids.slice(i, i + 500)]
        )
        n += r.rowCount ?? 0
      }
      console.log(`[reset] cleared ${table}: ${n} rows`)
    }
  }

  for (const t of ["vendor_product_current", "vendor_feed_staging", "vendor_stock_staging"]) {
    const r = await knex.raw(`delete from ${t} where vendor_code = ?`, [vendorCode])
    console.log(`[reset] cleared ${t}: ${r.rowCount ?? 0} rows`)
  }
  const r = await knex.raw(`delete from vendor_feed_run where vendor_code = ?`, [vendorCode])
  console.log(`[reset] cleared vendor_feed_run: ${r.rowCount ?? 0} rows`)
  console.log("[reset] done -- re-run the dry run and apply")
}
