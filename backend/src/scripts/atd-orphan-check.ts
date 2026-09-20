import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
export default async function o({ container }: any) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const rows = await knex.raw(`
    select coalesce(metadata->>'vendor_code','(none)') vc, status, count(*) c
    from product where deleted_at is null and created_at > now() - interval '4 hours'
    group by 1,2 order by c desc`).then((r: any) => r.rows)
  for (const r of rows) console.log(`[recent] vendor_code=${r.vc} status=${r.status} -> ${r.c}`)
  const s = await knex.raw(`
    select handle, metadata->>'vendor_code' vc, status from product
    where deleted_at is null and created_at > now() - interval '4 hours' limit 4`).then((r: any) => r.rows)
  for (const r of s) console.log(`   ${r.handle}  vc=${r.vc}  ${r.status}`)
}
