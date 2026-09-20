import { createAtdClient } from "../modules/vendor-sync/adapters/atd/client"
export default async function scope() {
  const client = createAtdClient({
    baseUrl: process.env.VENDOR_ATD_BASE_URL!, username: process.env.VENDOR_ATD_USERNAME!,
    password: process.env.VENDOR_ATD_PASSWORD!, clientId: process.env.VENDOR_ATD_CLIENT_ID!,
  })
  const loc = process.env.VENDOR_ATD_LOCATION_NUMBER!
  const ask = async (label: string, groups: string[]) => {
    const body: any = { locationnumber: loc, pagenumber: 1, pagesize: 500 }
    if (groups.length) body.productgroup = groups
    let r: any = null
    for (let attempt = 1; attempt <= 4 && !r; attempt++) {
      try { r = await client.post("product/productcatalog", body) }
      catch (e: any) {
        if (attempt === 4) throw e
        await new Promise((res) => setTimeout(res, 3000 * attempt))
      }
    }
    const pages = r?.totalpages ?? 0
    console.log(`[scope] ${label.padEnd(34)} pages=${String(pages).padEnd(4)} ~products=${pages * 500}`)
  }
  await ask("WHOLE sandbox catalog", [])
  await ask("custom wheels (our atd-wheels)", ["custom wheels"])
  await ask("passenger + light truck tires", ["passenger tires", "light truck tires"])
  await ask("steel wheels (NOT pulled)", ["steel wheels"])
}
