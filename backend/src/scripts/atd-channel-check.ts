import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
export default async function c({ container }: any) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const q = (s: string) => knex.raw(s).then((r: any) => r.rows)
  console.log("[ch] ATD vs a WheelPros warehouse -- sales-channel links:")
  for (const r of await q(`
    select sl.name, count(link.sales_channel_id) channels,
           string_agg(sc.name, ',') chan_names
    from stock_location sl
    left join sales_channel_stock_location link on link.stock_location_id = sl.id
    left join sales_channel sc on sc.id = link.sales_channel_id
    where sl.deleted_at is null and (sl.name like '%ATD%' or sl.name = 'Warehouse 1001')
    group by sl.id, sl.name order by sl.name`))
    console.log(`   ${String(r.name).padEnd(28)} channels=${r.channels}  [${r.chan_names || "NONE"}]`)
}
