import { describe, expect, it } from 'vitest'

import {
  getLayoutCapabilities,
  isLayoutMode,
  isSurfaceTheme,
  LAYOUT_MODES,
  type LayoutCapabilities,
  type LayoutMode,
} from './layout-capabilities'

const layoutCases = [
  {
    mode: 'sidebar-nav',
    shellKind: 'sidebar-first',
    sidebarKind: 'full',
    headerNavKind: 'none',
  },
  {
    mode: 'sidebar-mixed-nav',
    shellKind: 'sidebar-first',
    sidebarKind: 'mixed-double',
    headerNavKind: 'none',
  },
  {
    mode: 'header-nav',
    shellKind: 'header-first',
    sidebarKind: 'none',
    headerNavKind: 'all',
  },
  {
    mode: 'header-sidebar-nav',
    shellKind: 'header-first',
    sidebarKind: 'full',
    headerNavKind: 'none',
  },
  {
    mode: 'mixed-nav',
    shellKind: 'header-first',
    sidebarKind: 'sub',
    headerNavKind: 'top-level',
  },
  {
    mode: 'header-mixed-nav',
    shellKind: 'header-first',
    sidebarKind: 'header-mixed-double',
    headerNavKind: 'top-level',
  },
  {
    mode: 'full-content',
    shellKind: 'full-content',
    sidebarKind: 'none',
    headerNavKind: 'none',
  },
] satisfies (Pick<LayoutCapabilities, 'shellKind' | 'sidebarKind' | 'headerNavKind'> & {
  mode: LayoutMode
})[]

describe('布局模式与区域主题校验', () => {
  it('列出全部七种布局模式', () => {
    expect(LAYOUT_MODES).toEqual(layoutCases.map(({ mode }) => mode))
  })

  it.each(layoutCases)('接受 $mode 布局模式', ({ mode }) => {
    expect(isLayoutMode(mode)).toBe(true)
  })

  it.each([
    { label: '缺失值', value: undefined },
    { label: '空字符串', value: '' },
    { label: '未知模式', value: 'header-only' },
    { label: '大小写变体', value: 'SIDEBAR-NAV' },
    { label: '带空格的模式', value: 'sidebar-nav ' },
  ])('拒绝布局模式的$label', ({ value }) => {
    expect(isLayoutMode(value)).toBe(false)
  })

  it.each(['light', 'dark'])('接受 %s 区域主题', (value) => {
    expect(isSurfaceTheme(value)).toBe(true)
  })

  it.each([
    { label: '缺失值', value: undefined },
    { label: '空字符串', value: '' },
    { label: '跟随系统', value: 'system' },
    { label: '大小写变体', value: 'Dark' },
    { label: '带空格的主题', value: 'light ' },
  ])('拒绝区域主题的$label', ({ value }) => {
    expect(isSurfaceTheme(value)).toBe(false)
  })
})

describe('布局能力矩阵', () => {
  it.each(layoutCases)(
    '$mode 的外框、菜单、侧栏控件与配色符合布局规则',
    ({ mode, shellKind, sidebarKind, headerNavKind }) => {
      const hasHeader = shellKind !== 'full-content'
      const hasSidebar = sidebarKind !== 'none'
      const hasStandardSidebar = sidebarKind === 'full' || sidebarKind === 'sub'
      const isMixedDoubleSidebar =
        sidebarKind === 'mixed-double' || sidebarKind === 'header-mixed-double'

      expect(getLayoutCapabilities(mode)).toEqual({
        shellKind,
        hasHeader,
        showHeaderBrand: shellKind === 'header-first',
        hasTabBar: hasHeader,
        hasSidebar,
        sidebarKind,
        headerNavKind,
        showBreadcrumb: hasHeader && headerNavKind === 'none',
        showSidebarTrigger: hasStandardSidebar,
        supportsSidebarVariant: hasStandardSidebar,
        supportsSidebarCollapse: hasStandardSidebar,
        supportsSidebarWidth: hasSidebar,
        supportsNavGroupExpand: sidebarKind === 'full',
        supportsSidebarTheme: hasSidebar,
        supportsHeaderTheme: hasHeader,
        isMixedDoubleSidebar,
      })
    },
  )
})
