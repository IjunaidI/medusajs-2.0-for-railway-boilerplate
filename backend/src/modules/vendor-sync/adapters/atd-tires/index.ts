import { NormalizedRecord, ParsedRow } from "../types"
import { AtdAdapterBase } from "../atd/adapter-base"
import { AtdPricingConfig } from "../atd/pricing"
import { normalizeAtdTireRow } from "./normalize"

/**
 * WB-131 -- ATD tires.
 *
 * Passenger and light-truck only. ATD's other seven tire groups (medium
 * truck, farm, industrial, OTR, boat trailer, trailer, small) are commercial
 * lines the storefront does not sell; including them would roughly triple
 * the pull for rows that would never be listed.
 *
 * NOTE: tire and wheel product groups cannot be mixed in one ATD search --
 * their spec families are incompatible -- which is a second reason the two
 * adapters stay separate rather than sharing one pull.
 */
export class AtdTireAdapter extends AtdAdapterBase {
  readonly vendorCode = "atd-tires"
  protected readonly defaultProductGroups = ["passenger tires", "light truck tires"]

  protected normalizeRow(row: ParsedRow, pricing: AtdPricingConfig): NormalizedRecord {
    return normalizeAtdTireRow(row, pricing)
  }
}
