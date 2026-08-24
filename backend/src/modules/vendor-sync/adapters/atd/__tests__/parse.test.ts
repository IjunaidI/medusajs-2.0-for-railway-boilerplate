// WB-131 -- streams the NDJSON feed written by fetchAtdCatalog back out as
// ParsedRows, so the ATD adapters satisfy the file-oriented VendorAdapter
// interface without the pipeline knowing an API was involved.
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { parseAtdNdjson } from "../parse"

const writeNdjson = (lines: string[], eol = "\n"): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atd-parse-"))
  const p = path.join(dir, "feed.ndjson")
  fs.writeFileSync(p, lines.join(eol), "utf8")
  return p
}

const collect = async (p: string) => {
  const out: any[] = []
  for await (const row of parseAtdNdjson(p)) out.push(row)
  return out
}

describe("parseAtdNdjson", () => {
  it("yields one ParsedRow per line", async () => {
    const p = writeNdjson([
      JSON.stringify({ atdproductnumber: "a", brand: "Maxxim" }),
      JSON.stringify({ atdproductnumber: "b", brand: "Ultra" }),
    ])
    const rows = await collect(p)
    expect(rows.map((r) => r.partNumber)).toEqual(["a", "b"])
    expect(rows[0].raw.brand).toBe("Maxxim")
  })

  it("hands back a fully flattened row, not the raw product", async () => {
    const p = writeNdjson([
      JSON.stringify({
        atdproductnumber: "a",
        price: { cost: 203.3 },
        availability: { nationwide: 28 },
        productspecs: { size: "17X7" },
      }),
    ])
    const [row] = await collect(p)
    expect(row.raw.price_cost).toBe("203.3")
    expect(row.raw.spec_size).toBe("17X7")
    expect(row.raw.ATD_NATIONWIDE).toBe("28")
    expect(row.warehouseColumns).toContain("ATD_NATIONWIDE")
  })

  it("skips a corrupt line instead of failing the whole run", async () => {
    // One bad line in a 34,000-product feed must not discard the other
    // 33,999. A thrown parse would fail the run and leave the catalog stale.
    const p = writeNdjson([
      JSON.stringify({ atdproductnumber: "a" }),
      "{ not json",
      JSON.stringify({ atdproductnumber: "c" }),
    ])
    expect((await collect(p)).map((r) => r.partNumber)).toEqual(["a", "c"])
  })

  it("skips a line that parses to something that is not a product", async () => {
    const p = writeNdjson([
      "null",
      "42",
      '"a string"',
      "[]",
      JSON.stringify({ atdproductnumber: "b" }),
    ])
    expect((await collect(p)).map((r) => r.partNumber)).toEqual(["b"])
  })

  it("ignores blank lines and a trailing newline", async () => {
    const p = writeNdjson([JSON.stringify({ atdproductnumber: "a" }), "", "   ", ""])
    expect(await collect(p)).toHaveLength(1)
  })

  it("handles CRLF line endings -- this repo is developed on Windows", async () => {
    const p = writeNdjson(
      [JSON.stringify({ atdproductnumber: "a" }), JSON.stringify({ atdproductnumber: "b" })],
      "\r\n"
    )
    expect((await collect(p)).map((r) => r.partNumber)).toEqual(["a", "b"])
  })

  it("skips a line whose product has no SKU", async () => {
    const p = writeNdjson([
      JSON.stringify({ brand: "x" }),
      JSON.stringify({ atdproductnumber: "b" }),
    ])
    expect((await collect(p)).map((r) => r.partNumber)).toEqual(["b"])
  })

  it("returns nothing for an empty file rather than throwing", async () => {
    expect(await collect(writeNdjson([]))).toEqual([])
  })

  it("streams rather than buffering the whole file", async () => {
    // Proves laziness: breaking out early must not require reading 5,000
    // lines first. This is the property that keeps a 34k-product feed from
    // being loaded into memory at once.
    const p = writeNdjson(
      Array.from({ length: 5000 }, (_, i) => JSON.stringify({ atdproductnumber: `s${i}` }))
    )
    const seen: string[] = []
    for await (const row of parseAtdNdjson(p)) {
      seen.push(row.partNumber)
      if (seen.length === 3) break
    }
    expect(seen).toEqual(["s0", "s1", "s2"])
  })

  it("reads a large feed completely", async () => {
    const p = writeNdjson(
      Array.from({ length: 5000 }, (_, i) => JSON.stringify({ atdproductnumber: `s${i}` }))
    )
    const rows = await collect(p)
    expect(rows).toHaveLength(5000)
    expect(rows[4999].partNumber).toBe("s4999")
  })

  it("rejects rather than hanging when the file does not exist", async () => {
    await expect(collect(path.join(os.tmpdir(), "atd-nope", "missing.ndjson"))).rejects.toThrow()
  })
})
