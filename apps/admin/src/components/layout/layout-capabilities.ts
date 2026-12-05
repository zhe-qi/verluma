export const LAYOUT_MODES = [
  'sidebar-nav',
  'sidebar-mixed-nav',
  'header-nav',
  'header-sidebar-nav',
  'mixed-nav',
  'header-mixed-nav',
  'full-content',
] as const

export type LayoutMode = (typeof LAYOUT_MODES)[number]

export type SurfaceTheme = 'light' | 'dark'

type ShellKind = 'sidebar-first' | 'header-first' | 'full-content'

type SidebarKind = 'none' | 'full' | 'sub' | 'mixed-double' | 'header-mixed-double'

type HeaderNavKind = 'none' | 'all' | 'top-level'

export interface LayoutCapabilities {
  /** 外框主轴形态：左侧通顶、顶部通顶或纯内容全屏 */
  readonly shellKind: ShellKind
  /** 是否展示顶栏 */
  readonly hasHeader: boolean
  /** 顶栏左侧是否展示品牌 Logo（顶部通顶布局专用） */
  readonly showHeaderBrand: boolean
  /** 是否展示标签页栏 */
  readonly hasTabBar: boolean
  /** 桌面端是否存在侧边导航区域 */
  readonly hasSidebar: boolean
  /** 桌面端侧边导航的具体形态 */
  readonly sidebarKind: SidebarKind
  /** 桌面端顶栏导航的具体形态 */
  readonly headerNavKind: HeaderNavKind
  /** 桌面端顶栏是否展示面包屑（顶栏放菜单时不展示，避免挤压水平导航） */
  readonly showBreadcrumb: boolean
  /** 是否展示侧栏折叠触发按钮 */
  readonly showSidebarTrigger: boolean
  /** 是否支持标准侧栏外观变体（内嵌 / 标准 / 悬浮） */
  readonly supportsSidebarVariant: boolean
  /** 是否支持标准侧栏折叠形态（图标收起 / 完全隐藏） */
  readonly supportsSidebarCollapse: boolean
  /** 是否支持侧栏宽度配置 */
  readonly supportsSidebarWidth: boolean
  /** 是否支持导航分组手风琴 / 多组展开切换 */
  readonly supportsNavGroupExpand: boolean
  /** 是否支持深色侧边栏配色 */
  readonly supportsSidebarTheme: boolean
  /** 是否支持深色顶栏配色 */
  readonly supportsHeaderTheme: boolean
  /** 是否为双列（含扩展面板）侧栏 */
  readonly isMixedDoubleSidebar: boolean
}

const LAYOUT_MODE_SET: ReadonlySet<string> = new Set(LAYOUT_MODES)

export function isLayoutMode(value: string | undefined): value is LayoutMode {
  return value !== undefined && LAYOUT_MODE_SET.has(value)
}

export function isSurfaceTheme(value: string | undefined): value is SurfaceTheme {
  return value === 'light' || value === 'dark'
}

const CAPABILITIES_BY_MODE: Record<LayoutMode, LayoutCapabilities> = {
  'sidebar-nav': {
    shellKind: 'sidebar-first',
    hasHeader: true,
    showHeaderBrand: false,
    hasTabBar: true,
    hasSidebar: true,
    sidebarKind: 'full',
    headerNavKind: 'none',
    showBreadcrumb: true,
    showSidebarTrigger: true,
    supportsSidebarVariant: true,
    supportsSidebarCollapse: true,
    supportsSidebarWidth: true,
    supportsNavGroupExpand: true,
    supportsSidebarTheme: true,
    supportsHeaderTheme: true,
    isMixedDoubleSidebar: false,
  },
  'sidebar-mixed-nav': {
    shellKind: 'sidebar-first',
    hasHeader: true,
    showHeaderBrand: false,
    hasTabBar: true,
    hasSidebar: true,
    sidebarKind: 'mixed-double',
    headerNavKind: 'none',
    showBreadcrumb: true,
    showSidebarTrigger: false,
    supportsSidebarVariant: false,
    supportsSidebarCollapse: false,
    supportsSidebarWidth: true,
    supportsNavGroupExpand: false,
    supportsSidebarTheme: true,
    supportsHeaderTheme: true,
    isMixedDoubleSidebar: true,
  },
  'header-nav': {
    shellKind: 'header-first',
    hasHeader: true,
    showHeaderBrand: true,
    hasTabBar: true,
    hasSidebar: false,
    sidebarKind: 'none',
    headerNavKind: 'all',
    showBreadcrumb: false,
    showSidebarTrigger: false,
    supportsSidebarVariant: false,
    supportsSidebarCollapse: false,
    supportsSidebarWidth: false,
    supportsNavGroupExpand: false,
    supportsSidebarTheme: false,
    supportsHeaderTheme: true,
    isMixedDoubleSidebar: false,
  },
  'header-sidebar-nav': {
    shellKind: 'header-first',
    hasHeader: true,
    showHeaderBrand: true,
    hasTabBar: true,
    hasSidebar: true,
    sidebarKind: 'full',
    headerNavKind: 'none',
    showBreadcrumb: true,
    showSidebarTrigger: true,
    supportsSidebarVariant: true,
    supportsSidebarCollapse: true,
    supportsSidebarWidth: true,
    supportsNavGroupExpand: true,
    supportsSidebarTheme: true,
    supportsHeaderTheme: true,
    isMixedDoubleSidebar: false,
  },
  'mixed-nav': {
    shellKind: 'header-first',
    hasHeader: true,
    showHeaderBrand: true,
    hasTabBar: true,
    hasSidebar: true,
    sidebarKind: 'sub',
    headerNavKind: 'top-level',
    showBreadcrumb: false,
    showSidebarTrigger: true,
    supportsSidebarVariant: true,
    supportsSidebarCollapse: true,
    supportsSidebarWidth: true,
    supportsNavGroupExpand: false,
    supportsSidebarTheme: true,
    supportsHeaderTheme: true,
    isMixedDoubleSidebar: false,
  },
  'header-mixed-nav': {
    shellKind: 'header-first',
    hasHeader: true,
    showHeaderBrand: true,
    hasTabBar: true,
    hasSidebar: true,
    sidebarKind: 'header-mixed-double',
    headerNavKind: 'top-level',
    showBreadcrumb: false,
    showSidebarTrigger: false,
    supportsSidebarVariant: false,
    supportsSidebarCollapse: false,
    supportsSidebarWidth: true,
    supportsNavGroupExpand: false,
    supportsSidebarTheme: true,
    supportsHeaderTheme: true,
    isMixedDoubleSidebar: true,
  },
  'full-content': {
    shellKind: 'full-content',
    hasHeader: false,
    showHeaderBrand: false,
    hasTabBar: false,
    hasSidebar: false,
    sidebarKind: 'none',
    headerNavKind: 'none',
    showBreadcrumb: false,
    showSidebarTrigger: false,
    supportsSidebarVariant: false,
    supportsSidebarCollapse: false,
    supportsSidebarWidth: false,
    supportsNavGroupExpand: false,
    supportsSidebarTheme: false,
    supportsHeaderTheme: false,
    isMixedDoubleSidebar: false,
  },
}

export function getLayoutCapabilities(mode: LayoutMode): LayoutCapabilities {
  return CAPABILITIES_BY_MODE[mode]
}
