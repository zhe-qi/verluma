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

/** 统一环比展示：百分比与百分点分别带上正确单位，持平直接显示中文。 */
export function formatDelta(delta: number, unit: 'percent' | 'points'): string {
  if (delta === 0) {
    return '持平'
  }
  const sign = delta > 0 ? '+' : '-'
  const abs = Math.abs(delta)
  const text = abs >= 10 ? abs.toFixed(0) : abs.toFixed(1)
  return `${sign}${text}${unit === 'points' ? ' 百分点' : '%'}`
}

/** 环比徽章统一使用默认中性色标，不再用红绿区分涨跌。 */
export const DELTA_TONE_CLASS: Readonly<Record<DeltaTone, string>> = {
  up: 'border-border text-muted-foreground border',
  down: 'border-border text-muted-foreground border',
  flat: 'border-border text-muted-foreground border',
}

/** 千分位计数展示。 */
export function formatCount(value: number): string {
  return value.toLocaleString('zh-CN')
}
