import { evaluateUserPermission } from '@/components/can'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useState } from 'react'

import { ExportsTab } from './exports-tab'
import { ImportsTab } from './imports-tab'

export type CenterTabKey = 'exports' | 'imports'

const TAB_LABELS: Record<CenterTabKey, () => string> = {
  exports: m.exports_tab_exports,
  imports: m.exports_tab_imports,
}

/**
 * 从地址栏读取初始标签页：支持 `/system/exports?tab=imports` 直接跳转到导入中心，
 * 便于「用户管理」等页面一键跳转，无需改动路由校验。
 */
function readInitialTab(): CenterTabKey {
  if (typeof window === 'undefined') {
    return 'exports'
  }
  return new URLSearchParams(window.location.search).get('tab') === 'imports'
    ? 'imports'
    : 'exports'
}

/**
 * 同步当前标签页到地址栏 query，保持链接可分享且不触发整页刷新。
 */
function syncTabToUrl(tab: CenterTabKey): void {
  if (typeof window === 'undefined') {
    return
  }
  const url = new URL(window.location.href)
  if (tab === 'exports') {
    url.searchParams.delete('tab')
  } else {
    url.searchParams.set('tab', tab)
  }
  window.history.replaceState(window.history.state, '', url)
}

function CenterTabBar({
  activeTab,
  onChange,
  showImports,
}: {
  activeTab: CenterTabKey
  onChange: (tab: CenterTabKey) => void
  showImports: boolean
}) {
  const tabs: CenterTabKey[] = showImports ? ['exports', 'imports'] : ['exports']
  return (
    <div
      role="tablist"
      aria-label={m.exports_tablist_label()}
      className="border-border bg-muted/40 inline-flex items-center gap-1 rounded-lg border p-0.5"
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
              'focus-visible:border-ring focus-visible:ring-ring/50 inline-flex h-7 items-center rounded-md px-3 text-sm font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:ring-3',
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
  const [activeTab, setActiveTab] = useState<CenterTabKey>(readInitialTab)

  const effectiveTab: CenterTabKey =
    activeTab === 'imports' && !canReadImports ? 'exports' : activeTab

  function handleTabChange(nextTab: CenterTabKey) {
    setActiveTab(nextTab)
    syncTabToUrl(nextTab)
  }

  const tabBar = (
    <CenterTabBar
      activeTab={effectiveTab}
      onChange={handleTabChange}
      showImports={canReadImports}
    />
  )

  if (effectiveTab === 'imports') {
    return <ImportsTab tabBar={tabBar} />
  }

  return <ExportsTab tabBar={tabBar} />
}
