import '@/styles/index.css'

import { useTabsStore } from '@/stores/tabs-store'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'

import { TabBar } from './tab-bar'
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => () => {},
  useRouter: () => ({}),
}))
const layout = vi.hoisted(() => ({ tabBarStyle: 'fused', tabBarBackground: 'tinted' }))
vi.mock('@/context/layout-provider', () => ({ useLayout: () => layout }))

test('固定图标只在标签悬停或选中时显示', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const previousTabs = useTabsStore.getState()
  const root = createRoot(host)
  try {
    useTabsStore.setState({
      activeKey: '/active',
      tabs: ['/', '/pinned', '/active'].map((key) => ({
        key,
        href: key,
        routeId: key,
        title: key,
        pinned: key !== '/active',
        refreshVersion: 0,
      })),
    })
    flushSync(() => root.render(<TabBar />))

    /* oxlint-disable no-await-in-loop */
    for (const key of ['/', '/pinned']) {
      const tab = host.querySelector(`[data-tab-key="${key}"]`)!
      const pin = tab.querySelector('svg.lucide-pin')!.parentElement!
      expect(getComputedStyle(pin).opacity).toBe('0')
      // 每个标签的悬停与等待必须逐个串行验证，并行会互相打断悬停状态
      await page.getByText(key, { exact: true }).hover()
      await vi.waitFor(() => expect(getComputedStyle(pin).opacity).toBe('0.8'))

      flushSync(() => useTabsStore.setState({ activeKey: key }))
      await page.getByText('/active', { exact: true }).hover()
      await vi.waitFor(() => expect(getComputedStyle(pin).opacity).toBe('0.8'))
    }
    /* oxlint-enable no-await-in-loop */
  } finally {
    root.unmount()
    host.remove()
    useTabsStore.setState(previousTabs)
  }
})

async function captureTab(style: 'classic' | 'fused', activeKey: string, zoom: number) {
  const previousStyle = layout.tabBarStyle
  layout.tabBarStyle = style
  const host = document.createElement('div')
  host.style.cssText = `zoom:${zoom}; background:var(--background); padding-top:5px; padding-bottom:12px`
  document.body.append(host)
  const previousTabs = useTabsStore.getState()
  const root = createRoot(host)
  try {
    useTabsStore.setState({
      activeKey,
      tabs: ['', 'b', 'c'].map((k) => ({
        key: '/' + k,
        href: '/' + k,
        routeId: k,
        title: '组织部门',
        pinned: k === '',
        refreshVersion: 0,
      })),
    })
    flushSync(() => root.render(<TabBar />))
    const trailingSpace = (key: string) => {
      const tab = host.querySelector<HTMLElement>(`[data-tab-key="${key}"]`)!
      return (
        tab.getBoundingClientRect().right - tab.querySelector('span')!.getBoundingClientRect().right
      )
    }
    expect(trailingSpace('/')).toBeCloseTo(trailingSpace('/c'), 1)
    if (zoom === 1.25) {
      host.style.width = '335px'
      const list = host.querySelector<HTMLElement>('[role=tablist]')!
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      )
      list.scrollTo({ left: 35, behavior: 'instant' })
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    }
    const bar = host.querySelector('[data-slot=tab-bar]')!
    await vi.waitFor(() => {
      const list = host.querySelector<HTMLElement>('[role=tablist]')!
      expect(list.scrollLeft > 0).toBe(zoom === 1.25)
    })
    const raw = await page.screenshot({ base64: true, save: false })
    const img = new Image()
    img.src = 'data:image/png;base64,' + raw
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = img.width
    canvas.height = img.height
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(img, 0, 0)
    const selected = host.querySelector('[data-tab-key][data-active=true]')!.getBoundingClientRect()
    const x = Math.floor((selected.left + selected.right) / 2)
    // 34px 在 125% 缩放下为 42.5px，按浏览器绘制边界取最近的像素。
    const y = Math.round(bar.getBoundingClientRect().bottom)
    const sample = (col: number, row: number) => Array.from(ctx.getImageData(col, row, 1, 1).data)
    const bg = sample(x, y + 4)
    return { selected, bounds: bar.getBoundingClientRect(), sample, bg, x, y }
  } finally {
    root.unmount()
    host.remove()
    layout.tabBarStyle = previousStyle
    useTabsStore.setState(previousTabs)
  }
}

