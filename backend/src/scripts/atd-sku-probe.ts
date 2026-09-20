import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
export default async function probe({ container }: any) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const cur = await knex.raw(
    `select part_number, group_key from vendor_product_current
     where vendor_code='atd-wheels' and part_number='A207576' and deleted_at is null`)
  console.log("[cur] A207576 recorded as applied:", cur.rows.length, JSON.stringify(cur.rows))
  const tot = await knex.raw(
    `select count(*) c from vendor_product_current
     where vendor_code='atd-wheels' and deleted_at is null`)
  console.log("[cur] total atd-wheels rows in vendor_product_current:", JSON.stringify(tot.rows[0]))
}
