import { clamp, type Transform } from './transform'

export function gestures(
  stage: HTMLElement,
  current: () => Transform,
  change: (next: Transform, group?: string) => void,
  end: () => void,
) {
  const points = new Map<number, PointerEvent>()
  function center() {
    const [a, b = a] = [...points.values()],
      rect = stage.getBoundingClientRect()
    return {
      x: ((a.x + b.x) / 2 - rect.left - rect.width / 2) / (0.7 * rect.width),
      y: ((a.y + b.y) / 2 - rect.top - rect.height / 2) / (0.7 * rect.width),
      d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      old: current(),
    }
  }
  let base: ReturnType<typeof center>
  function down(e: PointerEvent) {
    if (points.size >= 2) {
      return
    }
    points.set(e.pointerId, e)
    stage.setPointerCapture(e.pointerId)
    base = center()
    stage.dataset.moving = 'true'
  }
  function move(e: PointerEvent) {
    if (!points.has(e.pointerId)) {
      return
    }
    points.set(e.pointerId, e)
    const p = center(),
      o = base.old
    const z = clamp(Math.round((o.z * p.d) / base.d), 100, 400)
    change(
      { ...o, z, x: p.x - ((base.x - o.x) * z) / o.z, y: p.y - ((base.y - o.y) * z) / o.z },
      'drag',
    )
  }
  function up(e: PointerEvent) {
    if (!points.delete(e.pointerId)) {
      return
    }
    if (points.size) {
      base = center()
    } else {
      end()
      delete stage.dataset.moving
    }
  }
  function wheel(e: WheelEvent) {
    e.preventDefault()
    const rect = stage.getBoundingClientRect(),
      o = current(),
      z = clamp(o.z - Math.sign(e.deltaY) * 5, 100, 400)
    const x = (e.clientX - rect.left - rect.width / 2) / (0.7 * rect.width),
      y = (e.clientY - rect.top - rect.height / 2) / (0.7 * rect.width)
    change({ ...o, z, x: x - ((x - o.x) * z) / o.z, y: y - ((y - o.y) * z) / o.z }, 'wheel')
  }
  stage.addEventListener('wheel', wheel, { passive: false })
  stage.addEventListener('pointerdown', down)
  stage.addEventListener('pointermove', move)
  stage.addEventListener('lostpointercapture', up)
  return () => {
    stage.removeEventListener('wheel', wheel)
    stage.removeEventListener('pointerdown', down)
    stage.removeEventListener('pointermove', move)
    stage.removeEventListener('lostpointercapture', up)
  }
}
