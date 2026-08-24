import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
export default async function delta({ container }: any) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await knex.raw(`
    select
      (select count(*) from product where deleted_at is null) products_total,
      (select count(*) from product where deleted_at is null and status='published') published,
      -- vendor_code lives on the PRODUCT metadata, not the variant.
      (select count(*) from product
        where deleted_at is null and metadata->>'vendor_code'='atd-wheels') atd_wheel_products,
      (select count(*) from product_variant v join product p on p.id=v.product_id
        where v.deleted_at is null and p.deleted_at is null
          and p.metadata->>'vendor_code'='atd-wheels') atd_wheel_variants,
      (select count(*) from stock_location where deleted_at is null
        and metadata->>'vendor_warehouse_code' like 'ATD%') atd_stock_locations`)
  console.log("[delta]", JSON.stringify(r.rows[0]))
}
