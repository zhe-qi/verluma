import {
  draggable,
  dropTargetForElements,
  type ElementEventBasePayload,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter'
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine'
import { disableNativeDragPreview } from '@atlaskit/pragmatic-drag-and-drop/element/disable-native-drag-preview'

export function registerTabDrag(list: HTMLElement, move: (key: string, target: string) => void) {
  const track = list.closest<HTMLElement>('[data-tab-track]')!
  const tabs = Array.from(list.querySelectorAll<HTMLElement>('[data-tab-key]')).slice(1)
  let preview: ReturnType<typeof startPreview> | undefined

  function update({ location }: ElementEventBasePayload) {
    preview?.update(location.current.input.clientX, location.current.dropTargets.length > 0)
  }

  return combine(
    dropTargetForElements({
      element: track,
      canDrop: ({ source }) => source.data.tabList === list,
    }),
    ...tabs.map((element) =>
      draggable({
        element,
        dragHandle: element.querySelector<HTMLElement>('[role=tab]')!,
        getInitialData: () => ({ tabList: list }),
        onGenerateDragPreview: disableNativeDragPreview,
        onDragStart: ({ location }) => {
          preview = startPreview(list, tabs, element, location.initial.input.clientX)
        },
        onDrag: update,
        onDropTargetChange: update,
        onDrop: (event) => {
          update(event)
          const target = preview?.finish()
          preview = undefined
          if (target && target !== element) {
            move(element.dataset.tabKey!, target.dataset.tabKey!)
          }
        },
      }),
    ),
    () => preview?.finish(),
  )
}

function startPreview(
  list: HTMLElement,
  tabs: HTMLElement[],
  source: HTMLElement,
  initialX: number,
) {
  // 命中检测始终用拖动前的位置，避免相邻标签让位后反复触发换位。
  const group = tabs.filter((tab) => tab.dataset.pinned === source.dataset.pinned)
  const from = group.indexOf(source)
  const slots = group.map((tab) => ({
    tab,
    left: tab.offsetLeft,
    right: tab.offsetLeft + tab.offsetWidth,
    shift: 0,
  }))
  const origin = slots[from]
  const first = slots[0]
  const last = slots[slots.length - 1]
  const width = source.offsetWidth + parseFloat(getComputedStyle(list).columnGap)
  const scale = list.getBoundingClientRect().width / list.offsetWidth
  const initialScroll = list.scrollLeft
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches
  const active = group.find((tab) => tab.dataset.active === 'true')
  let x = initialX
  let inside = false
  let frame = 0
  let previous = performance.now()
  source.setAttribute('data-dragging', '')

  function placement(bounds: DOMRect) {
    const pointer = (x - bounds.left) / scale + list.scrollLeft
    // 滚到最左端时指针会落在首页上，仍允许放到本组首位。
    const atLeftEdge = list.scrollWidth > list.clientWidth && x <= bounds.left + 32
    if (
      !inside ||
      (pointer < first.left && !atLeftEdge) ||
      (pointer > last.right && last.tab !== tabs.at(-1))
    ) {
      return { to: from, delta: 0 }
    }
    const distance = (x - initialX) / scale + list.scrollLeft - initialScroll
    const delta = Math.max(first.left - origin.left, Math.min(last.right - origin.right, distance))
    let to = from
    for (const [index, slot] of slots.entries()) {
      const middle = (slot.left + slot.right) / 2
      if (index > from && origin.right + delta >= middle) {
        to = index
      } else if (index < from && origin.left + delta <= middle) {
        to = Math.min(to, index)
      }
    }
    return { to, delta }
  }

  function tick(now: number) {
    const elapsed = Math.max(0, Math.min(40, now - previous))
    previous = now
    const bounds = list.getBoundingClientRect()
    const edge = Math.min(56, bounds.width / 4)
    const speed =
      Math.max(-1, Math.min(1, (x - bounds.left) / edge - 1)) +
      Math.max(0, Math.min(1, 1 - (bounds.right - x) / edge))
    if (
      inside &&
      speed &&
      (speed < 0 || last.tab === tabs.at(-1) || last.right > list.scrollLeft + list.clientWidth)
    ) {
      list.scrollBy({ left: speed * elapsed * 0.85, behavior: 'instant' })
    }
    const { to, delta } = placement(bounds)
    for (const [index, slot] of slots.entries()) {
      const offset = index > from && index <= to ? -width : index < from && index >= to ? width : 0
      const next =
        index === from
          ? delta
          : reducedMotion || Math.abs(offset - slot.shift) < 0.5
            ? offset
            : slot.shift + (offset - slot.shift) * (1 - Math.exp(-elapsed / 36))
      if (slot.shift !== next) {
        slot.shift = next
        slot.tab.style.translate = next + 'px'
        if (slot.tab === active) {
          list.style.setProperty('--tab-shift', next + 'px')
        }
      }
    }
    frame = requestAnimationFrame(tick)
  }
  frame = requestAnimationFrame(tick)

  return {
    update(clientX: number, overTrack: boolean) {
      x = clientX
      inside = overTrack
    },
    finish() {
      cancelAnimationFrame(frame)
      const { to } = placement(list.getBoundingClientRect())
      source.removeAttribute('data-dragging')
      list.style.removeProperty('--tab-shift')
      for (const tab of group) {
        tab.style.removeProperty('translate')
      }
      return group[to]
    },
  }
}
