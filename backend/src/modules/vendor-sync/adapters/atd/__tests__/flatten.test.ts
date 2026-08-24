// WB-131 -- ParsedRow.raw is Record<string, string>, the shape the CSV
// adapters produce. ATD returns nested JSON. Flattening here rather than
// widening the shared interface is what lets the ATD adapters reuse the whole
// existing pipeline untouched.
//
// The fixture below is a REAL product from the sandbox (atdproductnumber
// A172495, Maxxim 41MB Ferris), not an invented one, so the test exercises
// the shapes ATD actually sends.
import { flattenAtdProduct } from "../flatten"

const PRODUCT = {
  atdproductnumber: "A172495",
  mfgproductnumber: "41MB-4S77T15405",
  brand: "Maxxim",
  brandid: "228300",
  style: "41MB Ferris",
  styleid: "43758",
  productgroup: "custom wheels",
  description: "41MB-4S77T15405 17X7 5X110 / 5X115 (+40) MAX 41MB Ferris (HB 73)",
  discontinued: false,
  replaced: false,
  price: { retail: 0, fet: 0, map: 0, msrp: 0, cost: 203.3, discountpct: 0 },
  availability: { local: 0, localplus: 0, nationwide: 28, onhand: 0, sthinventory: 28 },
  images: {
    thumbnail: { image: [{ id: 1, url: "https://images.atdonline.com/t.jpg" }] },
    small: { image: [{ id: 1, url: "https://images.atdonline.com/s.jpg" }] },
    large: {
      image: [
        { id: 1, url: "https://images.atdonline.com/a.jpg" },
        { id: 2, url: "https://images.atdonline.com/b.jpg" },
      ],
    },
  },
  productspecs: {
    atdfinish: "Black",
    mfgfinish: "Machined Face and Lip with Gloss Black Accents",
    size: "17X7",
    wheeldiameter: "17",
    wheelwidth: "7",
    boltpattern1: "5X110",
    boltpattern2: "5X115",
    capsboltpattern: ["5X110", "5X115"],
    hubbore: "73",
    offset: "+40",
    loadrating: "1518",
  },
} as any

