import { z } from "zod"

/**
 * WB-131 -- the minimum a flattened ATD row must carry to become a wheel.
 *
 * Deliberately small. The pipeline has its own gates downstream (image
 * reachability, price), and over-validating here would drop rows the catalog
 * wants for fields nothing actually reads. These four are the ones whose
 * absence makes the row meaningless: no SKU means no key, no brand means no
 * collection, and no diameter/width means no variant axis.
 */
export const atdWheelRawRowSchema = z.object({
  atdproductnumber: z.string().min(1),
  brand: z.string().min(1),
  spec_wheeldiameter: z.string().min(1),
  spec_wheelwidth: z.string().min(1),
})
