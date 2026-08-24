import { z } from "zod"

/**
 * WB-131 -- the minimum a flattened ATD row must carry to become a tire.
 *
 * Same philosophy as the wheel schema: small on purpose. Without a size
 * token there is no variant axis (`tireSizeLabel` would fall back to the
 * part number and every size would look like its own product), and without
 * a brand there is no collection.
 */
export const atdTireRawRowSchema = z.object({
  atdproductnumber: z.string().min(1),
  brand: z.string().min(1),
  spec_size: z.string().min(1),
})
