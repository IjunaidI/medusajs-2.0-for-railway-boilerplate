import { NormalizedRecord, ParsedRow } from "../types"
import { AtdAdapterBase } from "../atd/adapter-base"
import { AtdPricingConfig } from "../atd/pricing"
import { normalizeAtdWheelRow } from "./normalize"

/**
 * WB-131 -- ATD wheels.
 *
 * `custom wheels` only. ATD also exposes `steel wheels` and `ag wheels`, but
 * neither is a Wheel Builds product line, and pulling them would add
 * thousands of rows the storefront would never show. Overridable via
 * `productGroups` if that changes.
 */
export class AtdWheelAdapter extends AtdAdapterBase {
  readonly vendorCode = "atd-wheels"
  protected readonly defaultProductGroups = ["custom wheels"]

  protected normalizeRow(row: ParsedRow, pricing: AtdPricingConfig): NormalizedRecord {
    return normalizeAtdWheelRow(row, pricing)
  }
}
