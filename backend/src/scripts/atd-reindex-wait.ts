import { Modules } from "@medusajs/framework/utils"
/**
 * WB-131 -- re-index ATD products and WAIT.
 *
 * meili-reconcile.ts emits `meilisearch.sync` and returns; the plugin then
 * indexes ASYNCHRONOUSLY. Under `medusa exec` the process exits immediately
 * after, cutting the re-index off mid-flight. This emits and then holds the
 * process open long enough for the plugin to finish.
 */
export default async function reindex({ container }: any) {
  const eventBus = container.resolve(Modules.EVENT_BUS)
  await eventBus.emit([{ name: "meilisearch.sync", data: {} }])
  console.log("[reindex] emitted meilisearch.sync; holding process open 150s")
  await new Promise((r) => setTimeout(r, 150_000))
  console.log("[reindex] done waiting")
}
