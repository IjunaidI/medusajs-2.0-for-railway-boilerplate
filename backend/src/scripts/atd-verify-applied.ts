import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
export default async function v({ container }: any) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const q = (s: string, b: any[] = []) => knex.raw(s, b).then((r: any) => r.rows)

  // variant-count distribution -- 1 variant per product would mean grouping failed
  const dist = await q(`
    select cnt, count(*) products from (
      select p.id, count(v.id) cnt from product p
      join product_variant v on v.product_id=p.id and v.deleted_at is null
      where p.metadata->>'vendor_code'='atd-wheels' and p.deleted_at is null
      group by p.id) t group by cnt order by cnt`)
  console.log("[6] variants-per-product:", dist.map((d:any)=>`${d.cnt}v x${d.products}`).join(" "))

  // one product, fully
  const [p] = await q(`
    select p.id, p.handle, p.status, p.thumbnail, p.collection_id, p.metadata
    from product p
    join product_variant v on v.product_id=p.id and v.deleted_at is null
    where p.metadata->>'vendor_code'='atd-wheels' and p.deleted_at is null
    group by p.id having count(v.id) > 3 limit 1`)
  console.log("[6] product:", p.handle, "|", p.status, "| thumb:", (p.thumbnail||"NONE").slice(0,60))

  const [col] = await q(`select title from product_collection where id=?`, [p.collection_id])
  console.log("[6] collection:", col ? col.title : "NONE")

  const vars = await q(`
    select v.id, v.sku, v.metadata->>'wheel_diameter_in' d, v.metadata->>'wheel_width_in' w,
           v.metadata->>'offset_mm' off, v.metadata->>'bolt_pattern_raw' bolt
    from product_variant v where v.product_id=? and v.deleted_at is null order by v.sku limit 4`, [p.id])
  for (const x of vars) console.log(`[6]   variant ${x.sku}  ${x.d}x${x.w} ET${x.off}  ${x.bolt}`)

  const price = await q(`
    select pr.amount, pr.currency_code from price pr
    join price_set ps on ps.id=pr.price_set_id
    join product_variant_price_set pvps on pvps.price_set_id=ps.id
    where pvps.variant_id=? and pr.deleted_at is null limit 3`, [vars[0].id])
  console.log("[6] price:", JSON.stringify(price))

  const inv = await q(`
    select sl.name, il.stocked_quantity from inventory_level il
    join stock_location sl on sl.id=il.location_id
    join product_variant_inventory_item pvii on pvii.inventory_item_id=il.inventory_item_id
    where pvii.variant_id=? and il.deleted_at is null`, [vars[0].id])
  console.log("[6] inventory:", JSON.stringify(inv))
}
