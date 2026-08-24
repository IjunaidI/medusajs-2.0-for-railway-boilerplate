// WB-131 -- the registry is what the service calls to turn a vendor code from
// module options into an adapter, so an unregistered code fails the run.
import { resolveAdapter } from "../registry"

const ATD_DEPS = {
  baseUrl: "https://testws.atdconnect.com/rs/3_6/",
  username: "u",
  password: "p",
  clientId: "c",
  locationNumber: "1208146",
}

describe("resolveAdapter", () => {
  it("resolves both ATD vendor codes", () => {
    expect(resolveAdapter("atd-wheels", ATD_DEPS).vendorCode).toBe("atd-wheels")
    expect(resolveAdapter("atd-tires", ATD_DEPS).vendorCode).toBe("atd-tires")
  })

  it("still resolves the WheelPros adapters", () => {
    expect(resolveAdapter("wheelpros-wheels").vendorCode).toBe("wheelpros-wheels")
    expect(resolveAdapter("wheelpros-tires").vendorCode).toBe("wheelpros-tires")
  })

  it("throws a NAMED error for an unknown code", () => {
    // The message has to carry the code -- a config typo is the likeliest
    // cause and "Unknown vendor adapter" alone would not say which.
    expect(() => resolveAdapter("atd-wheel")).toThrow(/atd-wheel/)
  })

  it("gives every ATD adapter the full VendorAdapter surface", () => {
    for (const code of ["atd-wheels", "atd-tires"]) {
      const a = resolveAdapter(code, ATD_DEPS)
      expect(typeof a.fetch).toBe("function")
      expect(typeof a.parse).toBe("function")
      expect(typeof a.normalize).toBe("function")
      expect(typeof a.submitPurchaseOrder).toBe("function")
    }
  })

  it("refuses to construct an ATD adapter with no config at all", () => {
    // Silently constructing one would defer the failure to a 401 from ATD,
    // which is indistinguishable from a wrong password.
    expect(() => resolveAdapter("atd-wheels")).toThrow(/credentials|configuration/i)
  })

  it("fails fetch() with a NAMED missing key rather than a vendor 401", () => {
    const a = resolveAdapter("atd-wheels", { ...ATD_DEPS, clientId: "" })
    // clientId is the easiest of the three secrets to lose, and omitting it
    // fails identically to a wrong password on ATD's side.
    return expect(a.fetch()).rejects.toThrow(/clientId/)
  })

  it("reports EVERY missing key at once, not one per run", () => {
    const a = resolveAdapter("atd-tires", { ...ATD_DEPS, username: "", locationNumber: "" })
    return expect(a.fetch()).rejects.toThrow(/username.*locationNumber|locationNumber.*username/s)
  })

  it("refuses to submit a purchase order -- consumerdata is undocumented", () => {
    return expect(resolveAdapter("atd-wheels", ATD_DEPS).submitPurchaseOrder({})).rejects.toThrow(
      /not yet implemented/
    )
  })

  it("pulls only the product groups Wheel Builds actually sells", () => {
    // Guards against a later edit widening the pull to ATD's commercial
    // lines (medium truck, farm, OTR), which would triple the fetch for rows
    // the storefront never lists.
    const wheels: any = resolveAdapter("atd-wheels", ATD_DEPS)
    const tires: any = resolveAdapter("atd-tires", ATD_DEPS)
    expect(wheels.defaultProductGroups).toEqual(["custom wheels"])
    expect(tires.defaultProductGroups).toEqual(["passenger tires", "light truck tires"])
  })
})
