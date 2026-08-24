// WB-131 -- pages POST /product/productcatalog and emits NDJSON.
//
// NDJSON rather than one JSON array because the existing pipeline STREAMS the
// feed file (adapters/csv-stream.ts) and the full ATD catalog is ~34,000
// products. Buffering that as a single parsed array would undo the streaming
// work WB-015 did for the CSV feeds.
import { fetchAtdCatalog, ATD_MAX_PAGE_SIZE } from "../fetch-catalog"

const page = (n: number, total: number, skus: string[]) => ({
  page: n,
  totalpages: total,
  products: skus.map((atdproductnumber) => ({ atdproductnumber })),
})

const clientReturning = (pages: any[]) => {
  const post = jest
    .fn()
    .mockImplementation(async (_p: string, body: any) => pages[(body.pagenumber ?? 1) - 1])
  return { client: { post } as any, post }
}

describe("fetchAtdCatalog", () => {
  it("walks every page and writes one NDJSON line per product", async () => {
    const { client } = clientReturning([
      page(1, 3, ["a", "b"]),
      page(2, 3, ["c"]),
      page(3, 3, ["d"]),
    ])
    const lines: string[] = []
    const out = await fetchAtdCatalog(
      { client, locationNumber: "1208146", productGroups: ["custom wheels"] },
      (l) => lines.push(l)
    )

    expect(out).toEqual({ pages: 3, products: 4 })
    expect(lines).toHaveLength(4)
    expect(JSON.parse(lines[0]).atdproductnumber).toBe("a")
    expect(JSON.parse(lines[3]).atdproductnumber).toBe("d")
    // NDJSON: exactly one object per line, no embedded newlines.
    for (const l of lines) expect(l).not.toContain("\n")
  })

  it("sends locationnumber and productgroup on every request", async () => {
    const { client, post } = clientReturning([page(1, 2, ["a"]), page(2, 2, ["b"])])
    await fetchAtdCatalog(
      { client, locationNumber: "1208146", productGroups: ["custom wheels"] },
      () => {}
    )

    expect(post).toHaveBeenCalledTimes(2)
    for (const [path, body] of post.mock.calls) {
      expect(path).toBe("product/productcatalog")
      expect(body.locationnumber).toBe("1208146")
      expect(body.productgroup).toEqual(["custom wheels"])
    }
    expect(post.mock.calls.map(([, b]) => b.pagenumber)).toEqual([1, 2])
  })

  it("omits productgroup entirely when no groups are requested", async () => {
    // Sending an empty array could read as "match nothing" rather than
    // "no filter" -- omit the key instead of guessing.
    const { client, post } = clientReturning([page(1, 1, ["a"])])
    await fetchAtdCatalog({ client, locationNumber: "1", productGroups: [] }, () => {})
    expect(post.mock.calls[0][1]).not.toHaveProperty("productgroup")
  })

  it("clamps pageSize to ATD's documented 1000 maximum", async () => {
    // Exceeding it is a documented error, and one bad env value would
    // otherwise fail every page of every run.
    const { client, post } = clientReturning([page(1, 1, ["a"])])
    await fetchAtdCatalog(
      { client, locationNumber: "1", productGroups: [], pageSize: 99999 },
      () => {}
    )
    expect(post.mock.calls[0][1].pagesize).toBe(ATD_MAX_PAGE_SIZE)
  })

  it("floors a nonsense pageSize to at least 1 rather than requesting 0", async () => {
    // pagesize 0 is what produced ATD's "/ by zero" stack leak.
    const { client, post } = clientReturning([page(1, 1, ["a"])])
    for (const bad of [0, -5, NaN, 0.4]) {
      await fetchAtdCatalog(
        { client, locationNumber: "1", productGroups: [], pageSize: bad },
        () => {}
      )
    }
    for (const [, body] of post.mock.calls) expect(body.pagesize).toBeGreaterThanOrEqual(1)
  })

  it("stops cleanly when the catalog is empty rather than looping", async () => {
    const { client } = clientReturning([{ page: 1, totalpages: 0, products: [] }])
    await expect(
      fetchAtdCatalog({ client, locationNumber: "1", productGroups: [] }, () => {})
    ).resolves.toEqual({ pages: 1, products: 0 })
  })

  it("refuses to run away when totalpages is absent or nonsense", async () => {
    // A missing totalpages must not become an infinite request loop against
    // a live vendor API.
    for (const bad of [undefined, null, "x", -1, NaN]) {
      const { client } = clientReturning([
        { page: 1, totalpages: bad, products: [{ atdproductnumber: "a" }] },
      ])
      const out = await fetchAtdCatalog(
        { client, locationNumber: "1", productGroups: [] },
        () => {}
      )
      expect(out.pages).toBe(1)
    }
  })

  it("honours maxPages so a dev pull cannot drag down 34k products", async () => {
    const pages = Array.from({ length: 50 }, (_, i) => page(i + 1, 50, [`s${i}`]))
    const { client } = clientReturning(pages)
    const out = await fetchAtdCatalog(
      { client, locationNumber: "1", productGroups: [], maxPages: 3 },
      () => {}
    )
    expect(out).toEqual({ pages: 3, products: 3 })
  })

  it("caps runaway pagination even without an explicit maxPages", async () => {
    // Simulates a vendor that always claims there is another page.
    const post = jest.fn().mockImplementation(async (_p: string, body: any) => ({
      page: body.pagenumber,
      totalpages: 999999,
      products: [{ atdproductnumber: `s${body.pagenumber}` }],
    }))
    const out = await fetchAtdCatalog(
      { client: { post } as any, locationNumber: "1", productGroups: [] },
      () => {}
    )
    expect(out.pages).toBeLessThanOrEqual(2000)
    expect(out.pages).toBeGreaterThan(0)
  })

  it("skips products with no SKU instead of writing an unkeyable line", async () => {
    const { client } = clientReturning([
      {
        page: 1,
        totalpages: 1,
        products: [{ atdproductnumber: "a" }, {}, { atdproductnumber: "" }, null],
      },
    ])
    const lines: string[] = []
    const out = await fetchAtdCatalog(
      { client, locationNumber: "1", productGroups: [] },
      (l) => lines.push(l)
    )
    expect(out.products).toBe(1)
    expect(lines).toHaveLength(1)
  })

  it("tolerates a page with no products array at all", async () => {
    const { client } = clientReturning([{ page: 1, totalpages: 1 }])
    await expect(
      fetchAtdCatalog({ client, locationNumber: "1", productGroups: [] }, () => {})
    ).resolves.toEqual({ pages: 1, products: 0 })
  })

  it("reports progress so a 69-page pull is observable in the logs", async () => {
    const { client } = clientReturning([page(1, 2, ["a"]), page(2, 2, ["b"])])
    const onPage = jest.fn()
    await fetchAtdCatalog(
      { client, locationNumber: "1", productGroups: [], onPage },
      () => {}
    )
    expect(onPage).toHaveBeenCalledTimes(2)
    expect(onPage).toHaveBeenNthCalledWith(1, 1, 2, 1)
    expect(onPage).toHaveBeenLastCalledWith(2, 2, 1)
  })

  it("propagates a vendor error rather than silently truncating the catalog", async () => {
    // A half-fetched feed that looks complete would read as "the vendor
    // discontinued everything on page 2 onward" to diff.ts.
    const post = jest.fn().mockImplementation(async (_p: string, body: any) => {
      if (body.pagenumber === 2) throw new Error("HTTP 500")
      return page(1, 3, ["a"])
    })
    await expect(
      fetchAtdCatalog({ client: { post } as any, locationNumber: "1", productGroups: [] }, () => {})
    ).rejects.toThrow(/HTTP 500/)
  })

  it("writes each line as valid standalone JSON", async () => {
    const { client } = clientReturning([
      {
        page: 1,
        totalpages: 1,
        products: [
          { atdproductnumber: "a", description: 'has "quotes" and \n newline' },
          { atdproductnumber: "b", productspecs: { size: "17X7" } },
        ],
      },
    ])
    const lines: string[] = []
    await fetchAtdCatalog({ client, locationNumber: "1", productGroups: [] }, (l) => lines.push(l))

    expect(lines).toHaveLength(2)
    for (const l of lines) {
      expect(l).not.toContain("\n")
      expect(() => JSON.parse(l)).not.toThrow()
    }
    expect(JSON.parse(lines[0]).description).toContain("\n")
    expect(JSON.parse(lines[1]).productspecs.size).toBe("17X7")
  })
})
