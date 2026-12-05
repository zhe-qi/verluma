type RectEdges = Pick<DOMRectReadOnly, 'left' | 'top' | 'right' | 'bottom'>

export const MIN_WATERMARK_COVERAGE = 0.95

export function watermarkCoverage(overlay: RectEdges, target: RectEdges): number {
  const targetArea = (target.right - target.left) * (target.bottom - target.top)
  if (targetArea <= 0) {
    return 1
  }

  const width = Math.max(
    0,
    Math.min(overlay.right, target.right) - Math.max(overlay.left, target.left),
  )
  const height = Math.max(
    0,
    Math.min(overlay.bottom, target.bottom) - Math.max(overlay.top, target.top),
  )
  return (width * height) / targetArea
}
