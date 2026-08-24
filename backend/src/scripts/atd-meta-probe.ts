import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
export default async function probe({ container }: any) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const p = await knex.raw(`
    select id, handle, status, metadata
    from product where deleted_at is null
    order by created_at desc limit 2`)
  for (const r of p.rows) {
    console.log("[prod]", r.handle, r.status, JSON.stringify(r.metadata))
    const v = await knex.raw(
      `select id, sku, metadata from product_variant
       where product_id=? and deleted_at is null limit 1`, [r.id])
    for (const vr of v.rows) console.log("  [var]", vr.sku, JSON.stringify(vr.metadata))
  }
}
