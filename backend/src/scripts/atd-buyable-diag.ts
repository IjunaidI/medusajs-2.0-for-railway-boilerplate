import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
export default async function d({ container }: any) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await knex.raw(`
    select bp, count(*) products from (
      select p.id, count(distinct ov.value) bp
      from product p
      join product_option o on o.product_id=p.id and o.title='Bolt Pattern' and o.deleted_at is null
      join product_option_value ov on ov.option_id=o.id and ov.deleted_at is null
      where p.metadata->>'vendor_code'='atd-wheels' and p.deleted_at is null
      group by p.id) t group by bp order by bp`)
  let single = 0, multi = 0
  for (const x of r.rows) {
    console.log(`[bp] ${x.bp} bolt-pattern(s): ${x.products} products`)
    if (Number(x.bp) === 1) single += Number(x.products); else multi += Number(x.products)
  }
  console.log(`[bp] SINGLE=${single}  MULTI=${multi}  (multi = default PDP selection may miss)`)
}
