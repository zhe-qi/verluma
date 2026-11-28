import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Skeleton } from '@/components/ui/skeleton'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { useQuery } from '@tanstack/react-query'
import { Activity, Cpu, MemoryStick, RadioTower, RefreshCw, Server } from 'lucide-react'
import { type ReactNode, useState } from 'react'

import { type OpsHealthProbe } from '@verluma/contract'

import { clampPercent, formatBytesMb, formatDuration, formatMs, formatPercent } from './ops-format'
import { HEALTH_STATUS_META, PROBE_STATUS_META } from './ops-meta'

function MetricRow({ label, value }: { readonly label: string; readonly value: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium tabular-nums">{value}</span>
    </div>
  )
}

function ProbeCard({ probe }: { readonly probe: OpsHealthProbe }) {
  const meta = PROBE_STATUS_META[probe.status]
  return (
    <Card size="sm" className="border-border/60 border ring-0">
      <CardContent className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-xs font-medium">{probe.name}</span>
          <Badge variant={meta.variant}>{meta.label}</Badge>
        </div>
        <div className="text-muted-foreground text-xs tabular-nums">延迟 {probe.latencyMs} ms</div>
        {probe.detail ? (
          <p className="text-destructive line-clamp-2 text-xs" title={probe.detail}>
            {probe.detail}
          </p>
        ) : (
          <p className="text-muted-foreground text-xs">未返回异常信息</p>
        )}
      </CardContent>
    </Card>
  )
}

/**
 * 运行态与健康探针工作区：展示进程、内存、事件循环、SSE 与依赖探针，并支持手动 / 自动刷新。
 */
export function RuntimeSection() {
  const [autoRefresh, setAutoRefresh] = useState(false)

  const runtimeQuery = useQuery({
    ...orpc.ops.runtimeStatus.queryOptions(),
    refetchInterval: autoRefresh ? 15_000 : false,
  })

  const runtime = runtimeQuery.data

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-medium">运行态与健康探针</h2>
          {runtime ? (
            <>
              <Badge variant={HEALTH_STATUS_META[runtime.status].variant}>
                {HEALTH_STATUS_META[runtime.status].label}
              </Badge>
              <span className="text-muted-foreground text-xs tabular-nums">
                采集于 {formatDateTime(runtime.timestamp)}
              </span>
            </>
          ) : null}
        </div>
        <div className="flex items-center gap-3">
          <label className="text-muted-foreground flex cursor-pointer items-center gap-2 text-xs">
            <Checkbox
              checked={autoRefresh}
              onCheckedChange={(checked) => setAutoRefresh(checked === true)}
            />
            自动刷新（15 秒）
          </label>
          <Button
            variant="outline"
            size="sm"
            disabled={runtimeQuery.isFetching}
            onClick={() => void runtimeQuery.refetch()}
          >
            <RefreshCw className={runtimeQuery.isFetching ? 'animate-spin' : undefined} />
            刷新
          </Button>
        </div>
      </div>

      {runtimeQuery.isLoading ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, index) => (
            <Skeleton key={index} className="h-32 rounded-xl" />
          ))}
        </div>
      ) : runtimeQuery.isError ? (
        <Card>
          <CardContent className="flex flex-wrap items-center justify-between gap-3 py-6">
            <div className="space-y-1">
              <p className="font-medium">运行态数据加载失败</p>
              <p className="text-muted-foreground text-xs">请稍后重试，或检查后端服务可用性。</p>
            </div>
            <Button variant="outline" size="sm" onClick={() => void runtimeQuery.refetch()}>
              重新加载
            </Button>
          </CardContent>
        </Card>
      ) : runtime ? (
        <>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <Activity className="text-muted-foreground size-4" />
                依赖健康探针
              </CardTitle>
              <CardDescription>已注册基础设施依赖的实时健康检查结果</CardDescription>
            </CardHeader>
            <CardContent>
              {runtime.probes.length === 0 ? (
                <Empty className="border border-dashed py-8">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Activity />
                    </EmptyMedia>
                    <EmptyTitle>暂无健康探针</EmptyTitle>
                    <EmptyDescription>当前进程尚未注册基础设施探针。</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                  {runtime.probes.map((probe) => (
                    <ProbeCard key={probe.name} probe={probe} />
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            <Card size="sm">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <Server className="text-muted-foreground size-4" />
                  进程信息
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                <MetricRow label="Node 版本" value={runtime.nodeVersion} />
                <MetricRow label="进程 PID" value={runtime.pid} />
                <MetricRow label="运行时长" value={formatDuration(runtime.uptimeSeconds)} />
              </CardContent>
            </Card>

            <Card size="sm">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <MemoryStick className="text-muted-foreground size-4" />
                  内存占用
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                <MetricRow label="RSS" value={formatBytesMb(runtime.memory.rssBytes)} />
                <MetricRow
                  label="Heap Used / Total"
                  value={`${formatBytesMb(runtime.memory.heapUsedBytes)} / ${formatBytesMb(runtime.memory.heapTotalBytes)}`}
                />
                <div className="bg-muted h-1.5 w-full overflow-hidden rounded-full">
                  <div
                    className="bg-primary h-full rounded-full transition-[width]"
                    style={{
                      width: `${clampPercent(
                        runtime.memory.heapTotalBytes === 0
                          ? 0
                          : (runtime.memory.heapUsedBytes / runtime.memory.heapTotalBytes) * 100,
                      )}%`,
                    }}
                  />
                </div>
                <MetricRow label="External" value={formatBytesMb(runtime.memory.externalBytes)} />
              </CardContent>
            </Card>

            <Card size="sm">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <Cpu className="text-muted-foreground size-4" />
                  Event Loop 与 CPU
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                <MetricRow label="P50" value={formatMs(runtime.eventLoop.p50Ms)} />
                <MetricRow label="P99" value={formatMs(runtime.eventLoop.p99Ms)} />
                <MetricRow label="Mean" value={formatMs(runtime.eventLoop.meanMs)} />
                <MetricRow label="Max" value={formatMs(runtime.eventLoop.maxMs)} />
                <MetricRow label="CPU 占用率" value={formatPercent(runtime.cpu.usagePercent)} />
              </CardContent>
            </Card>

            <Card size="sm">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <RadioTower className="text-muted-foreground size-4" />
                  SSE 实时连接
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2">
                <MetricRow
                  label="活跃连接"
                  value={`${runtime.sse.totalConnections} / ${runtime.sse.maxTotal}`}
                />
                <MetricRow label="在线用户" value={runtime.sse.onlineUsers} />
                <MetricRow label="单用户上限" value={runtime.sse.maxPerUser} />
              </CardContent>
            </Card>
          </div>
        </>
      ) : null}
    </section>
  )
}
