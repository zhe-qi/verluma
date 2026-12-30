import { resolveTaskCenterTab, type CenterTabKey } from '@/app/modules/exports.gen'
import { evaluateUserPermission } from '@/components/can'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { Tabs } from '@base-ui/react/tabs'
import { getRouteApi } from '@tanstack/react-router'
import { useLayoutEffect, useRef, type ReactNode } from 'react'

import { ExportsTab } from './exports-tab'
import { ImportsTab } from './imports-tab'

export interface TaskTabProps {
  tabBar: ReactNode
  detailId: string | null
  setDetailId: (id: string | null) => void
}

const route = getRouteApi('/_authenticated/system/exports')

const TAB_LABELS: Record<CenterTabKey, () => string> = {
  exports: m.exports_tab_exports,
  imports: m.exports_tab_imports,
}

/**
 * 导入导出中心：以「异步导出 / 异步导入」双标签承载导出任务与批量导入流程。
 */
export function ExportsPage() {
  const user = useAuthStore((state) => state.auth.user)
  const canReadImports = evaluateUserPermission(user, 'import:read')
  const canReadExports = evaluateUserPermission(user, 'export:read')
  const { tab, id } = route.useSearch()
  const navigate = route.useNavigate()
  const activeTab =
    canReadImports || canReadExports
      ? resolveTaskCenterTab(tab, canReadImports, canReadExports)
      : null
  const activeButton = useRef<HTMLElement>(null)
  const focusTab = useRef<CenterTabKey | null>(null)
  // 工具栏随任务列表重新挂载，仅恢复本次切换的焦点。
  useLayoutEffect(() => {
    if (focusTab.current === activeTab) {
      activeButton.current?.focus({ preventScroll: true })
    }
    focusTab.current = null
  }, [activeTab])

  if (!activeTab) {
    return null
  }
  const tabs: CenterTabKey[] = []
  if (canReadExports) {
    tabs.push('exports')
  }
  if (canReadImports) {
    tabs.push('imports')
  }

  const tabBar = (
    <Tabs.List
      activateOnFocus
      aria-label={m.exports_tablist_label()}
      className="border-border bg-muted/40 inline-flex h-9 gap-1 rounded-lg border p-0.5"
    >
      {tabs.map((value) => (
        <Tabs.Tab
          key={value}
          value={value}
          ref={value === activeTab ? activeButton : undefined}
          className="focus-visible:border-ring focus-visible:ring-ring/50 text-muted-foreground hover:text-foreground data-active:bg-background data-active:text-foreground inline-flex items-center rounded-md px-3 text-sm font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:ring-3 data-active:shadow-sm"
        >
          {TAB_LABELS[value]()}
        </Tabs.Tab>
      ))}
    </Tabs.List>
  )
  const Tab = activeTab === 'imports' ? ImportsTab : ExportsTab
  return (
    <Tabs.Root
      value={activeTab}
      onValueChange={(tab: CenterTabKey) => {
        focusTab.current = tab
        void navigate({ search: { tab }, replace: true })
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <Tabs.Panel value={activeTab} className="flex min-h-0 flex-1 flex-col" tabIndex={-1}>
        <Tab
          tabBar={tabBar}
          detailId={tab === activeTab ? (id ?? null) : null}
          setDetailId={(id) =>
            void navigate({
              search: { tab: activeTab, id: id ?? undefined },
              replace: true,
              resetScroll: false,
            })
          }
        />
      </Tabs.Panel>
    </Tabs.Root>
  )
}
