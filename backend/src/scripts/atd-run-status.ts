import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
export default async function st({ container }: any) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const r = await knex.raw(`
    select * from vendor_feed_run where vendor_code='atd-wheels'
    order by started_at desc limit 2`)
  for (const x of r.rows) {
    const keep: any = {}
    for (const [k, v] of Object.entries(x)) {
      if (v === null || v === 0 || v === "0") continue
      if (["id","status","mode","error_message"].includes(k) || /count|part|group|row|error/.test(k)) keep[k] = v
    }
    console.log("[run]", JSON.stringify(keep))
  }
}
