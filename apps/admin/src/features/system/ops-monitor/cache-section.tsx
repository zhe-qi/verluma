import { Can } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { RowAction, RowActions } from '@/components/row-actions'
import { TableSearchInput } from '@/components/table-search-input'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Combobox } from '@/components/ui/combobox'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronLeft, ChevronRight, DatabaseZap, KeyRound, RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import {
  OPS_CACHE_NAMESPACES,
  type OpsCacheKeyItem,
  type OpsCacheNamespace,
  type PurgeCacheByPrefixInput,
} from '@verluma/contract'

import { formatKeySize, formatPercent, formatTtl } from './ops-format'
import {
  CACHE_MODE_META,
  CACHE_NAMESPACE_DESCRIPTIONS,
  CACHE_NAMESPACE_LABELS,
  NAMESPACE_PURGE_PREFIX,
} from './ops-meta'
import { PurgeCacheDialog } from './purge-cache-dialog'

function OverviewMetric({
  label,
  value,
}: {
  readonly label: string
  readonly value: React.ReactNode
}) {
  return (
    <div className="border-border/60 bg-muted/30 rounded-lg border px-3 py-2">
      <div className="text-muted-foreground text-xs">{label}</div>
      <div className="mt-1 text-sm font-medium tabular-nums">{value}</div>
    </div>
  )
}

/**
 * Redis 缓存治理工作区：总览指标、全站权限缓存刷新、受控前缀清理与 SCAN 游标键名浏览。
 */
