import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card-sections'
import { Checkbox } from '@/components/ui/checkbox'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { m } from '@/paraglide/messages.js'
import { Activity, DatabaseZap, KeyRound, RefreshCw } from 'lucide-react'
import { type ReactNode } from 'react'

export const probeGridClassName = 'flex flex-wrap gap-3'
export const probeCardClassName = 'border-border/60 min-w-0 flex-[1_1_14rem] border ring-0'
export const runtimeGridClassName = 'grid gap-3 md:grid-cols-2 xl:grid-cols-4'
export const overviewGridClassName = 'grid gap-3 sm:grid-cols-2 xl:grid-cols-4'

export function RuntimeRefreshControls({
  autoRefresh = false,
  onAutoRefreshChange,
  onRefresh,
  fetching = false,
}: {
  readonly autoRefresh?: boolean
  readonly onAutoRefreshChange?: (enabled: boolean) => void
  readonly onRefresh?: () => void
  readonly fetching?: boolean
}) {
  return (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-3">
      <label className="text-muted-foreground flex cursor-pointer items-center gap-2 text-xs">
        <Checkbox
          checked={autoRefresh}
          disabled={!onAutoRefreshChange}
          onCheckedChange={(checked) => onAutoRefreshChange?.(checked === true)}
        />
        {m.ops_runtime_auto_refresh()}
      </label>
      <Button variant="outline" size="sm" disabled={fetching || !onRefresh} onClick={onRefresh}>
        <RefreshCw className={fetching ? 'animate-spin' : undefined} />
        {m.ops_runtime_refresh()}
      </Button>
    </div>
  )
}

export function HealthProbePanel({
  actions,
  children,
}: {
  readonly actions: ReactNode
  readonly children: ReactNode
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Activity className="text-muted-foreground size-4" />
              {m.ops_probes_title()}
            </CardTitle>
            <CardDescription>{m.ops_probes_desc()}</CardDescription>
          </div>
          {actions}
        </div>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  )
}

export function HealthProbeSkeleton() {
  return (
    <div role="status" aria-label={m.route_loading()} className={probeGridClassName}>
      {Array.from({ length: 3 }, (_, index) => (
        <Card key={index} size="sm" className={probeCardClassName}>
          <CardContent className="space-y-2">
            <div className="flex h-5 items-center justify-between gap-3">
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-5 w-10 rounded-full" />
            </div>
            <div className="flex h-4 items-center justify-between gap-3">
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-3 w-12" />
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  )
}

export function RuntimeMetricsSkeleton() {
  return (
    <div aria-hidden="true" className={runtimeGridClassName}>
      {[3, 4, 5, 3].map((rows, cardIndex) => (
        <Card key={cardIndex} size="sm">
          <CardHeader>
            <CardTitle className="flex h-[1lh] items-center text-sm">
              <Skeleton className="h-3 w-24" />
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {Array.from({ length: rows }, (_, rowIndex) =>
              cardIndex === 1 && rowIndex === 2 ? (
                <Skeleton key={rowIndex} className="h-1.5 w-full rounded-full" />
              ) : (
                <div key={rowIndex} className="flex h-4 items-center justify-between gap-3">
                  <Skeleton className="h-3 w-16" />
                  <Skeleton className="h-3 w-12" />
                </div>
              ),
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  )
}

export function CacheOverviewPanel({
  actions,
  children,
}: {
  readonly actions: ReactNode
  readonly children: ReactNode
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2 text-sm">
              <DatabaseZap className="text-muted-foreground size-4" />
              {m.ops_cache_overview_title()}
            </CardTitle>
            <CardDescription>{m.ops_cache_overview_desc()}</CardDescription>
          </div>
          {actions}
        </div>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  )
}

export function CacheOverviewSkeleton() {
  return (
    <div role="status" aria-label={m.route_loading()} className="space-y-3">
      <div className={overviewGridClassName}>
        {Array.from({ length: 8 }, (_, index) => (
          <div key={index} className="border-border/60 bg-muted/30 rounded-lg border px-3 py-2">
            <div className="flex h-4 items-center">
              <Skeleton className="h-3 w-20" />
            </div>
            <div className="mt-1 flex h-5 items-center">
              <Skeleton className="h-4 w-14" />
            </div>
          </div>
        ))}
      </div>
      <div className="border-border/60 bg-muted/30 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2">
        <div>
          <div className="text-muted-foreground text-xs">{m.ops_cache_authz_version_label()}</div>
          <div className="flex h-7 items-center">
            <Skeleton className="h-4 w-12" />
          </div>
        </div>
        <p className="text-muted-foreground max-w-md text-xs">{m.ops_cache_authz_version_desc()}</p>
      </div>
    </div>
  )
}

export function CacheKeysPanel({
  controls,
  children,
}: {
  readonly controls: ReactNode
  readonly children: ReactNode
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2 text-sm">
              <KeyRound className="text-muted-foreground size-4" />
              {m.ops_cache_browse_title()}
            </CardTitle>
            <CardDescription>{m.ops_cache_browse_desc()}</CardDescription>
          </div>
          {controls}
        </div>
      </CardHeader>
      <CardContent className="px-0">{children}</CardContent>
    </Card>
  )
}

export function CacheKeysTable({
  loading,
  children,
}: {
  readonly loading: boolean
  readonly children?: ReactNode
}) {
  return (
    <Table aria-busy={loading}>
      <TableHeader>
        <TableRow>
          <TableHead className="min-w-56">{m.ops_cache_col_key()}</TableHead>
          <TableHead className="w-28">{m.ops_cache_col_type()}</TableHead>
          <TableHead className="w-24 text-end">{m.ops_cache_col_ttl()}</TableHead>
          <TableHead className="w-24 text-end">{m.ops_cache_col_size()}</TableHead>
          <TableHead className="w-40">{m.ops_cache_col_semantics()}</TableHead>
          <TableHead className="w-0 text-end">{m.ops_cache_col_actions()}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {loading
          ? Array.from({ length: 4 }, (_, index) => (
              <TableRow key={index} aria-hidden="true" className="h-11 hover:bg-transparent">
                <TableCell>
                  <Skeleton className="h-3 w-36" />
                </TableCell>
                <TableCell>
                  <Skeleton className="h-4 w-12 rounded-full" />
                </TableCell>
                <TableCell>
                  <Skeleton className="ms-auto h-3 w-10" />
                </TableCell>
                <TableCell>
                  <Skeleton className="ms-auto h-3 w-10" />
                </TableCell>
                <TableCell>
                  <Skeleton className="h-3 w-16" />
                </TableCell>
                <TableCell>
                  <Skeleton className="ms-auto size-4" />
                </TableCell>
              </TableRow>
            ))
          : children}
      </TableBody>
    </Table>
  )
}
