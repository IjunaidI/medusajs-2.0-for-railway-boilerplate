import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
export default async function a({ container }: any) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const [c] = await knex.raw(`select count(*) products,
      count(*) filter (where status='published') pub
    from product where deleted_at is null and metadata->>'vendor_code'='atd-tires'`)
    .then((r: any) => r.rows)
  console.log(`[tires] products=${c.products} published=${c.pub}`)
  const rows = await knex.raw(`
    select p.handle, p.title, count(distinct v.id) variants,
           sum(il.stocked_quantity) qty, min(pr.amount) price
    from product p
    join product_variant v on v.product_id=p.id and v.deleted_at is null
    join product_variant_inventory_item pvii on pvii.variant_id=v.id and pvii.deleted_at is null
    join inventory_level il on il.inventory_item_id=pvii.inventory_item_id and il.deleted_at is null
    join product_variant_price_set pvps on pvps.variant_id=v.id
    join price_set ps on ps.id=pvps.price_set_id
    join price pr on pr.price_set_id=ps.id and pr.deleted_at is null
    where p.metadata->>'vendor_code'='atd-tires' and p.deleted_at is null
      and p.status='published' and il.stocked_quantity > 5
    group by p.id order by sum(il.stocked_quantity) desc limit 4`).then((r: any) => r.rows)
  for (const r of rows)
    console.log(`[pick] ${r.handle} | ${r.title} | ${r.variants}v | qty ${r.qty} | $${r.price}`)
}