test('经典标签的上下边框颜色相同，底部保留分隔线', async () => {
  const { selected, sample, bg, x, y } = await captureTab('classic', '/b', 1)
  const border = sample(x, Math.floor(selected.top))
  expect(border).not.toEqual(sample(x, Math.floor(selected.top) + 3))
  expect(sample(x, Math.floor(selected.bottom) - 1)).toEqual(border)
  expect(sample(x, y - 1)).not.toEqual(bg)
})

async function captureFusedTab(activeKey: string, zoom: number) {
  const pixels = await captureTab('fused', activeKey, zoom)
  const { bounds, selected, sample, bg, x, y } = pixels
  for (let row = y - 3; row <= y + 1; row++) {
    expect(sample(x, row)).toEqual(bg)
  }
  const track = sample(Math.floor(bounds.right) - 4, y - 5)
  expect(track).not.toEqual(bg)
  const left = Math.max(Math.floor(bounds.left), Math.floor(selected.left - 18 * zoom))
  expect(sample(left, y - 1)).not.toEqual(track)
  expect(bounds.height / zoom).toBeCloseTo(34)
  return { ...pixels, track }
}

test.each([1, 1.25, 1.5])('融合标签在 %s 倍缩放下与顶边对齐且底部无接缝', async (zoom) => {
  const { selected, bounds } = await captureFusedTab('/b', zoom)
  expect((selected.top - bounds.top) / zoom).toBeCloseTo(0)
})

test('首个融合标签贴合左边缘，右下圆角平滑过渡', async () => {
  const { selected, bounds, sample, bg, x, y, track } = await captureFusedTab('/', 1)
  const edge = Math.floor(bounds.left)
  const top = Math.floor(selected.top)
  const rightEdge = Math.round(selected.right) - 1
  expect(selected.top - bounds.top).toBeCloseTo(0)
  expect(selected.left - edge).toBeCloseTo(0)
  expect(sample(edge, top)).toEqual(sample(x, top))
  expect(sample(edge, top)).not.toEqual(track)
  for (let row = top + 1; row < y; row++) {
    expect(sample(edge, row)).toEqual(bg)
  }
  expect(sample(rightEdge, top)).toEqual(track)
  expect(sample(rightEdge, y - 3)).toEqual(bg)
  expect(sample(rightEdge + 6, y - 1)).not.toEqual(track)
  expect(sample(rightEdge + 6, y - 1)).not.toEqual(bg)
})

test('拖动标签改变顺序，保留选中页并限制在同一固定分组内', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const previousTabs = useTabsStore.getState()
  const root = createRoot(host)
  try {
    const keys = ['/', '/pin', '/a', '/b', '/c']
    useTabsStore.setState({
      activeKey: '/b',
      tabs: keys.map((key, index) => ({
        key,
        href: key,
        routeId: key,
        title: key,
        pinned: index < 2,
        refreshVersion: 0,
      })),
    })
    flushSync(() => root.render(<TabBar />))
    const tab = (name: string) => page.getByRole('tab', { name, exact: true })
    const order = () => Array.from(host.querySelectorAll('[role=tab]'), (node) => node.textContent)
    await userEvent.dragAndDrop(tab('/a'), tab('/c'))
    await vi.waitFor(() => expect(order()).toEqual(['/', '/pin', '/b', '/c', '/a']))
    expect(useTabsStore.getState().activeKey).toBe('/b')
    await userEvent.dragAndDrop(tab('/a'), tab('/pin'))
    expect(order()).toEqual(['/', '/pin', '/b', '/c', '/a'])
    await userEvent.dragAndDrop(tab('/a'), tab('/b'))
    await vi.waitFor(() => expect(order()).toEqual(keys))
    await tab('/b').click()
    await userEvent.keyboard('{Shift>}{ArrowLeft}{/Shift}')
    expect(order()).toEqual(['/', '/pin', '/b', '/a', '/c'])
    expect(document.activeElement).toBe(tab('/b').element())
    await userEvent.keyboard('{Shift>}{ArrowLeft}{/Shift}')
    expect(order()).toEqual(['/', '/pin', '/b', '/a', '/c'])
  } finally {
    root.unmount()
    host.remove()
    useTabsStore.setState(previousTabs)
  }
})

