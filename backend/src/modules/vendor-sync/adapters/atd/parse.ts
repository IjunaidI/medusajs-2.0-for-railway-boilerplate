import * as fs from "fs"
import * as readline from "readline"
import { ParsedRow } from "../types"
import { AtdProduct } from "./types"
import { flattenAtdProduct } from "./flatten"

/**
 * WB-131 -- stream an NDJSON feed written by `fetchAtdCatalog`.
 *
 * This is the half of the adapter that makes an API look like a file. The
 * shared `VendorAdapter` interface is file-oriented -- `fetch()` produces a
 * descriptor, `parse()` streams rows out of it -- so writing NDJSON in fetch
 * and streaming it back here lets ATD reuse the whole existing pipeline
 * (archive, replay, staging, diff, apply, retention) untouched.
 *
 * Reading is LAZY, line by line. The full catalog is ~34,000 products, and
 * buffering it would undo the streaming work WB-015 did for the CSV feeds.
 *
 * A malformed line is SKIPPED, not thrown. One corrupt line in a 34,000-line
 * feed must not discard the other 33,999 -- and a thrown parse would fail the
 * whole run and leave the catalog stale. Skips are counted and warned once at
 * the end, so a systematically broken feed is still visible rather than
 * silently thinning the catalog.
 */
export async function* parseAtdNdjson(filePath: string): AsyncIterable<ParsedRow> {
  const stream = fs.createReadStream(filePath, { encoding: "utf8" })
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })

  let skipped = 0
  try {
    for await (const line of rl) {
      const trimmed = line.trim()
      if (!trimmed) continue

      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        skipped++
        continue
      }

      // A line can be valid JSON and still not be a product: `null`, a
      // number, an array. flattenAtdProduct would reject those anyway, but
      // being explicit keeps the skip accounting honest.
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        skipped++
        continue
      }

      const row = flattenAtdProduct(parsed as AtdProduct)
      if (!row) {
        skipped++
        continue
      }

      yield row
    }
  } finally {
    // Runs on early `break` too, so an abandoned iteration does not leak a
    // file handle.
    rl.close()
    stream.destroy()
    if (skipped > 0) {
      console.warn(`[atd] parse skipped ${skipped} unusable line(s) in ${filePath}`)
    }
  }
}
