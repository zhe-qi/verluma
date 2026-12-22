import '@/styles/index.css'

import { SidebarProvider } from '@/components/ui/sidebar'
import { TooltipProvider } from '@/components/ui/tooltip'
import { LayoutProvider, useLayout, type LayoutMode } from '@/context/layout-provider'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import {
  createRef,
  useEffect,
  useImperativeHandle,
  useState,
  type ComponentProps,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { assert, expect, onTestFinished, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import { AdminShell } from './admin-shell'
import { LAYOUT_MODES } from './layout-capabilities'
import { Main } from './main'

vi.mock('@tanstack/react-router', () => {
  const location = { href: '/', pathname: '/', hash: '', state: {} }
  const matches = [{ pathname: '/', staticData: {} }]
  const navigate = () => Promise.resolve()
  const router = { state: { location } }
  return {
    Link: ({
      to,
      preload: _preload,
      ...props
    }: ComponentProps<'a'> & {
      to: string
      preload?: boolean
    }) => <a href={to} {...props} />,
    useLocation: ({ select }: { select: (current: typeof location) => unknown }) =>
      select(location),
    useMatches: ({ select }: { select?: (current: typeof matches) => unknown } = {}) =>
      select ? select(matches) : matches,
    useNavigate: () => navigate,
    useRouter: () => router,
  }
})
vi.mock('@/features/system/notifications/notification-bell', () => ({
  NotificationBell: () => null,
}))
// 布局测试不接入收件箱查询，真实入口和开关组合由 ai-proposals.spec.ts 验证。
vi.mock('@/config/proposals.gen', () => ({ ProposalReview: () => null }))
vi.mock('@/components/locale-switch', () => ({ LocaleSwitch: () => null }))
vi.mock('@/components/theme-switch', () => ({ ThemeSwitch: () => null }))
vi.mock('@/components/profile-dropdown', () => ({ ProfileDropdown: () => null }))
vi.mock('@/components/search', () => ({ Search: () => null }))
vi.mock('@/components/sign-out-dialog', () => ({ SignOutDialog: () => null }))
vi.mock('@/lib/startup-config', () => ({ useSiteName: () => '测试工作台' }))
vi.mock('@/lib/route-chunks', () => ({ preloadRouteChunk: () => {} }))

type LayoutControls = Pick<
  ReturnType<typeof useLayout>,
  | 'setLayoutMode'
  | 'setSidebarTheme'
  | 'setHeaderTheme'
  | 'setVariant'
  | 'setBrandStyle'
  | 'resetLayout'
>

function LayoutHarness({
  controls,
  children,
}: {
  controls: Ref<LayoutControls>
  children: ReactNode
}) {
  const { setLayoutMode, setSidebarTheme, setHeaderTheme, setVariant, setBrandStyle, resetLayout } =
    useLayout()
  useImperativeHandle(controls, () => ({
    setLayoutMode,
    setSidebarTheme,
    setHeaderTheme,
    setVariant,
    setBrandStyle,
    resetLayout,
  }))

  return (
    <SidebarProvider className="flex-col">
      <AdminShell>{children}</AdminShell>
    </SidebarProvider>
  )
}

function renderShell(children: ReactNode, mode: LayoutMode = 'sidebar-nav') {
  const preferences = {
    layout_mode: mode,
    layout_last_non_full_mode: 'sidebar-nav',
    layout_variant: 'inset',
    layout_collapsible: 'icon',
    layout_sidebar_theme: 'light',
    layout_header_theme: 'light',
    layout_mixed_sidebar_fixed: 'true',
  }
  const storage = window.localStorage
  const previousPreferences = Object.keys(preferences).map(
    (key) => [key, storage.getItem(key)] as const,
  )
  for (const [key, value] of Object.entries(preferences)) {
    storage.setItem(key, value)
  }

  const previousAuth = useAuthStore.getState().auth
  useAuthStore.setState({
    auth: {
      ...previousAuth,
      user: {
        id: 'layout-browser-test',
        name: '测试用户',
        username: null,
        avatarUrl: null,
        departmentName: null,
        dataScope: 'SELF_ONLY',
        roles: [],
        permissions: [],
        isSuperAdmin: false,
        mustChangePassword: false,
        twoFactorEnabled: false,
      },
    },
  })

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const controls = createRef<LayoutControls>()
  onTestFinished(() => {
    root.unmount()
    host.remove()
    useAuthStore.setState({ auth: previousAuth })
    for (const [key, value] of previousPreferences) {
      if (value === null) {
        storage.removeItem(key)
      } else {
        storage.setItem(key, value)
      }
    }
  })

  flushSync(() => {
    root.render(
      <TooltipProvider>
        <LayoutProvider>
          <LayoutHarness controls={controls}>{children}</LayoutHarness>
        </LayoutProvider>
      </TooltipProvider>,
    )
  })
  if (mode === 'full-content') {
    flushSync(() => controls.current!.setLayoutMode(mode))
  }

  return { host, controls }
}

test('侧栏品牌默认卡片，平铺后保持高度并在重新挂载时恢复，重置回卡片', () => {
  const storage = window.localStorage
  const previous = Object.entries(storage)
  onTestFinished(() => {
    for (const key of Object.keys(storage)) {
      if (key.startsWith('layout_')) {
        storage.removeItem(key)
      }
    }
    for (const [key, value] of previous) {
      if (key.startsWith('layout_')) {
        storage.setItem(key, value)
      }
    }
  })
  storage.removeItem('layout_brand_style')
  const brand = (host: HTMLElement) =>
    host.querySelector<HTMLElement>('[data-sidebar="header"] [data-sidebar="menu-item"]')!
  const first = renderShell(<div />)
  const item = brand(first.host)
  const height = item.offsetHeight
  expect(getComputedStyle(item).boxShadow).not.toBe('none')
  flushSync(() => first.controls.current!.setBrandStyle('flat'))
  expect(getComputedStyle(item).boxShadow).toBe('none')
  expect(item.offsetHeight).toBe(height)

  const second = renderShell(<div />)
  expect(getComputedStyle(brand(second.host)).boxShadow).toBe('none')
  flushSync(() => second.controls.current!.resetLayout())
  expect(getComputedStyle(brand(second.host)).boxShadow).not.toBe('none')
  expect(storage.getItem('layout_brand_style')).toBe('card')
})

function StatefulProbe({ mounts }: { mounts: RefObject<number> }) {
  const [value, setValue] = useState('')
  useEffect(() => {
    mounts.current += 1
  }, [mounts])

  return (
    <input
      aria-label="布局状态探针"
      value={value}
      onChange={(event) => setValue(event.target.value)}
    />
  )
}

test('切遍七种布局和退出全屏时保留子组件及已输入的内容', async () => {
  const mounts = { current: 0 }
  const { host, controls } = renderShell(<StatefulProbe mounts={mounts} />, 'header-mixed-nav')
  const field = page.getByRole('textbox', { name: '布局状态探针' })
  const value = '布局切换前输入的内容'
  await field.fill(value)

  function expectPreservedState(mode: LayoutMode) {
    expect(host.querySelector('[data-slot="admin-shell"]')).toHaveAttribute(
      'data-layout-mode',
      mode,
    )
    expect(mounts.current).toBe(1)
    expect(field.element()).toHaveValue(value)
  }

  const windowedModes = LAYOUT_MODES.filter((mode) => mode !== 'full-content')
  for (const mode of windowedModes) {
    flushSync(() => controls.current!.setLayoutMode(mode))
    expectPreservedState(mode)
  }

  const previousMode = windowedModes.at(-1)!
  flushSync(() => controls.current!.setLayoutMode('full-content'))
  expectPreservedState('full-content')

  const exitButton = host.querySelector('[data-slot="full-content-exit"] button')!
  await page.elementLocator(exitButton).click()
  await expect
    .poll(() => host.querySelector('[data-slot="admin-shell"]')?.getAttribute('data-layout-mode'))
    .toBe(previousMode)
  expectPreservedState(previousMode)
  expect(host.querySelector('[data-slot="full-content-exit"]')).toBeNull()
})

const layoutNames: Record<LayoutMode, string> = {
  'sidebar-nav': '内嵌垂直布局',
  'sidebar-mixed-nav': '双列菜单',
  'header-nav': '水平布局',
  'header-sidebar-nav': '内嵌侧边导航',
  'mixed-nav': '混合垂直布局',
  'header-mixed-nav': '混合双列',
  'full-content': '内容全屏',
}

test.each(LAYOUT_MODES.map((mode) => ({ mode, name: layoutNames[mode] })))(
  '卡片滚动在 $name 下锁定视口高度且无外层溢出',
  ({ mode }) => {
    const { host } = renderShell(
      <div data-active-route="" className="flex min-h-0 flex-1 flex-col">
        <Main fixed>
          <div data-testid="card-scroll" className="min-h-0 flex-1 overflow-y-auto">
            <div style={{ height: '200vh' }} />
          </div>
        </Main>
      </div>,
      mode,
    )
    const shell = host.querySelector('[data-slot="admin-shell"]')!
    const card = host.querySelector(
      '[data-active-route] [data-layout="fixed"] [data-testid="card-scroll"]',
    )!

    expect(shell).toHaveAttribute('data-layout-mode', mode)
    expect(Math.abs(shell.getBoundingClientRect().height - window.innerHeight)).toBeLessThanOrEqual(
      1,
    )
    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(window.innerHeight + 1)
    expect(card.clientHeight).toBeGreaterThan(0)
    expect(card.scrollHeight).toBeGreaterThan(card.clientHeight)
  },
)

function backgroundLightness(element: Element) {
  // 浏览器把 OKLCH 和半透明色统一转换成 sRGB，便于按同一尺度比较计算背景色。
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')!
  context.fillStyle = getComputedStyle(element).backgroundColor
  context.fillRect(0, 0, 1, 1)
  const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data
  expect(alpha).toBeGreaterThan(230)
  return (0.2126 * red! + 0.7152 * green! + 0.0722 * blue!) / 255
}

test('桌面内嵌布局使用轻阴影，所有暗色背景另加细轮廓', async () => {
  const root = document.documentElement
  const wasDark = root.classList.contains('dark')
  const darkBackground = root.dataset.darkBackground
  root.classList.remove('dark')
  onTestFinished(async () => {
    root.classList.toggle('dark', wasDark)
    if (darkBackground === undefined) {
      delete root.dataset.darkBackground
    } else {
      root.dataset.darkBackground = darkBackground
    }
    await page.viewport(1024, 720)
  })

  const { host, controls } = renderShell(<div />)
  const sidebar = host.querySelector('[data-slot="sidebar-container"]')!
  const content = host.querySelector('[data-slot="admin-content-column"]')!
  const lightShadow = getComputedStyle(content).boxShadow
  expect(lightShadow).not.toBe('none')
  expect(getComputedStyle(content).outlineStyle).toBe('none')

  root.classList.add('dark')
  expect(getComputedStyle(sidebar).borderRightWidth).toBe('0px')

  for (const preset of ['black', 'cool', 'charcoal', 'custom']) {
    root.dataset.darkBackground = preset
    const { boxShadow, outlineStyle, outlineWidth } = getComputedStyle(content)
    assert.deepStrictEqual(
      { boxShadow, outlineStyle, outlineWidth },
      { boxShadow: lightShadow, outlineStyle: 'solid', outlineWidth: '1px' },
      preset,
    )
  }

  flushSync(() => controls.current!.setVariant('sidebar'))
  expect(getComputedStyle(sidebar).borderRightWidth).toBe('1px')
  expect(getComputedStyle(content).boxShadow).toBe('none')
  expect(getComputedStyle(content).outlineStyle).toBe('none')

  flushSync(() => controls.current!.setVariant('inset'))
  await page.viewport(430, 720)
  expect(getComputedStyle(content).boxShadow).toBe('none')
  expect(getComputedStyle(content).outlineStyle).toBe('none')
})

test('浅色模式下分别启用深色侧栏与顶栏时主内容区保持浅色', () => {
  const root = document.documentElement
  const wasDark = root.classList.contains('dark')
  root.classList.remove('dark')
  onTestFinished(() => {
    root.classList.toggle('dark', wasDark)
  })

  const { host, controls } = renderShell(<div />)
  const content = host.querySelector('[data-slot="admin-content-column"]')!
  const header = host.querySelector('[data-slot="admin-header"]')!
  const sidebar = host.querySelector('[data-slot="sidebar-inner"]')!
  const initialContent = backgroundLightness(content)
  const initialHeader = backgroundLightness(header)
  const initialSidebar = backgroundLightness(sidebar)
  expect(initialContent).toBeGreaterThan(0.85)
  expect(initialHeader).toBeGreaterThan(0.85)
  expect(initialSidebar).toBeGreaterThan(0.85)

  flushSync(() => controls.current!.setSidebarTheme('dark'))
  expect(sidebar.closest('[data-sidebar-theme="dark"]')).not.toBeNull()
  expect(backgroundLightness(sidebar)).toBeLessThan(initialContent - 0.4)
  expect(backgroundLightness(content)).toBe(initialContent)
  expect(backgroundLightness(header)).toBe(initialHeader)

  flushSync(() => {
    controls.current!.setSidebarTheme('light')
    controls.current!.setHeaderTheme('dark')
  })
  expect(header).toHaveAttribute('data-header-theme', 'dark')
  expect(backgroundLightness(header)).toBeLessThan(initialContent - 0.4)
  expect(backgroundLightness(content)).toBe(initialContent)
  expect(backgroundLightness(sidebar)).toBe(initialSidebar)
})

test('双列菜单可以取消固定和重新固定可见的子菜单面板', async () => {
  const { host } = renderShell(<div />, 'sidebar-mixed-nav')
  const panel = page.elementLocator(host.querySelector('[data-slot="mixed-sidebar-panel"]')!)
  const overview = panel.getByRole('link', { name: m.nav_overview() })

  await expect.element(panel).toHaveAttribute('data-pinned', 'true')
  await expect.element(overview).toBeVisible()
  // 让图标列先记录悬停入口，取消固定后面板仍以预览形式显示。
  await page.getByRole('button', { name: m.nav_group_workspace(), exact: true }).hover()
  await panel.getByRole('button', { name: m.nav_unpin_sub_panel() }).click()
  await expect.element(panel).toHaveAttribute('data-pinned', 'false')
  await expect.element(overview).toBeVisible()

  await panel.getByRole('button', { name: m.nav_pin_sub_panel() }).click()
  await expect.element(panel).toHaveAttribute('data-pinned', 'true')
  await expect.element(overview).toBeVisible()
})

test('双列菜单顶栏可收起和展开第二列，收起后仍可悬停预览', async () => {
  const { host } = renderShell(<div />, 'sidebar-mixed-nav')
  const sidebar = host.querySelector('[data-slot="mixed-sidebar"]')!
  const rail = sidebar.querySelector('[data-slot="mixed-sidebar-rail"]')!
  const gap = sidebar.querySelector('[data-slot="mixed-sidebar-gap"]')!
  const header = page.elementLocator(host.querySelector('[data-slot="admin-header"]')!)
  const panel = () => sidebar.querySelector('[data-slot="mixed-sidebar-panel"]')
  const expandedWidth = gap.getBoundingClientRect().width
  const collapsedWidth = rail.getBoundingClientRect().width
  expect(expandedWidth).toBeGreaterThan(collapsedWidth)

  await header.getByRole('button', { name: '收起第二列导航' }).click()
  await expect.poll(panel).toBeNull()
  await expect.poll(() => gap.getBoundingClientRect().width).toBe(collapsedWidth)
  expect(window.localStorage.getItem('layout_mixed_sidebar_fixed')).toBe('false')

  await page.getByRole('button', { name: m.nav_group_workspace(), exact: true }).hover()
  await expect.poll(() => panel()?.getAttribute('data-pinned')).toBe('false')
  expect(gap.getBoundingClientRect().width).toBe(collapsedWidth)

  const expand = header.getByRole('button', { name: '展开第二列导航' })
  await expect.element(expand).toBeVisible()
  await header.hover()
  await expect.poll(panel).toBeNull()
  await expand.click()
  await expect.poll(() => panel()?.getAttribute('data-pinned')).toBe('true')
  await expect.poll(() => gap.getBoundingClientRect().width).toBe(expandedWidth)
  expect(window.localStorage.getItem('layout_mixed_sidebar_fixed')).toBe('true')
})
