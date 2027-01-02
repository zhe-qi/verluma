export const initial = { x: 0, y: 0, z: 100, r: 0, f: 1, b: 100, c: 100, s: 100 }
export type Transform = typeof initial
export const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v))
// 坐标以裁剪框边长为单位，原点在圆心。先水平镜像，再按 90° 的倍数旋转。
export function bounds(src: ImageBitmap, state: Transform) {
  const scale = state.z / 100 / Math.min(src.width, src.height)
  const [w, h] = state.r % 2 ? [src.height, src.width] : [src.width, src.height]
  const mx = (w * scale - 1) / 2,
    my = (h * scale - 1) / 2
  return { ...state, x: clamp(state.x, -mx, mx), y: clamp(state.y, -my, my) }
}
export function crop(src: ImageBitmap, { x, y, z, f, r }: Transform) {
  const side = (Math.min(src.width, src.height) * 100) / z,
    rad = (r * Math.PI) / 2
  const left = clamp(
    src.width / 2 - side / 2 - f * (x * Math.cos(rad) + y * Math.sin(rad)) * side,
    0,
    src.width - side,
  )
  const top = clamp(
    src.height / 2 - side / 2 - (-x * Math.sin(rad) + y * Math.cos(rad)) * side,
    0,
    src.height - side,
  )
  return { left, top, side }
}
export interface Job {
  src: ImageBitmap
  state: Transform
  size: number
  quality: number | null
  png: boolean
}
