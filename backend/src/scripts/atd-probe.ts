import { createAtdClient } from "../modules/vendor-sync/adapters/atd/client"

/**
 * WB-131 -- throwaway connectivity probe for the ATDConnect sandbox.
 *
 * Exists because the client's unit tests mock `fetch` entirely: they prove we
 * BUILD the right request, not that ATD accepts it. This proves the round
 * trip against the real vendor.
 *
 * Run: pnpm exec medusa exec ./src/scripts/atd-probe.ts
 */
export default async function atdProbe() {
  const missing = [
    "VENDOR_ATD_BASE_URL",
    "VENDOR_ATD_USERNAME",
    "VENDOR_ATD_PASSWORD",
    "VENDOR_ATD_CLIENT_ID",
    "VENDOR_ATD_LOCATION_NUMBER",
  ].filter((k) => !process.env[k])

  if (missing.length) {
    console.error(`[atd-probe] missing env: ${missing.join(", ")}`)
    return
  }

  const client = createAtdClient({
    baseUrl: process.env.VENDOR_ATD_BASE_URL!,
    username: process.env.VENDOR_ATD_USERNAME!,
    password: process.env.VENDOR_ATD_PASSWORD!,
    clientId: process.env.VENDOR_ATD_CLIENT_ID!,
  })

  // 1. Bootstrap: an empty body returns every location we can see.
  const locations: any = await client.post("location/location-by-criteria", {})
  for (const l of locations?.locations ?? []) {
    console.log(
      `[atd-probe] location ${l.locationnumber} "${l.locationname}" ` +
        `dc=${l.servicingdc} localplus=${(l.localplusdcs ?? []).length}`
    )
  }

  // 2. The call the whole adapter is built on.
  const page: any = await client.post("product/productcatalog", {
    locationnumber: process.env.VENDOR_ATD_LOCATION_NUMBER,
    pagenumber: 1,
    pagesize: 2,
  })
  const first = page?.products?.[0]
  console.log(
    `[atd-probe] catalog page ${page?.page}/${page?.totalpages} ` +
      `products=${page?.products?.length ?? 0} firstSku=${first?.atdproductnumber}`
  )

  // 3. Prove the error path too -- a bad location must surface ATD's own
  //    message, not a generic failure.
  try {
    await client.post("product/productcatalog", {
      locationnumber: "000000",
      pagenumber: 1,
      pagesize: 1,
    })
    console.log("[atd-probe] WARNING: a bogus location did NOT error")
  } catch (err: any) {
    console.log(`[atd-probe] bad-location error surfaced: ${err.vendorMessage ?? err.message}`)
  }
}
