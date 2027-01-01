import { Can } from '@/components/can'
import { DataTable } from '@/components/data-table'
import { RowActionList } from '@/components/row-actions'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { ListPageShell } from '@/components/shells/list-page-shell'
import { TableSearchInput } from '@/components/table-search-input'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
} from '@/components/ui/pagination'
import { useDetailDrawer } from '@/hooks/use-detail-drawer'
import { useListTable } from '@/hooks/use-list-table'
import { applyServerError } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpcClient } from '@/lib/orpc'
import type { AdminColumnDef } from '@/lib/table'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import {
  RefreshCw,
  Upload,
  FilePlus2,
  FileText,
  History,
  Power,
  FilePenLine,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type {
  ContextCatalog,
  ContextRebuild,
  ContextSubmitOutput,
  ContextVersions,
} from '@verluma/contract'

import { stageLabels } from './build-inspector'
import { CollectionPicker } from './collection-picker'
import { DocumentAudience } from './document-audience'
import type { UploadTarget } from './file-upload'

type Row = ContextCatalog['rows'][number]
type Version = ContextVersions['rows'][number]

export type LibraryAction =
  | { kind: 'create'; collectionId: string; collectionName?: string }
  | { kind: 'inspect'; documentId: string; buildId: string }
  | { kind: 'upload'; target: UploadTarget }
  | { kind: 'revoke'; documentId: string; revisionId: string; title?: string }
  | { kind: 'enable' | 'disable' | 'submit'; documentId: string; title?: string }
  | { kind: 'saved'; receipt: ContextSubmitOutput & { documentId: string } }

type Action = (action: LibraryAction) => void
const status: Record<Row['state'], () => string> = {
  empty: m.context_engine_library_empty_state,
  building: m.context_engine_library_building,
  failed: m.context_engine_library_failed,
  active: m.context_engine_library_active,
  inactive: m.context_engine_library_inactive,
  withdrawn: m.context_engine_library_withdrawn,
  expired: m.context_engine_library_expired,
}

function CursorControls({
  pages,
  next,
  navigate,
  retry,
  busy,
}: {
  pages: string[]
  next?: string
  navigate: (pages: string[]) => void
  retry?: () => void
  busy: boolean
}) {
  return (
    <div
      className={cn(
        'flex w-full shrink-0 flex-wrap items-center justify-end gap-2',
        !retry && 'border-border border-t px-4 py-3',
      )}
    >
      <Pagination className="m-0 w-auto">
        <PaginationContent>
          <PaginationItem>
            <PaginationPrevious
              disabled={busy || !pages.length}
              onClick={() => navigate(pages.slice(0, -1))}
            />
          </PaginationItem>
          <PaginationItem className="text-muted-foreground px-2 text-xs tabular-nums">
            {m.context_engine_library_page({ page: pages.length + 1 })}
          </PaginationItem>
          <PaginationItem>
            <PaginationNext
              disabled={!next || busy}
              onClick={() => next && navigate([...pages, next])}
            />
          </PaginationItem>
        </PaginationContent>
      </Pagination>
      {retry && (
        <Button
          variant="outline"
          size="icon-sm"
          aria-label={m.context_engine_library_refresh()}
          disabled={busy}
          onClick={retry}
        >
          <RefreshCw />
        </Button>
      )}
    </div>
  )
}

function ConfirmBuild({
  input,
  version,
  action,
  close,
}: {
  input: ContextRebuild
  version: Version
  action: Action
  close: () => void
}) {
  const [busy, setBusy] = useState(false)
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  async function confirm() {
    if (pending.current) {
      return
    }
    const controller = new AbortController()
    pending.current = controller
    setBusy(true)
    try {
      const result = await orpcClient.contextEngine.rebuild(input, { signal: controller.signal })
      if (!controller.signal.aborted) {
        action({ kind: 'saved', receipt: { documentId: input.documentId, ...result } })
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        applyServerError(error)
      }
    } finally {
      setBusy(false)
      pending.current = null
    }
  }
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) {
          close()
        }
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {m.context_engine_version_check({ revision: version.revisionNo })}
          </AlertDialogTitle>
          <AlertDialogDescription>{m.context_engine_version_hint()}</AlertDialogDescription>
        </AlertDialogHeader>
        <p className="text-muted-foreground text-xs wrap-anywhere tabular-nums">
          {m.context_engine_document()} {input.documentId}
        </p>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{m.common_cancel()}</AlertDialogCancel>
          <Button disabled={busy} onClick={() => void confirm()}>
            {busy ? m.common_loading() : m.common_confirm()}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function Versions({
  result,
  action,
  changed,
  failed,
}: {
  result: ContextVersions
  action: Action
  changed: () => void
  failed: () => void
}) {
  const { documentId, latestBuildId } = result
  const [confirmation, setConfirmation] = useState<{
    input: ContextRebuild
    version: Version
  } | null>(null)
  return (
    <div className="grid min-w-0 gap-3 text-sm wrap-anywhere">
      <p className="text-muted-foreground text-xs tabular-nums">
        {m.context_engine_document()} {documentId}
      </p>
      {result.audiences && (
        <DocumentAudience
          documentId={documentId}
          audiences={result.audiences}
          changed={changed}
          failed={failed}
        />
      )}
      {result.rows.length === 0 && <p role="status">{m.context_engine_versions_empty()}</p>}
      <ul className="grid gap-3">
        {result.rows.map((version) => (
          <li
            key={version.buildId}
            className="bg-card grid min-w-0 gap-3 rounded-xl border p-4 tabular-nums"
          >
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-medium">
                {m.context_engine_version_number({
                  revision: version.revisionNo,
                  sequence: version.publishSeq,
                })}
              </h3>
              {version.latest && (
                <Badge variant="secondary">{m.context_engine_version_latest()}</Badge>
              )}
              {version.revoked ? (
                <Badge variant="destructive">{m.context_engine_version_revoked()}</Badge>
              ) : !version.eligible ? (
                <Badge variant="secondary">{m.context_engine_version_ineligible()}</Badge>
              ) : (
                version.active && (
                  <Badge variant="outline">{m.context_engine_inspect_current()}</Badge>
                )
              )}
            </div>
            <p>
              {m.context_engine_inspect_parse()} · {stageLabels[version.parse]()} /{' '}
              {m.context_engine_inspect_index()} · {stageLabels[version.index]()}
            </p>
            <div className="text-muted-foreground space-y-1 text-xs">
              <p>
                {m.context_engine_version_recorded({ date: formatDateTime(version.recordedAt) })}
              </p>
              {version.releasedAt && (
                <p>
                  {m.context_engine_version_released({ date: formatDateTime(version.releasedAt) })}
                </p>
              )}
              {version.validFrom && (
                <p>{m.context_engine_from({ date: formatDateTime(version.validFrom) })}</p>
              )}
              {version.validTo && (
                <p>{m.context_engine_to({ date: formatDateTime(version.validTo) })}</p>
              )}
              <details>
                <summary className="hover:text-foreground cursor-pointer">
                  {m.context_engine_library_technical()}
                </summary>
                <div className="bg-muted/50 mt-2 space-y-1 rounded-lg p-3">
                  <p>
                    {m.context_engine_version_parser({
                      parser: version.parser,
                      splitter: version.splitter,
                    })}
                  </p>
                  <p>
                    {m.context_engine_revision()} {version.revisionId}
                  </p>
                  <p>
                    {m.context_engine_build()} {version.buildId}
                  </p>
                </div>
              </details>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => action({ kind: 'inspect', documentId, buildId: version.buildId })}
              >
                {m.context_engine_inspect()}
              </Button>
              {version.eligible && latestBuildId && !version.revoked && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setConfirmation({
                      version,
                      input: {
                        documentId,
                        buildId: version.buildId,
                        expectedBuildId: latestBuildId,
                        requestKey: crypto.randomUUID(),
                      },
                    })
                  }
                >
                  {version.active || version.latest
                    ? m.context_engine_version_rebuild()
                    : m.context_engine_version_restore()}
                </Button>
              )}
              {!version.revoked && (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  onClick={() =>
                    action({ kind: 'revoke', documentId, revisionId: version.revisionId })
                  }
                >
                  {m.context_engine_revoke()}
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {confirmation && (
        <ConfirmBuild {...confirmation} action={action} close={() => setConfirmation(null)} />
      )}
    </div>
  )
}

interface Cursor {
  keyword?: string
  collectionId?: string
  pages: string[]
}
async function loadCatalog(
  cursor: Cursor,
  signal: AbortSignal,
  after = cursor.pages.at(-1),
  skipped = 0,
): Promise<ContextCatalog> {
  const { collectionId, keyword } = cursor
  const page = await orpcClient.contextEngine.catalog(
    { limit: 10, collectionId, keyword, after },
    { signal },
  )
  signal.throwIfAborted()
  // 稀疏命中时自动越过空批次。大库仍无结果时交还游标，由用户决定是否继续。
  if (keyword && !page.rows.length && page.next && skipped < 4) {
    return loadCatalog(cursor, signal, page.next, skipped + 1)
  }
  return page
}

function VersionDrawer({
  row,
  action,
  open,
  onOpenChange,
  onOpenChangeComplete,
}: {
  row: Row
  action: Action
  open: boolean
  onOpenChange: (value: boolean) => void
  onOpenChangeComplete: (value: boolean) => void
}) {
  const [pages, setPages] = useState<string[]>([])
  const [result, setResult] = useState<ContextVersions>()
  const [error, setError] = useState<string>()
  function read(next: string[]) {
    setResult(undefined)
    setError(undefined)
    setPages(next)
  }
  const retry = () => read([...pages])
  useEffect(() => {
    if (!open) {
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      try {
        const data = await orpcClient.contextEngine.versions(
          { documentId: row.documentId, limit: 10, before: pages.at(-1) },
          { signal },
        )
        if (!signal.aborted) {
          setResult(data)
        }
      } catch (cause) {
        if (!signal.aborted) {
          applyServerError(cause)
          setError(m.context_engine_version_error())
        }
      }
    }
    void load()
    return () => controller.abort()
  }, [open, pages, row.documentId])
  const loading = !result && !error
  return (
    <DetailDrawerShell
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      title={m.context_engine_versions()}
      description={row.title ?? row.collectionName}
      contentClassName="sm:max-w-2xl"
      isLoading={loading}
      isError={!!error}
      errorMessage={error}
      onRetry={retry}
      footer={
        <CursorControls
          pages={pages}
          next={result?.next}
          navigate={read}
          retry={retry}
          busy={loading}
        />
      }
    >
      {result && (
        <Versions
          result={result}
          action={action}
          changed={retry}
          failed={() => {
            setResult(undefined)
            setError(m.context_engine_audience_problem())
          }}
        />
      )}
    </DetailDrawerShell>
  )
}

// 目录的标题、搜索词、游标与受众信息只在当前页面存活，不进入共享查询缓存和 URL。
export function DocumentLibrary({
  refresh,
  action,
  onWrite,
  onImport,
}: {
  refresh: number
  action: Action
  onWrite: () => void
  onImport: () => void
}) {
  const [cursor, setCursor] = useState<Cursor>({ pages: [] })
  const [snapshot, setSnapshot] = useState<{
    refresh: number
    result?: ContextCatalog
    error?: string
  }>()
  const drawer = useDetailDrawer<{ documentId: string; refresh: number }>()
  const { result, error } = snapshot?.refresh === refresh ? snapshot : {}
  const { keyword, collectionId, pages } = cursor
  const rows = result?.rows ?? []
  const collection = rows.find((row) => row.collectionId === collectionId)?.collectionName
  function read(next: Cursor) {
    setSnapshot(undefined)
    setCursor(next)
  }
  function filter(id?: string) {
    read({ collectionId: id, keyword, pages: [] })
  }
  const retry = () => read({ ...cursor })
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      try {
        const data = await loadCatalog(cursor, signal)
        if (!signal.aborted) {
          setSnapshot({ refresh, result: data })
        }
      } catch (cause) {
        if (!signal.aborted) {
          applyServerError(cause)
          setSnapshot({ refresh, error: m.context_engine_library_error() })
        }
      }
    }
    void load()
    return () => controller.abort()
  }, [cursor, refresh])

  const select = (row: Row) => drawer.show({ documentId: row.documentId, refresh })
  const selected =
    drawer.selected?.refresh === refresh
      ? rows.find((row) => row.documentId === drawer.selected?.documentId)
      : undefined
  const columns: AdminColumnDef<Row>[] = [
    {
      accessorKey: 'title',
      header: m.context_engine_document_title(),
      meta: { className: 'min-w-44' },
      cell: ({ row: { original: row } }) => (
        <div className="flex items-center gap-2">
          <FileText className="text-muted-foreground size-4 shrink-0" aria-hidden />
          <div className="grid min-w-0 gap-1">
            <button
              type="button"
              className="hover:text-primary max-w-72 cursor-pointer truncate text-start font-medium hover:underline"
              title={row.title ?? row.documentId}
              onClick={() => select(row)}
            >
              {row.title ?? m.context_engine_library_missing() + ' · ' + row.documentId.slice(-8)}
            </button>
            {row.title && row.activeBuildId && row.activeBuildId !== row.latestBuildId && (
              <p className="text-muted-foreground text-xs whitespace-normal">
                {m.context_engine_library_previous_live()}
              </p>
            )}
          </div>
        </div>
      ),
    },
    {
      accessorKey: 'collectionName',
      header: m.context_engine_library_collection(),
      cell: ({ row: { original: row } }) => {
        const name = row.collectionName ?? '…' + row.collectionId.slice(-8)
        return (
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground block max-w-56 cursor-pointer truncate text-start underline-offset-4 hover:underline"
            title={name}
            onClick={() => filter(row.collectionId)}
          >
            {name}
          </button>
        )
      },
    },
    {
      accessorKey: 'state',
      header: m.context_engine_library_status(),
      meta: { className: 'w-32 text-center' },
      cell: ({ row: { original: row } }) => (
        <Badge variant={row.state === 'failed' ? 'destructive' : 'secondary'}>
          <span aria-hidden className="size-1.5 rounded-full bg-current" />
          {status[row.state]()}
        </Badge>
      ),
    },
    {
      id: 'actions',
      header: m.context_engine_library_actions(),
      cell: ({ row: { original: row } }) => (
        <Can permission="context:write">
          <RowActionList
            actions={[
              {
                label: m.context_engine_library_manage(),
                icon: History,
                onClick: () => select(row),
              },
              ...(row.enabled
                ? [
                    {
                      label: m.context_engine_file_upload(),
                      icon: Upload,
                      onClick: () =>
                        action({
                          kind: 'upload',
                          target: {
                            documentId: row.documentId,
                            formats: result?.formats,
                            title: row.title ?? undefined,
                          },
                        }),
                    },
                    {
                      label: m.context_engine_submit(),
                      icon: FilePenLine,
                      onClick: () =>
                        action({
                          kind: 'submit',
                          documentId: row.documentId,
                          title: row.title ?? undefined,
                        }),
                    },
                  ]
                : []),
              {
                label: m.context_engine_library_create_here(),
                icon: FilePlus2,
                onClick: () =>
                  action({
                    kind: 'create',
                    collectionId: row.collectionId,
                    collectionName: row.collectionName ?? undefined,
                  }),
              },
              {
                label: row.enabled ? m.context_engine_disable() : m.context_engine_enable(),
                icon: Power,
                tone: row.enabled ? 'destructive' : 'default',
                onClick: () =>
                  action({
                    kind: row.enabled ? 'disable' : 'enable',
                    title: row.title ?? undefined,
                    documentId: row.documentId,
                  }),
              },
            ]}
          />
        </Can>
      ),
    },
  ]
  const { table, display } = useListTable('context-library', {
    data: rows,
    columns,
    getRowId: (row) => row.documentId,
  })
  const loading = !result && !error
  const emptyTitle = keyword
    ? result?.next
      ? m.context_engine_library_search_more()
      : m.context_engine_library_search_none()
    : collectionId
      ? m.context_engine_library_filtered_empty()
      : m.context_engine_library_empty()
  return (
    <section
      aria-label={m.context_engine_library_title()}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <ListPageShell
        tableDisplay={display}
        responsiveToolbar={{
          search: (
            <TableSearchInput
              value={keyword ?? ''}
              onChange={(value) =>
                read({ collectionId, keyword: value.trim().slice(0, 200) || undefined, pages: [] })
              }
              placeholder={m.context_engine_library_search()}
            />
          ),
          inlineFilters: (
            <div className="flex w-32 items-center gap-1 sm:w-44">
              <CollectionPicker
                filter
                value={collectionId ?? ''}
                label={collection ?? undefined}
                onChange={filter}
              />
              {collectionId && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => filter()}
                  aria-label={m.context_engine_library_all()}
                >
                  <X />
                </Button>
              )}
            </div>
          ),
          secondaryAction: {
            label: m.context_engine_write_text(),
            icon: FilePenLine,
            onClick: onWrite,
            permission: 'context:write',
          },
        }}
        actions={
          <>
            <Button
              variant="outline"
              size="icon-lg"
              aria-label={m.context_engine_library_refresh()}
              disabled={loading}
              onClick={retry}
            >
              <RefreshCw />
            </Button>
            <Can permission="context:write">
              <Button size="lg" onClick={onImport}>
                <Upload />
                {m.context_engine_import()}
              </Button>
            </Can>
          </>
        }
        isLoading={loading}
        isEmpty={!loading && !rows.length}
        emptyIllustration={error ? 'interrupted' : keyword ? 'search' : 'folder'}
        emptyTitle={error ?? emptyTitle}
        emptyAction={
          error ? (
            <Button variant="outline" size="sm" onClick={retry}>
              {m.common_retry()}
            </Button>
          ) : undefined
        }
        cursorPagination={{
          page: pages.length + 1,
          pageSize: 10,
          controls:
            pages.length > 0 || result?.next ? (
              <CursorControls
                pages={pages}
                next={result?.next}
                navigate={(next) => read({ ...cursor, pages: next })}
                busy={loading}
              />
            ) : null,
        }}
      >
        <DataTable table={table} />
      </ListPageShell>
      {selected && (
        <VersionDrawer
          row={selected}
          action={action}
          open={drawer.open}
          onOpenChange={drawer.onOpenChange}
          onOpenChangeComplete={drawer.onOpenChangeComplete}
        />
      )}
    </section>
  )
}
