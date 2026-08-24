import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { NormalizedRecord, ParsedRow, VendorAdapter, VendorFeedDescriptor } from "../types"
import { AtdAdapterDeps } from "./types"
import { createAtdClient } from "./client"
import { fetchAtdCatalog } from "./fetch-catalog"
import { parseAtdNdjson } from "./parse"
import { AtdPricingConfig, DEFAULT_ATD_MARKUP } from "./pricing"
import { archiveFeed } from "../../utils/archive"

/**
 * WB-131 -- shared body of both ATD adapters.
 *
 * The wheel and tire adapters differ in exactly three things: their vendor
 * code, which ATD product groups they pull, and which normalizer they call.
 * Everything else -- auth, pagination, writing NDJSON, archiving, streaming
 * it back -- is identical, so it lives here rather than being copy-pasted.
 *
 * `fetch()` is where an API is made to look like a file. The shared
 * VendorAdapter interface is file-oriented: it hands `parse()` a descriptor
 * whose `archiveKey` is a local path. Writing the paged API response to
 * NDJSON and archiving it through the SAME archiveFeed() the CSV adapters
 * use means replay, retention and the run records all work unchanged.
 */
export abstract class AtdAdapterBase implements VendorAdapter {
  abstract readonly vendorCode: string
  /** ATD product groups this adapter pulls. Case-sensitive, per the SDK. */
  protected abstract readonly defaultProductGroups: string[]
  protected abstract normalizeRow(row: ParsedRow, pricing: AtdPricingConfig): NormalizedRecord

  protected deps: AtdAdapterDeps

  constructor(deps: AtdAdapterDeps) {
    if (!deps) {
      throw new Error(
        `[vendor-sync] ${new.target.name} requires ATD credentials; none were provided. ` +
          `Check the vendors block in medusa-config.js and the VENDOR_ATD_* env vars.`
      )
    }
    this.deps = deps
  }

  protected pricing(): AtdPricingConfig {
    return this.deps.pricing ?? { markupMultiplier: DEFAULT_ATD_MARKUP }
  }

  private assertConfigured(): void {
    const missing = (["baseUrl", "username", "password", "clientId", "locationNumber"] as const)
      .filter((k) => !String(this.deps[k] ?? "").trim())
    if (missing.length) {
      // Fail here rather than letting ATD answer 401, which is
      // indistinguishable from a wrong password and much harder to diagnose.
      throw new Error(
        `[${this.vendorCode}] missing ATD configuration: ${missing.join(", ")}. ` +
          `Set the corresponding VENDOR_ATD_* env vars.`
      )
    }
  }

  async fetch(): Promise<VendorFeedDescriptor> {
    this.assertConfigured()

    const client = createAtdClient(this.deps)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${this.vendorCode}-`))
    const filename = `${this.vendorCode}.ndjson`
    const filePath = path.join(dir, filename)
    const out = fs.createWriteStream(filePath, { encoding: "utf8" })

    let result: { pages: number; products: number }
    try {
      result = await fetchAtdCatalog(
        {
          client,
          locationNumber: this.deps.locationNumber,
          productGroups: this.deps.productGroups ?? this.defaultProductGroups,
          pageSize: this.deps.pageSize,
          maxPages: this.deps.maxPages,
          onPage: (page, total, count) =>
            console.log(`[${this.vendorCode}] page ${page}/${total} -> ${count} products`),
        },
        (line) => out.write(line + "\n")
      )
    } finally {
      // Close the stream even on failure, so a partial file is not left
      // open and the temp dir can be reclaimed.
      await new Promise<void>((resolve) => out.end(resolve))
    }

    const byteLength = fs.statSync(filePath).size
    console.log(
      `[${this.vendorCode}] fetched ${result.products} products over ${result.pages} page(s) ` +
        `(${byteLength} bytes)`
    )

    const archiveKey = await archiveFeed(this.vendorCode, filePath)

    return {
      vendorCode: this.vendorCode,
      archiveKey,
      sourceFilename: filename,
      byteLength,
      fetchedAt: new Date(),
    }
  }

  async *parse(descriptor: VendorFeedDescriptor): AsyncIterable<ParsedRow> {
    // archiveKey is a local file path, exactly as the CSV adapters produce.
    yield* parseAtdNdjson(descriptor.archiveKey)
  }

  normalize(row: ParsedRow): NormalizedRecord {
    return this.normalizeRow(row, this.pricing())
  }

  async submitPurchaseOrder(_input: unknown): Promise<never> {
    // ATD's place-order needs the `consumerdata` drop-ship block, which the
    // v3.6 SDK documents only as `{}`. Open question 2 with the vendor.
    throw new Error(`submitPurchaseOrder is not yet implemented for ${this.vendorCode}`)
  }
}