describe("flattenAtdProduct", () => {
  it("uses atdproductnumber as the part number -- the only globally unique id", () => {
    // mfgproductnumber repeats across brands, so it must never be the key.
    const row = flattenAtdProduct(PRODUCT)!
    expect(row.partNumber).toBe("A172495")
    expect(row.partNumber).not.toBe(PRODUCT.mfgproductnumber)
  })

  it("flattens price, availability and specs with stable prefixes", () => {
    const { raw } = flattenAtdProduct(PRODUCT)!
    expect(raw.price_cost).toBe("203.3")
    expect(raw.price_map).toBe("0")
    expect(raw.avail_nationwide).toBe("28")
    expect(raw.spec_atdfinish).toBe("Black")
    expect(raw.spec_size).toBe("17X7")
    expect(raw.spec_boltpattern1).toBe("5X110")
    expect(raw.spec_boltpattern2).toBe("5X115")
    expect(raw.brand).toBe("Maxxim")
    expect(raw.styleid).toBe("43758")
    expect(raw.productgroup).toBe("custom wheels")
  })

  it("prefixes specs so a spec can never shadow a top-level field", () => {
    // ATD has a `style` at top level AND could ship a `style` productspec.
    const collide = {
      ...PRODUCT,
      productspecs: { ...PRODUCT.productspecs, style: "SPEC-STYLE", brand: "SPEC-BRAND" },
    } as any
    const { raw } = flattenAtdProduct(collide)!
    expect(raw.style).toBe("41MB Ferris")
    expect(raw.brand).toBe("Maxxim")
    expect(raw.spec_style).toBe("SPEC-STYLE")
  })

  it("picks the LARGEST available image and exposes the smaller ones too", () => {
    const { raw } = flattenAtdProduct(PRODUCT)!
    expect(raw.image_large).toBe("https://images.atdonline.com/a.jpg")
    expect(raw.image_small).toBe("https://images.atdonline.com/s.jpg")
    expect(raw.image_thumbnail).toBe("https://images.atdonline.com/t.jpg")
    // image_url is what normalize() reads. 250x250 is already small for a
    // PDP hero, so never volunteer a 50x50 when a 250x250 exists.
    expect(raw.image_url).toBe("https://images.atdonline.com/a.jpg")
  })

  it("takes the first image when a size carries several", () => {
    expect(flattenAtdProduct(PRODUCT)!.raw.image_large).toBe("https://images.atdonline.com/a.jpg")
  })

  it("falls back large -> small -> thumbnail", () => {
    const noLarge = { ...PRODUCT, images: { small: { image: [{ url: "s.jpg" }] } } } as any
    expect(flattenAtdProduct(noLarge)!.raw.image_url).toBe("s.jpg")

    const onlyThumb = { ...PRODUCT, images: { thumbnail: { image: [{ url: "t.jpg" }] } } } as any
    expect(flattenAtdProduct(onlyThumb)!.raw.image_url).toBe("t.jpg")
  })

  it("reads BOTH the real `image` key and the documented `images` key", () => {
    // The live API returns `image` (singular); the SDK's response table says
    // `images`. Reading only one is a trap in either direction: if ATD ever
    // "fixes" the API to match its own docs, a strict reader would silently
    // return no image for every product -- and the WB-115 gate would then
    // drop the ENTIRE ATD catalog as "no-image". Accepting both costs a line.
    const documented = { ...PRODUCT, images: { large: { images: [{ url: "doc.jpg" }] } } } as any
    expect(flattenAtdProduct(documented)!.raw.image_url).toBe("doc.jpg")
  })

  it("joins an array-valued spec rather than emitting [object Object]", () => {
    // capsboltpattern is the only array-valued spec ATD returns.
    expect(flattenAtdProduct(PRODUCT)!.raw.spec_capsboltpattern).toBe("5X110,5X115")
  })

  it("exposes the ATD warehouse buckets as warehouseColumns", () => {
    const row = flattenAtdProduct(PRODUCT)!
    expect(row.warehouseColumns).toEqual(["ATD_LOCAL", "ATD_LOCALPLUS", "ATD_NATIONWIDE"])
    expect(row.raw.ATD_NATIONWIDE).toBe("28")
    expect(row.raw.ATD_LOCAL).toBe("0")
  })

  it("carries the discontinued/replaced flags through as strings", () => {
    expect(flattenAtdProduct(PRODUCT)!.raw.discontinued).toBe("false")
    expect(flattenAtdProduct({ ...PRODUCT, discontinued: true } as any)!.raw.discontinued).toBe(
      "true"
    )
    expect(flattenAtdProduct({ ...PRODUCT, replaced: true } as any)!.raw.replaced).toBe("true")
  })

  it("returns null when there is no usable SKU", () => {
    expect(flattenAtdProduct({} as any)).toBeNull()
    expect(flattenAtdProduct({ atdproductnumber: "  " } as any)).toBeNull()
    expect(flattenAtdProduct(null as any)).toBeNull()
  })

  it("trims a padded SKU rather than keying on whitespace", () => {
    expect(flattenAtdProduct({ atdproductnumber: " A1 " } as any)!.partNumber).toBe("A1")
  })

  it("never emits a non-string into raw, even on a sparse product", () => {
    // Downstream reads raw['x'].trim() freely; an undefined would throw.
    const { raw } = flattenAtdProduct({ atdproductnumber: "X1" } as any)!
    for (const [k, v] of Object.entries(raw)) {
      expect(typeof v).toBe("string")
      expect(k).not.toMatch(/undefined/)
    }
    expect(raw.image_url).toBe("")
    expect(raw.price_cost).toBeUndefined()
  })

  it("survives a malformed images block instead of throwing mid-feed", () => {
    // One bad product must not abort a 34,000-product parse.
    for (const images of [null, {}, { large: null }, { large: {} }, { large: { image: [] } },
                          { large: { image: [{}] } }] as any[]) {
      expect(() => flattenAtdProduct({ ...PRODUCT, images } as any)).not.toThrow()
      expect(flattenAtdProduct({ ...PRODUCT, images } as any)!.raw.image_url).toBe("")
    }
  })

  it("keeps a zero cost distinguishable from a missing one", () => {
    // stage.ts and pricing.ts both branch on this, so "0" and absent must
    // not collapse into the same string.
    expect(flattenAtdProduct({ ...PRODUCT, price: { cost: 0 } } as any)!.raw.price_cost).toBe("0")
    expect(flattenAtdProduct({ ...PRODUCT, price: {} } as any)!.raw.price_cost).toBeUndefined()
  })
})
