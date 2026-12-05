import { Can } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { RowAction, RowActions } from '@/components/row-actions'
import { TableLoadingIndicator } from '@/components/shells/list-page-shell'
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
import { beginRouteProgress, endRouteProgress } from '@/lib/route-progress'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { m } from '@/paraglide/messages.js'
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

  const isLoading = overviewQuery.isLoading || keysQuery.isLoading
  useEffect(() => {
    if (!isLoading) {
      return
    }
    beginRouteProgress()
    return endRouteProgress
  }, [isLoading])

  function refreshCacheQueries() {
    void queryClient.invalidateQueries({ queryKey: orpc.ops.cacheOverview.key() })
    void queryClient.invalidateQueries({ queryKey: orpc.ops.listCacheKeys.key() })
  }

  const invalidateMutation = useMutation({
    mutationFn: () => orpcClient.ops.invalidateAuthzCache(),
    onSuccess: (result) => {
      toast.success(
        m.ops_cache_authz_version_refreshed({
          previousVersion: result.previousVersion,
          currentVersion: result.currentVersion,
        }),
      )
      setInvalidateOpen(false)
      refreshCacheQueries()
    },
    onError: (error) => applyServerError(error),
  })

  const deleteMutation = useMutation({
    mutationFn: (input: PurgeCacheByPrefixInput) => orpcClient.ops.purgeCacheByPrefix(input),
    onSuccess: (result) => {
      toast.success(m.ops_cache_key_deleted({ count: result.deletedCount }))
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
      label: info?.label ?? CACHE_NAMESPACE_LABELS[prefix](),
      description: info?.description ?? CACHE_NAMESPACE_DESCRIPTIONS[prefix](),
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
        <h2 className="text-base font-medium">{m.ops_cache_title()}</h2>
        <span className="text-muted-foreground text-xs">{m.ops_cache_subtitle()}</span>
      </div>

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
            <Can permission="ops:write">
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => setInvalidateOpen(true)}>
                  <RefreshCw />
                  {m.ops_cache_refresh_authz()}
                </Button>
                <Button variant="destructive" size="sm" onClick={() => setPurgeOpen(true)}>
                  <Trash2 />
                  {m.ops_cache_purge()}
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
              <p className="text-muted-foreground text-xs">{m.ops_cache_overview_load_failed()}</p>
              <Button variant="outline" size="sm" onClick={() => void overviewQuery.refetch()}>
                {m.ops_cache_reload()}
              </Button>
            </div>
          ) : overview ? (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <OverviewMetric
                  label={m.ops_cache_mode_label()}
                  value={
                    <span className="flex items-center gap-1.5">
                      <Badge variant={CACHE_MODE_META[overview.mode].variant}>
                        {CACHE_MODE_META[overview.mode].label()}
                      </Badge>
                      <span className="text-muted-foreground text-xs">
                        {overview.connected ? m.ops_cache_connected() : m.ops_cache_disconnected()}
                      </span>
                    </span>
                  }
                />
                <OverviewMetric
                  label={m.ops_cache_engine_version()}
                  value={overview.redisVersion ?? '—'}
                />
                <OverviewMetric label={m.ops_cache_key_total()} value={overview.totalKeys} />
                <OverviewMetric
                  label={m.ops_cache_memory_usage()}
                  value={overview.usedMemoryHuman ?? '—'}
                />
                <OverviewMetric
                  label={m.ops_cache_hit_rate()}
                  value={
                    overview.hitRatePercent === null ? '—' : formatPercent(overview.hitRatePercent)
                  }
                />
                <OverviewMetric label={m.ops_cache_hits()} value={overview.keyspaceHits ?? '—'} />
                <OverviewMetric
                  label={m.ops_cache_misses()}
                  value={overview.keyspaceMisses ?? '—'}
                />
                <OverviewMetric
                  label={m.ops_cache_namespace_count()}
                  value={overview.namespaces.length}
                />
              </div>

              <div className="border-border/60 bg-muted/30 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2">
                <div>
                  <div className="text-muted-foreground text-xs">
                    {m.ops_cache_authz_version_label()}
                  </div>
                  <div className="font-mono text-lg font-semibold tabular-nums">
                    v{overview.authzVersion}
                  </div>
                </div>
                <p className="text-muted-foreground max-w-md text-xs">
                  {m.ops_cache_authz_version_desc()}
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
                {m.ops_cache_browse_title()}
              </CardTitle>
              <CardDescription>{m.ops_cache_browse_desc()}</CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Combobox
                value={namespace}
                onValueChange={changeNamespace}
                options={namespaceOptions}
                aria-label={m.ops_cache_namespace_aria()}
                className="min-w-40"
              />
              {namespace !== 'captcha:' && (
                <TableSearchInput
                  value={keywordInput}
                  onChange={changeKeyword}
                  placeholder={m.ops_cache_search_placeholder()}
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
                {m.ops_cache_refresh()}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="px-0">
          {keysQuery.isError ? (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-6">
              <p className="text-muted-foreground text-xs">{m.ops_cache_keys_load_failed()}</p>
              <Button variant="outline" size="sm" onClick={() => void keysQuery.refetch()}>
                {m.ops_cache_reload()}
              </Button>
            </div>
          ) : !keysQuery.isLoading && items.length === 0 ? (
            <Empty className="m-4 border border-dashed py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <KeyRound />
                </EmptyMedia>
                <EmptyTitle>{m.ops_cache_empty_title()}</EmptyTitle>
                <EmptyDescription>{m.ops_cache_empty_desc()}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="min-w-56">{m.ops_cache_col_key()}</TableHead>
                  <TableHead className="w-28">{m.ops_cache_col_type()}</TableHead>
                  <TableHead className="w-24 text-end">{m.ops_cache_col_ttl()}</TableHead>
                  <TableHead className="w-24 text-end">{m.ops_cache_col_size()}</TableHead>
                  <TableHead className="w-40">{m.ops_cache_col_semantics()}</TableHead>
                  <TableHead className="w-24 text-end">{m.ops_cache_col_actions()}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {keysQuery.isLoading && (
                  <TableRow className="border-0 hover:bg-transparent">
                    <TableCell colSpan={6} className="p-0 align-top">
                      <TableLoadingIndicator />
                      <div aria-hidden="true" className="min-h-40" />
                    </TableCell>
                  </TableRow>
                )}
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
                              label={m.ops_cache_action_delete()}
                              icon={Trash2}
                              tone="destructive"
                              onClick={() => setPendingDelete(item)}
                            />
                          </RowActions>
                        </Can>
                      ) : (
                        <span className="text-muted-foreground text-xs">
                          {item.namespace === 'captcha:'
                            ? m.ops_cache_purge_by_prefix()
                            : m.ops_cache_refresh_by_version()}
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
              {m.ops_cache_scan_summary({
                count: keysQuery.data?.scannedCount ?? 0,
                page: cursorStack.length + 1,
              })}
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={cursorStack.length === 0 || keysQuery.isFetching}
                onClick={() => setCursorStack([])}
              >
                <ChevronLeft />
                {m.ops_cache_first_page()}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!canNext || keysQuery.isFetching}
                onClick={goNextPage}
              >
                {m.ops_cache_next_page()}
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
        title={m.ops_cache_invalidate_confirm_title()}
        desc={m.ops_cache_invalidate_confirm_desc()}
        confirmText={m.ops_cache_invalidate_confirm_action()}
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
        title={m.ops_cache_delete_confirm_title()}
        desc={m.ops_cache_delete_confirm_desc({ key: pendingDelete?.key ?? '' })}
        confirmText={m.ops_cache_delete_confirm_action()}
        isLoading={deleteMutation.isPending}
        handleConfirm={confirmDelete}
      />
    </section>
  )
}