test(
  '长标签栏拖动中实时让位，停在两端持续滚动，取消还原，松手保留落点',
  { timeout: 12000 },
  async () => {
    const host = document.createElement('div')
    host.style.width = '640px'
    document.body.append(host)
    const previous = useTabsStore.getState()
    const root = createRoot(host)
    try {
      const tabs = Array.from({ length: 24 }, (_, index) => ({
        key: '/' + index,
        href: '/' + index,
        routeId: String(index),
        title: '业务页面' + index,
        pinned: index === 0,
        refreshVersion: 0,
      }))
      useTabsStore.setState({ tabs, activeKey: '/2' })
      flushSync(() => root.render(<TabBar />))
      const list = host.querySelector<HTMLElement>('[role=tablist]')!
      const items = list.querySelectorAll<HTMLElement>('[data-tab-key]')
      await vi.waitFor(() => expect(host.querySelector('.lucide-chevron-right')).toBeTruthy())
      const bounds = list.getBoundingClientRect()
      let source = items[1]
      let dataTransfer: DataTransfer
      const drag = (type: string, clientX: number) => {
        const node = type === 'dragstart' || type === 'dragend' ? source : list
        node.dispatchEvent(
          new DragEvent(type, {
            clientX,
            clientY: bounds.top + bounds.height / 2,
            dataTransfer,
            bubbles: true,
            cancelable: true,
          }),
        )
      }
      const begin = () => {
        dataTransfer = new DataTransfer()
        const handle = source.querySelector('[role=tab]')!.getBoundingClientRect()
        drag('dragstart', handle.left + handle.width / 2)
      }
      begin()
      drag('dragover', bounds.right - 4)
      await vi.waitFor(() => expect(list.scrollLeft).toBeGreaterThan(150))
      expect(items[2].getBoundingClientRect().left).toBeLessThan(bounds.left)
      expect(parseFloat(items[2].style.translate)).toBeLessThan(-50)
      expect(useTabsStore.getState().tabs).toBe(tabs)
      drag('dragover', bounds.left + 4)
      await vi.waitFor(() => expect(list.scrollLeft).toBe(0))
      drag('dragover', bounds.left + bounds.width / 2)
      await vi.waitFor(() => expect(parseFloat(items[2].style.translate)).toBeLessThan(-50))
      drag('dragend', bounds.left)
      expect(items[2].style.translate).toBe('')
      expect(useTabsStore.getState().tabs).toBe(tabs)
      begin()
      drag('dragover', bounds.right - 4)
      await vi.waitFor(() => expect(list.scrollLeft).toBeGreaterThan(350), { timeout: 2000 })
      drag('drop', bounds.right - 4)
      await vi.waitFor(() => expect(list.querySelectorAll('[data-tab-key]')[1]).toBe(items[2]))
      expect(list.scrollLeft).toBeGreaterThan(350)
      expect(useTabsStore.getState().activeKey).toBe('/2')

      list.scrollTo({ left: list.scrollWidth, behavior: 'instant' })
      source = items[23]
      begin()
      drag('dragover', bounds.left + 4)
      await vi.waitFor(() => expect(list.scrollLeft).toBe(0), { timeout: 5000 })
      drag('drop', bounds.left + 4)
      await vi.waitFor(() => expect(list.querySelectorAll('[data-tab-key]')[1]).toBe(source))
      expect(useTabsStore.getState().tabs[0]).toBe(tabs[0])
    } finally {
      root.unmount()
      host.remove()
      useTabsStore.setState(previous)
    }
  },
)