export function CacheSection() {
  const queryClient = useQueryClient()
  const [namespace, setNamespace] = useState<OpsCacheNamespace>('authz:')
  const [keywordInput, setKeywordInput] = useState('')
  const [keyword, setKeyword] = useState('')
  const [cursorStack, setCursorStack] = useState<string[]>([])
  const [invalidateOpen, setInvalidateOpen] = useState(false)
  const [purgeOpen, setPurgeOpen] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<OpsCacheKeyItem | null>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setKeyword(keywordInput.trim())
      setCursorStack([])
    }, 300)
    return () => window.clearTimeout(timer)
  }, [keywordInput])

  const cursor = cursorStack[cursorStack.length - 1] ?? '0'

  const overviewQuery = useQuery({
    ...orpc.ops.cacheOverview.queryOptions(),
  })

  const keysQuery = useQuery({
    ...orpc.ops.listCacheKeys.queryOptions({
      input: {
        namespace,
        keyword: namespace !== 'captcha:' && keyword.length > 0 ? keyword : undefined,
        cursor,
        limit: 30,
      },
    }),
  })

  function refreshCacheQueries() {
    void queryClient.invalidateQueries({ queryKey: orpc.ops.cacheOverview.key() })
    void queryClient.invalidateQueries({ queryKey: orpc.ops.listCacheKeys.key() })
  }

  const invalidateMutation = useMutation({
    mutationFn: () => orpcClient.ops.invalidateAuthzCache(),
    onSuccess: (result) => {
      toast.success(`权限缓存版本已刷新：v${result.previousVersion} → v${result.currentVersion}`)
      setInvalidateOpen(false)
      refreshCacheQueries()
    },
    onError: (error) => applyServerError(error),
  })

  const deleteMutation = useMutation({
    mutationFn: (input: PurgeCacheByPrefixInput) => orpcClient.ops.purgeCacheByPrefix(input),
    onSuccess: (result) => {
      toast.success(`已删除缓存键，实际清理 ${result.deletedCount} 个键`)
      setPendingDelete(null)
      refreshCacheQueries()
    },
    onError: (error) => applyServerError(error),
  })

  const overview = overviewQuery.data
  const items = keysQuery.data?.items ?? EMPTY_ARRAY
  const hasMore = keysQuery.data?.hasMore ?? false
  const nextCursor = keysQuery.data?.nextCursor ?? null
  const canNext = hasMore && nextCursor !== null && nextCursor !== '0'

  const namespaceOptions = OPS_CACHE_NAMESPACES.map((prefix) => {
    const info = overview?.namespaces.find((entry) => entry.prefix === prefix)
    return {
      value: prefix,
      label: info?.label ?? CACHE_NAMESPACE_LABELS[prefix],
      description: info?.description ?? CACHE_NAMESPACE_DESCRIPTIONS[prefix],
    }
  })

  function changeNamespace(nextNamespace: string) {
    setNamespace(nextNamespace as OpsCacheNamespace)
    setCursorStack([])
  }

  function changeKeyword(nextKeyword: string) {
    setKeywordInput(nextKeyword)
    setCursorStack([])
  }

  function goNextPage() {
    if (!nextCursor) {
      return
    }
    setCursorStack((previous) => [...previous, nextCursor])
  }

  function confirmDelete() {
    if (!pendingDelete) {
      return
    }
    const prefix = NAMESPACE_PURGE_PREFIX[pendingDelete.namespace]
    if (!prefix) {
      return
    }
    deleteMutation.mutate({ prefix, exactKey: pendingDelete.key, maxKeys: 1 })
  }

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-medium">Redis 缓存治理</h2>
        <span className="text-muted-foreground text-xs">
          仅在受控白名单命名空间内观测与清理，不回显敏感原始值
        </span>
      </div>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <CardTitle className="flex items-center gap-2 text-sm">
                <DatabaseZap className="text-muted-foreground size-4" />
                缓存总览
              </CardTitle>
              <CardDescription>Redis 运行模式、内存占用、命中率与全局权限缓存版本</CardDescription>
            </div>
            <Can permission="ops:write">
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => setInvalidateOpen(true)}>
                  <RefreshCw />
                  刷新全站权限缓存
                </Button>
                <Button variant="destructive" size="sm" onClick={() => setPurgeOpen(true)}>
                  <Trash2 />
                  按前缀受控清理
                </Button>
              </div>
            </Can>
          </div>
        </CardHeader>
        <CardContent>
          {overviewQuery.isLoading ? (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {Array.from({ length: 8 }).map((_, index) => (
                <Skeleton key={index} className="h-14 rounded-lg" />
              ))}
            </div>
          ) : overviewQuery.isError ? (
            <div className="flex flex-wrap items-center justify-between gap-3 py-2">
              <p className="text-muted-foreground text-xs">缓存总览加载失败，请稍后重试。</p>
              <Button variant="outline" size="sm" onClick={() => void overviewQuery.refetch()}>
                重新加载
              </Button>
            </div>
          ) : overview ? (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <OverviewMetric
                  label="运行模式"
                  value={
                    <span className="flex items-center gap-1.5">
                      <Badge variant={CACHE_MODE_META[overview.mode].variant}>
                        {CACHE_MODE_META[overview.mode].label}
                      </Badge>
                      <span className="text-muted-foreground text-xs">
                        {overview.connected ? '连接可用' : '连接不可用'}
                      </span>
                    </span>
                  }
                />
                <OverviewMetric label="缓存引擎版本" value={overview.redisVersion ?? '—'} />
                <OverviewMetric label="Key 总数" value={overview.totalKeys} />
                <OverviewMetric label="内存占用" value={overview.usedMemoryHuman ?? '—'} />
                <OverviewMetric
                  label="命中率"
                  value={
                    overview.hitRatePercent === null ? '—' : formatPercent(overview.hitRatePercent)
                  }
                />
                <OverviewMetric label="累计命中" value={overview.keyspaceHits ?? '—'} />
                <OverviewMetric label="累计未命中" value={overview.keyspaceMisses ?? '—'} />
                <OverviewMetric label="命名空间数" value={overview.namespaces.length} />
              </div>

              <div className="border-border/60 bg-muted/30 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2">
                <div>
                  <div className="text-muted-foreground text-xs">全局权限缓存版本（authz:ver）</div>
                  <div className="font-mono text-lg font-semibold tabular-nums">
                    v{overview.authzVersion}
                  </div>
                </div>
                <p className="text-muted-foreground max-w-md text-xs">
                  递增版本号会使全站主体鉴权缓存失效并重新求值，无需逐键删除。
                </p>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <CardTitle className="flex items-center gap-2 text-sm">
                <KeyRound className="text-muted-foreground size-4" />
                受控键名浏览
              </CardTitle>
              <CardDescription>
                按白名单命名空间使用 SCAN 游标分页扫描，键名与摘要均为脱敏只读信息。
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Combobox
                value={namespace}
                onValueChange={changeNamespace}
                options={namespaceOptions}
                aria-label="选择缓存命名空间"
                className="min-w-40"
              />
              {namespace !== 'captcha:' && (
                <TableSearchInput
                  value={keywordInput}
                  onChange={changeKeyword}
                  placeholder="搜索键名关键字..."
                  className="w-56"
                />
              )}
              <Button
                variant="outline"
                size="sm"
                disabled={keysQuery.isFetching}
                onClick={() => void keysQuery.refetch()}
              >
                <RefreshCw className={keysQuery.isFetching ? 'animate-spin' : undefined} />
                刷新
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="px-0">
          {keysQuery.isLoading ? (
            <div className="px-4 pb-4">
              <Skeleton className="h-40 w-full rounded-lg" />
            </div>
          ) : keysQuery.isError ? (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-6">
              <p className="text-muted-foreground text-xs">缓存键列表加载失败，请稍后重试。</p>
              <Button variant="outline" size="sm" onClick={() => void keysQuery.refetch()}>
                重新加载
              </Button>
            </div>
          ) : items.length === 0 ? (
            <Empty className="m-4 border border-dashed py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <KeyRound />
                </EmptyMedia>
                <EmptyTitle>暂无匹配缓存键</EmptyTitle>
                <EmptyDescription>
                  当前命名空间与关键字下没有可浏览的缓存键，可尝试切换命名空间或清空关键字。
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="min-w-56">键名</TableHead>
                  <TableHead className="w-28">类型</TableHead>
                  <TableHead className="w-24 text-end">TTL</TableHead>
                  <TableHead className="w-24 text-end">大小</TableHead>
                  <TableHead className="w-40">安全语义</TableHead>
                  <TableHead className="w-24 text-end">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((item) => (
                  <TableRow key={item.key}>
                    <TableCell>
                      <CodeValue className="max-w-56" title={item.key}>
                        {item.key}
                      </CodeValue>
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline">{item.type}</Badge>
                    </TableCell>
                    <TableCell className="w-24 text-end">
                      <span className="text-xs tabular-nums">{formatTtl(item.ttlSeconds)}</span>
                    </TableCell>
                    <TableCell className="w-24 text-end">
                      <span className="text-xs tabular-nums">{formatKeySize(item.sizeBytes)}</span>
                    </TableCell>
                    <TableCell className="w-40">
                      <span
                        className="text-muted-foreground block max-w-64 truncate text-xs"
                        title={item.preview ?? undefined}
                      >
                        {item.preview ?? '—'}
                      </span>
                    </TableCell>
                    <TableCell className="text-end">
                      {item.namespace !== 'captcha:' && NAMESPACE_PURGE_PREFIX[item.namespace] ? (
                        <Can permission="ops:write">
                          <RowActions>
                            <RowAction
                              label="删除"
                              icon={Trash2}
                              tone="destructive"
                              onClick={() => setPendingDelete(item)}
                            />
                          </RowActions>
                        </Can>
                      ) : (
                        <span className="text-muted-foreground text-xs">
                          {item.namespace === 'captcha:' ? '按前缀清理' : '按版本刷新'}
                        </span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3">
            <span className="text-muted-foreground text-xs tabular-nums">
              本次扫描 {keysQuery.data?.scannedCount ?? 0} 个键 · 第 {cursorStack.length + 1} 页
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={cursorStack.length === 0 || keysQuery.isFetching}
                onClick={() => setCursorStack([])}
              >
                <ChevronLeft />
                回到首页
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!canNext || keysQuery.isFetching}
                onClick={goNextPage}
              >
                下一页
                <ChevronRight />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      <PurgeCacheDialog
        open={purgeOpen}
        onOpenChange={setPurgeOpen}
        onPurged={refreshCacheQueries}
      />

      <ConfirmDialog
        open={invalidateOpen}
        onOpenChange={setInvalidateOpen}
        title="确认刷新全站权限缓存"
        desc="将递增全局权限缓存版本号（authz:ver），使所有主体鉴权缓存失效并在下次请求时重新求值。确定继续吗？"
        confirmText="确认刷新"
        isLoading={invalidateMutation.isPending}
        handleConfirm={() => invalidateMutation.mutate()}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDelete(null)
          }
        }}
        destructive
        title="确认删除缓存键"
        desc={`将删除缓存键「${pendingDelete?.key ?? ''}」，清理后相关数据需重新回源或重新求值，此操作不可恢复。`}
        confirmText="确认删除"
        isLoading={deleteMutation.isPending}
        handleConfirm={confirmDelete}
      />
    </section>
  )
}
