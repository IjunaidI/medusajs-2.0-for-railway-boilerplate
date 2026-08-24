import { VendorAdapter } from './types'
import { WheelProsWheelAdapter } from './wheelpros-wheels'
import { WheelProsTireAdapter } from './wheelpros-tires'
import { AtdWheelAdapter } from './atd-wheels'
import { AtdTireAdapter } from './atd-tires'

export function resolveAdapter(vendorCode: string, deps?: any): VendorAdapter {
  switch (vendorCode) {
    case 'wheelpros-wheels':
      return new WheelProsWheelAdapter(deps)
    case 'wheelpros-tires':
      return new WheelProsTireAdapter(deps)
    case 'atd-wheels':
      return new AtdWheelAdapter(deps)
    case 'atd-tires':
      return new AtdTireAdapter(deps)
    default:
      throw new Error(`Unknown vendor adapter: ${vendorCode}`)
  }
}
