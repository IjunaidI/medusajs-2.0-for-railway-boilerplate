/**
 * WB-131 -- ATD supplies wholesale `cost` and nothing else.
 *
 * Measured on the live sandbox 2026-08-23 across 200 `custom wheels` +
 * 199 `passenger tires`:
 *
 *   cost    399/399 populated
 *   msrp      0/399
 *   retail    0/399
 *   map      76/199 on tires, 0/200 on wheels
 *
 * That collides with a hard gate. `pipeline/stage.ts` drops any row whose
 * `msrpUsd` is not > 0 as "invalid-price", so wiring ATD in without a
 * computed price yields a run that succeeds, logs nothing, and imports zero
 * products. This module is what makes the ATD catalog importable at all.
 *
 * Two rules encoded here are business rules, not arithmetic:
 *
 *   1. MAP is a FLOOR, not a price. It is the minimum the manufacturer
 *      permits us to ADVERTISE, so it clamps upward and never downward.
 *   2. No cost means no product. It is tempting to fall back to MAP when
 *      cost is missing, since MAP is a real number and would rescue the
 *      row -- but MAP is not a cost basis, so pricing off it could sell at
 *      a loss silently. Returning 0 hands the row to the invalid-price
 *      gate, which is the correct outcome.
 *
 * Prices are DOLLARS here: the catalog convention is dollars in Medusa,
 * integer cents in Meilisearch, and `msrpUsd` flows straight into
 * `prices.amount`.
 */
export interface AtdPricingConfig {
  /** Multiplier applied to wholesale cost. 1.4 = cost + 40%. */
  markupMultiplier: number
  /**
   * Rounding style. `1` rounds to whole dollars; anything else (the
   * default) rounds up to the next `.99`.
   */
  roundTo?: number
}

export const DEFAULT_ATD_MARKUP = 1.4

function isPositiveFinite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0
}

export function computeAtdRetailPrice(
  input: { costUsd: number; mapUsd: number },
  config: AtdPricingConfig
): number {
  // A malformed markup -- a bad env value, a missing config -- must not
  // become 0 and silently empty the ATD catalog. Fall back, keep the row.
  const markup = isPositiveFinite(config.markupMultiplier)
    ? config.markupMultiplier
    : DEFAULT_ATD_MARKUP

  // No usable cost basis: drop the row rather than guess at a price.
  if (!isPositiveFinite(input.costUsd)) return 0

  const target = input.costUsd * markup
  const marked =
    config.roundTo === 1
      ? Math.round(target)
      : // Round UP to the next .99, matching the rest of the catalog. An
        // exact dollar amount lands a cent under (200.00 -> 199.99), which
        // is deliberate: .99 is the house style and one cent of margin is
        // not worth a special case.
        Math.ceil(target) - 0.01

  const floor = isPositiveFinite(input.mapUsd) ? input.mapUsd : 0

  // max() and not a re-round: shaving a $190.00 MAP floor down to $189.99
  // to look tidy would breach the agreement by a cent.
  return Number(Math.max(marked, floor).toFixed(2))
}
