// WB-131 regression. The first live `pnpm vendor-sync:dry-run atd-wheels`
// failed with "AtdWheelAdapter requires ATD credentials; none were provided",
// and worse, logged "USING BUNDLED SAMPLE FEED for atd-wheels" on the way
// there -- the service resolved a CSV feed file for an API vendor and handed
// the adapter { csvPath } instead of credentials.
//
// The registry test did not catch it because it constructed adapters by hand
// with deps supplied. These tests cover the wiring the SERVICE does.
import { adapterDepsFor, isApiVendor } from "../resolve-deps"

const ATD = {
  enabled: true,
  baseUrl: "https://testws.atdconnect.com/rs/3_6/",
  username: "u",
  password: "p",
  clientId: "c",
  locationNumber: "1208146",
  pageSize: 500,
  maxPages: 1,
  pricing: { markupMultiplier: 1.4 },
}

const WHEELPROS = {
  enabled: true,
  feedPath: "./wheelInvPriceData.csv",
  maxDeadRatio: 0.4,
}

describe("isApiVendor", () => {
  it("marks a vendor with a baseUrl as API-backed", () => {
    expect(isApiVendor(ATD)).toBe(true)
  })

  it("does NOT mark a CSV vendor as API-backed", () => {
    expect(isApiVendor(WHEELPROS)).toBe(false)
    expect(isApiVendor({})).toBe(false)
    expect(isApiVendor(undefined)).toBe(false)
  })

  it("treats a blank baseUrl as not-API rather than half-configured", () => {
    expect(isApiVendor({ baseUrl: "" })).toBe(false)
    expect(isApiVendor({ baseUrl: "   " })).toBe(false)
  })

  it("keys off config, not a hardcoded vendor-code list", () => {
    // A third API vendor must work by adding a config block alone.
    expect(isApiVendor({ baseUrl: "https://example.com/api" })).toBe(true)
  })
})

describe("adapterDepsFor", () => {
  it("hands an API vendor its FULL options block, credentials included", () => {
    // The actual bug: this used to return { csvPath } or undefined, so the
    // adapter never saw a username, password, clientId or location.
    const deps: any = adapterDepsFor(ATD, { kind: "api" })
    expect(deps.username).toBe("u")
    expect(deps.password).toBe("p")
    expect(deps.clientId).toBe("c")
    expect(deps.locationNumber).toBe("1208146")
    expect(deps.baseUrl).toContain("atdconnect")
    expect(deps.pricing).toEqual({ markupMultiplier: 1.4 })
    expect(deps.maxPages).toBe(1)
  })

  it("ignores any resolved feed file for an API vendor", () => {
    // Even if resolveFeed somehow produced a path, an API vendor must not be
    // fed a CSV -- that is how a wheels sample feed ended up one flag away
    // from being staged under ATD's vendor code.
    const deps: any = adapterDepsFor(ATD, { kind: "file", csvPath: "./wheelInvPriceData.csv" })
    expect(deps.csvPath).toBeUndefined()
    expect(deps.username).toBe("u")
  })

  it("still hands a CSV vendor its csvPath", () => {
    expect(adapterDepsFor(WHEELPROS, { kind: "file", csvPath: "./x.csv" })).toEqual({
      csvPath: "./x.csv",
    })
  })

  it("returns undefined for a CSV vendor with no resolved file", () => {
    // Preserves the pre-existing behaviour for the WheelPros adapters.
    expect(adapterDepsFor(WHEELPROS, { kind: "default" })).toBeUndefined()
    expect(adapterDepsFor(WHEELPROS, undefined)).toBeUndefined()
    expect(adapterDepsFor({}, { kind: "file" })).toBeUndefined()
  })

  it("does not regress the WheelPros path when ATD config is also present", () => {
    // Both vendors coexist in one medusa-config.js vendors block.
    expect(adapterDepsFor(WHEELPROS, { kind: "file", csvPath: "./w.csv" })).toEqual({
      csvPath: "./w.csv",
    })
    expect((adapterDepsFor(ATD, { kind: "api" }) as any).clientId).toBe("c")
  })
})
