import { Can } from '@/components/can'
import { DashboardShell } from '@/components/shells/dashboard-shell'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import {
  CacheKeysPanel,
  CacheKeysTable,
  CacheOverviewPanel,
  CacheOverviewSkeleton,
  HealthProbePanel,
  HealthProbeSkeleton,
  RuntimeMetricsSkeleton,
  RuntimeRefreshControls,
} from '@/features/system/ops-monitor/ops-skeleton'
import { m } from '@/paraglide/messages.js'
import { RefreshCw, Trash2 } from 'lucide-react'

export function OpsMonitorRouteFallback() {
  return (
    <DashboardShell>
      <div
        role="status"
        aria-label={m.route_loading()}
        inert
        className="pointer-events-none flex flex-col gap-4 select-none"
      >
        <section className="flex flex-col gap-3">
          <HealthProbePanel actions={<RuntimeRefreshControls />}>
            <HealthProbeSkeleton />
          </HealthProbePanel>
          <RuntimeMetricsSkeleton />
        </section>

        <section className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-medium">{m.ops_cache_title()}</h2>
            <span className="text-muted-foreground text-xs">{m.ops_cache_subtitle()}</span>
          </div>

          <CacheOverviewPanel
            actions={
              <Can permission="ops:write">
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="outline" size="sm" disabled>
                    <RefreshCw />
                    {m.ops_cache_refresh_authz()}
                  </Button>
                  <Button type="button" variant="destructive" size="sm" disabled>
                    <Trash2 />
                    {m.ops_cache_purge()}
                  </Button>
                </div>
              </Can>
            }
          >
            <CacheOverviewSkeleton />
          </CacheOverviewPanel>

          <CacheKeysPanel
            controls={
              <div className="flex flex-wrap items-center gap-2" aria-hidden="true">
                <Skeleton className="h-8 w-40" />
                <Skeleton className="h-8 w-56 max-w-full" />
                <Button type="button" variant="outline" size="sm" disabled>
                  <RefreshCw />
                  {m.ops_cache_refresh()}
                </Button>
              </div>
            }
          >
            <CacheKeysTable loading />
            <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3">
              <Skeleton className="h-3 w-28" />
              <Skeleton className="h-7 w-40" />
            </div>
          </CacheKeysPanel>
        </section>
      </div>
    </DashboardShell>
  )
}
