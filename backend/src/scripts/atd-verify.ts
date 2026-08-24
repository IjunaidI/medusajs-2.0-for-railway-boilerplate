import * as fs from "fs"; import * as os from "os"; import * as path from "path"
import { createAtdClient } from "../modules/vendor-sync/adapters/atd/client"
import { fetchAtdCatalog } from "../modules/vendor-sync/adapters/atd/fetch-catalog"
import { parseAtdNdjson } from "../modules/vendor-sync/adapters/atd/parse"
import { normalizeAtdWheelRow } from "../modules/vendor-sync/adapters/atd-wheels/normalize"
import { normalizeAtdTireRow } from "../modules/vendor-sync/adapters/atd-tires/normalize"
import { stageSkipReason } from "../modules/vendor-sync/pipeline/stage"
import { canonicalBoltPatterns } from "../modules/vendor-sync/search/bolt-pattern-canonical"
import { tireSizeLabel } from "../modules/vendor-sync/pipeline/tire-facets"

/** WB-131 -- fetch -> parse -> normalize -> staging gate. ZERO database writes. */
export default async function atdVerify() {
  const client = createAtdClient({
    baseUrl: process.env.VENDOR_ATD_BASE_URL!, username: process.env.VENDOR_ATD_USERNAME!,
    password: process.env.VENDOR_ATD_PASSWORD!, clientId: process.env.VENDOR_ATD_CLIENT_ID!,
  })
  const pricing = { markupMultiplier: parseFloat(process.env.VENDOR_ATD_MARKUP ?? "1.4") }

  for (const [label, groups, norm] of [
    ["atd-wheels", ["custom wheels"], normalizeAtdWheelRow],
    ["atd-tires", ["passenger tires", "light truck tires"], normalizeAtdTireRow],
  ] as const) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atd-v-"))
    const file = path.join(dir, "f.ndjson")
    const out = fs.createWriteStream(file, { encoding: "utf8" })
    const f = await fetchAtdCatalog({
      client, locationNumber: process.env.VENDOR_ATD_LOCATION_NUMBER!,
      productGroups: groups as any, pageSize: 500, maxPages: 2,
    }, (l) => out.write(l + "\n"))
    await new Promise<void>((r) => out.end(r))

    let rows = 0, ok = 0, threw = 0
    const skips: Record<string, number> = {}
    const groupKeys = new Set<string>(); const prices: number[] = []
    let boltOk = 0, sizeOk = 0
    for await (const row of parseAtdNdjson(file)) {
      rows++
      try {
        const n: any = norm(row as any, pricing)
        const reason = stageSkipReason(n)
        if (reason) { skips[reason] = (skips[reason] ?? 0) + 1; continue }
        ok++; groupKeys.add(n.groupKey); prices.push(n.msrpUsd)
        if (n.productType === "wheel" && canonicalBoltPatterns(n.boltPatternRaw).length) boltOk++
        if (n.productType === "tire" && tireSizeLabel(n) !== n.partNumber) sizeOk++
      } catch { threw++ }
    }
    prices.sort((a, b) => a - b)
    console.log(`[verify] ${label}: fetched ${f.products} over ${f.pages}p | parsed ${rows} | ` +
      `STAGED ${ok} | skipped ${JSON.stringify(skips)} | normalize threw ${threw}`)
    console.log(`[verify] ${label}: ${groupKeys.size} product groups | price $${prices[0]}..` +
      `$${prices[prices.length - 1]} (median $${prices[Math.floor(prices.length / 2)]})` +
      (label === "atd-wheels" ? ` | bolt-canonical ok ${boltOk}/${ok}` : ` | size-axis ok ${sizeOk}/${ok}`))
    fs.rmSync(dir, { recursive: true, force: true })
  }
  console.log("[verify] NO database writes performed")
}
