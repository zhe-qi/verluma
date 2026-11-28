import { DashboardShell } from '@/components/shells/dashboard-shell'

import { CacheSection } from './cache-section'
import { RuntimeSection } from './runtime-section'

/**
 * 系统运行与缓存监控页：上半区展示运行态与健康探针，下半区治理 Redis 受控缓存。
 */
export function OpsMonitorPage() {
  return (
    <DashboardShell>
      <RuntimeSection />
      <CacheSection />
    </DashboardShell>
  )
}
