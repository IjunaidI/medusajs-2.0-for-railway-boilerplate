import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
export default async function check({ container }: any) {
  const knex = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  // deleted_at IS NULL is MANDATORY -- every index on this table is partial.
  const rows = await knex.raw(`
    select part_number,
           (normalized->>'msrpUsd')::numeric as price,
           (normalized->>'mapUsd')::numeric  as map,
           (normalized->>'totalQoh')::int    as qoh,
           normalized->>'brand'    as brand,
           normalized->>'groupKey' as group_key,
           normalized->>'boltPatternRaw' as bolt
    from vendor_feed_staging
    where vendor_code='atd-wheels' and deleted_at is null
    order by created_at desc limit 8`)
  console.table(rows.rows)
  const agg = await knex.raw(`
    select count(*) total,
           count(*) filter (where (normalized->>'msrpUsd')::numeric > 0) priced,
           count(*) filter (where (normalized->>'totalQoh')::int > 0) in_stock,
           count(distinct normalized->>'groupKey') groups,
           count(distinct normalized->>'brand') brands,
           min((normalized->>'msrpUsd')::numeric) min_price,
           max((normalized->>'msrpUsd')::numeric) max_price
    from vendor_feed_staging
    where vendor_code='atd-wheels' and deleted_at is null`)
  console.log("[staged]", JSON.stringify(agg.rows[0]))
}
