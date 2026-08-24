/**
 * WB-131 -- collapse ATD's `boltpattern1..4` keys into the single raw string
 * the rest of this codebase expects.
 *
 * The join format is load-bearing and NOT obvious:
 *
 *   canonicalBoltPatterns("5X110/115")   -> ["5x110", "5x115"]   correct
 *   canonicalBoltPatterns("5X110/5X115") -> ["5x110", "5x127"]   WRONG
 *
 * The naive join repeats the lug count after the slash, where the
 * canonicaliser expects a bare circle. It then reads that "5" as 5 INCHES and
 * converts it to 127mm -- producing 5x127, which is a real bolt pattern
 * (5x5"). So the wrong format does not fail loudly; it silently invents a
 * plausible fitment and corrupts vehicle matching.
 */

const BLANKS = new Set(["", "BLANK", "CALL", "NONE", "N/A", "-"])

interface Split {
  lugs: string
  circle: string
}

/** "5X110" / "5 x 110" -> { lugs: "5", circle: "110" }; null if unparseable. */
function splitPattern(raw: string): Split | null {
  const upper = raw.toUpperCase().replace(/\s+/g, "").trim()
  if (BLANKS.has(upper)) return null

  const parts = upper.split("X")
  if (parts.length !== 2) return null

  const lugs = parts[0].trim()
  const circle = parts[1].trim()
  if (!lugs || !circle) return null
  if (!Number.isFinite(Number(lugs)) || !Number.isFinite(Number(circle))) return null

  return { lugs, circle }
}

/**
 * Build the raw bolt-pattern string for one ATD row.
 *
 * Multi-drilled wheels emit `"5X110/115"` -- lug count once, then bare
 * circles -- which is exactly what `canonicalBoltPatterns` expands correctly.
 *
 * When lug counts DIFFER across the patterns, only the first survives. The
 * dual format cannot express two lug counts (everything after the slash
 * inherits the first pattern's count), so emitting "5X114.3/139.7" for a
 * 5-lug plus a 6-lug wheel would advertise a 5x139.7 fitment the wheel does
 * not have. Not observed in the sampled data -- all 55 multi-pattern wheels
 * shared a lug count -- but silently wrong is the failure mode this module
 * exists to prevent, so it is refused rather than assumed away.
 */
export function atdBoltPatternRaw(raw: Record<string, string | undefined>): string {
  const values = [1, 2, 3, 4]
    .map((i) => (raw[`spec_boltpattern${i}`] ?? "").trim())
    .filter(Boolean)

  if (!values.length) return ""

  const parsed = values.map(splitPattern)
  const first = parsed.find(Boolean)

  // Unparseable: pass the raw value through rather than blanking it, so the
  // canonicaliser and a human both still get a chance at it.
  if (!first) return values[0].toUpperCase().replace(/\s+/g, "")

  const lugs = first.lugs
  const circles: string[] = []
  for (const p of parsed) {
    if (!p) continue
    // A differing lug count cannot be represented -- stop and keep what we
    // can prove rather than inventing a fitment.
    if (p.lugs !== lugs) continue
    if (!circles.includes(p.circle)) circles.push(p.circle)
  }

  return `${lugs}X${circles.join("/")}`
}
