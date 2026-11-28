import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'

/** 环比涨跌语义：正向、负向、持平。 */
export type DeltaTone = 'up' | 'down' | 'flat'

/** 将环比数值映射为语义档位，供徽章与色标共用。 */
export function resolveDeltaTone(delta: number): DeltaTone {
  if (delta > 0) {
    return 'up'
  }
  if (delta < 0) {
    return 'down'
  }
  return 'flat'
}

/** 统一环比展示：百分比与百分点分别带上正确单位，持平使用本地化文案。 */
export function formatDelta(delta: number, unit: 'percent' | 'points'): string {
  if (delta === 0) {
    return m.dashboard_unchanged()
  }
  const sign = delta > 0 ? '+' : '-'
  const abs = Math.abs(delta)
  const text = abs >= 10 ? abs.toFixed(0) : abs.toFixed(1)
  return unit === 'points' ? m.dashboard_delta_points({ value: sign + text }) : `${sign}${text}%`
}

/** 环比徽章统一使用默认中性色标，不再用红绿区分涨跌。 */
export const DELTA_TONE_CLASS: Readonly<Record<DeltaTone, string>> = {
  up: 'border-border text-muted-foreground border',
  down: 'border-border text-muted-foreground border',
  flat: 'border-border text-muted-foreground border',
}

/** 千分位计数展示。 */
export function formatCount(value: number): string {
  return value.toLocaleString(getLocale())
}
