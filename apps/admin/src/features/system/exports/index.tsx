import { evaluateUserPermission } from '@/components/can'
import { resolveTaskCenterTab, type CenterTabKey } from '@/config/exports.gen'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { getRouteApi } from '@tanstack/react-router'
import type { ReactNode } from 'react'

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

function CenterTabBar({
  activeTab,
  onChange,
  tabs,
}: {
  activeTab: CenterTabKey
  onChange: (tab: CenterTabKey) => void
  tabs: CenterTabKey[]
}) {
  return (
    <div
      role="tablist"
      aria-label={m.exports_tablist_label()}
      className="border-border bg-muted/40 inline-flex h-9 gap-1 rounded-lg border p-0.5"
    >
      {tabs.map((tab) => {
        const isActive = activeTab === tab
        return (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(tab)}
            className={cn(
              'focus-visible:border-ring focus-visible:ring-ring/50 inline-flex items-center rounded-md px-3 text-sm font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:ring-3',
              isActive
                ? 'bg-background text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {TAB_LABELS[tab]()}
          </button>
        )
      })}
    </div>
  )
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
  if (!canReadImports && !canReadExports) {
    return null
  }

  const activeTab = resolveTaskCenterTab(tab, canReadImports, canReadExports)
  const tabs: CenterTabKey[] = []
  if (canReadExports) {
    tabs.push('exports')
  }
  if (canReadImports) {
    tabs.push('imports')
  }

  const tabBar = (
    <CenterTabBar
      activeTab={activeTab}
      tabs={tabs}
      onChange={(tab) => void navigate({ search: { tab }, replace: true })}
    />
  )
  const Tab = activeTab === 'imports' ? ImportsTab : ExportsTab
  return (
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
  )
}
