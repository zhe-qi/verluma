import { describe, expect, it } from 'vitest'

import { MIN_WATERMARK_COVERAGE, watermarkCoverage } from './security-watermark-utils'

describe('水印覆盖率', () => {
  const target = { left: 10, top: 20, right: 110, bottom: 220 }

  it('完整覆盖及超出目标边界都按百分之百计算', () => {
    expect(watermarkCoverage(target, target)).toBe(1)
    expect(watermarkCoverage({ left: 0, top: 0, right: 120, bottom: 230 }, target)).toBe(1)
  })

  it('以相交区域计算覆盖率，接受恰好百分之九十五', () => {
    expect(watermarkCoverage({ ...target, right: 105 }, target)).toBe(MIN_WATERMARK_COVERAGE)
    expect(watermarkCoverage({ ...target, right: 104 }, target)).toBeLessThan(
      MIN_WATERMARK_COVERAGE,
    )
    expect(watermarkCoverage({ ...target, left: 30, top: 60 }, target)).toBeCloseTo(0.64)
  })

  it('完全移出目标时覆盖为零，折叠的目标无需覆盖', () => {
    expect(watermarkCoverage({ ...target, left: 110, right: 210 }, target)).toBe(0)
    expect(watermarkCoverage(target, { ...target, right: target.left })).toBe(1)
  })
})
