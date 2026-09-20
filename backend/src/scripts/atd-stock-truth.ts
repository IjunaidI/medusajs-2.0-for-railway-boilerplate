import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
export default async function s({ container }: any) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await knex.raw(`
    select count(distinct p.id) c from product p
    join product_variant v on v.product_id=p.id and v.deleted_at is null
    join product_variant_inventory_item pvii on pvii.variant_id=v.id and pvii.deleted_at is null
    join inventory_level il on il.inventory_item_id=pvii.inventory_item_id and il.deleted_at is null
    where p.metadata->>'vendor_code'='atd-wheels' and p.deleted_at is null
      and il.stocked_quantity > 0`)
  const t = await knex.raw(`select count(*) c from product
    where metadata->>'vendor_code'='atd-wheels' and deleted_at is null`)
  console.log(`[db] ATD products WITH real stock: ${r.rows[0].c} of ${t.rows[0].c}`)
}
