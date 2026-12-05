import { describe, expect, it } from 'vitest'

import { clampWindowRect, computeResizedRect, type WindowRect } from './use-window-geometry'

const VIEWPORT = { width: 1440, height: 900 }
const ORIGIN: WindowRect = { x: 260, y: 110, width: 920, height: 680 }

describe('设置弹窗拖拽与 8 向缩放几何计算', () => {
  it('拖拽到边缘时保留顶栏和足够横向可见宽度，不让窗口丢失', () => {
    expect(clampWindowRect({ ...ORIGIN, x: -900, y: -40 }, VIEWPORT)).toEqual({
      x: -800,
      y: 8,
      width: 920,
      height: 680,
    })

    expect(clampWindowRect({ ...ORIGIN, x: 1400, y: 890 }, VIEWPORT)).toEqual({
      x: 1320,
      y: 852,
      width: 920,
      height: 680,
    })
  })

  it('从东南角放大与缩小，并遵守最小尺寸约束', () => {
    expect(computeResizedRect(ORIGIN, 'se', 120, 80, VIEWPORT)).toEqual({
      x: 260,
      y: 110,
      width: 1040,
      height: 760,
    })

    expect(computeResizedRect(ORIGIN, 'se', -600, -500, VIEWPORT)).toEqual({
      x: 260,
      y: 110,
      width: 560,
      height: 420,
    })
  })

  it('从西北角缩放时锁住右下角不漂移，并在最小尺寸处停止移动左上角', () => {
    const shrunk = computeResizedRect(ORIGIN, 'nw', 600, 500, VIEWPORT)
    expect(shrunk).toEqual({
      x: ORIGIN.x + ORIGIN.width - 560,
      y: ORIGIN.y + ORIGIN.height - 420,
      width: 560,
      height: 420,
    })

    const expanded = computeResizedRect(ORIGIN, 'nw', -400, -200, VIEWPORT)
    expect(expanded.x).toBe(8)
    expect(expanded.y).toBe(8)
    expect(expanded.x + expanded.width).toBe(ORIGIN.x + ORIGIN.width)
    expect(expanded.y + expanded.height).toBe(ORIGIN.y + ORIGIN.height)
  })
})
