import { Can } from '@/components/can'
import { CodeValue } from '@/components/code-value'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { DataTable } from '@/components/data-table'
import { RowActionList } from '@/components/row-actions'
import {
  getListQueryState,
  ListPageShell,
  toPaginationState,
} from '@/components/shells/list-page-shell'
import { StatusBadge } from '@/components/status-badge'
import { TableSearchInput } from '@/components/table-search-input'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useKeywordPagination } from '@/hooks/use-list-pagination'
import { useListTable } from '@/hooks/use-list-table'
import { applyServerError, getRequestErrorStatus } from '@/lib/error-handler'
import { formatDateTime } from '@/lib/format-date'
import { orpc, orpcClient } from '@/lib/orpc'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import type { AdminColumnDef } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi, Link } from '@tanstack/react-router'
import { CirclePause, CirclePlay, FlaskConical, Pencil, Plus, Trash2 } from 'lucide-react'
import { useId, useState } from 'react'
import { toast } from 'sonner'

import { SaveApprovalDraftSchema, type ApprovalDefinition } from '@verluma/contract'

import { approvalBusinessLabel, type DefinitionSummary } from './presentation'
import { cacheApprovalActivation } from './queries'

const route = getRouteApi('/_authenticated/approval-flow')
const createDefinitionSchema = SaveApprovalDraftSchema.pick({
  name: true,
  key: true,
  businessType: true,
})

function CreateDefinitionDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: (definition: ApprovalDefinition) => void
}) {
  const id = useId()
  const client = useQueryClient()
  const catalog = useQuery(orpc.approvals.catalog.queryOptions({ input: {} }))
  const [name, setName] = useState('')
  const [key, setKey] = useState('')
  const [businessType, setBusinessType] = useState('')
  const draft = createDefinitionSchema.safeParse({ name, key, businessType })
  const create = useMutation({
    mutationFn: (metadata: ReturnType<typeof createDefinitionSchema.parse>) =>
      orpcClient.approvals.saveDraft({
        ...metadata,
        expectedRevision: 0,
        graph: {
          version: 3,
          steps: [{ id: 'start', title: '', position: { x: 0, y: 0 }, config: { kind: 'start' } }],
          transitions: [],
        },
      }),
    onSuccess: (definition) => {
      client.setQueryData(
        orpc.approvals.getDefinition.queryOptions({ input: { id: definition.id } }).queryKey,
        definition,
      )
      void client.invalidateQueries({ queryKey: orpc.approvals.listDefinitions.key() })
      toast.success(m.approvals_draft_saved())
      onCreated(definition)
    },
    onError: (error) => applyServerError(error),
  })

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !create.isPending) {
          onClose()
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{m.approvals_new_definition()}</DialogTitle>
        </DialogHeader>
        {catalog.isError && !catalog.data ? (
          <div className="space-y-2">
            <p role="alert">{m.list_load_failed()}</p>
            <Button variant="outline" onClick={() => void catalog.refetch()}>
              {m.common_retry()}
            </Button>
          </div>
        ) : catalog.data?.adapters.length === 0 ? (
          <p className="text-muted-foreground">{m.approvals_workflow_catalog_empty()}</p>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault()
              if (draft.success && !create.isPending) {
                create.mutate(draft.data)
              }
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-name`}>{m.approvals_workflow_name()}</Label>
              <Input
                id={`${id}-name`}
                value={name}
                maxLength={120}
                required
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-key`}>{m.approvals_workflow_key()}</Label>
              <Input
                id={`${id}-key`}
                value={key}
                maxLength={100}
                required
                onChange={(event) => setKey(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-type`}>{m.approvals_business_type()}</Label>
              <select
                id={`${id}-type`}
                value={businessType}
                disabled={catalog.isPending}
                required
                className="border-input bg-background h-8 w-full rounded-lg border px-2"
                onChange={(event) => setBusinessType(event.target.value)}
              >
                <option value="" disabled>
                  {m.approvals_workflow_choose_business()}
                </option>
                {catalog.data?.adapters.map((adapter) => (
                  <option key={adapter.businessType} value={adapter.businessType}>
                    {approvalBusinessLabel(adapter.businessType)}
                  </option>
                ))}
              </select>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={create.isPending} onClick={onClose}>
                {m.common_cancel()}
              </Button>
              <Button type="submit" disabled={!draft.success || create.isPending}>
                {m.approvals_draft_save()}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function ApprovalDefinitionsPage() {
  const { mode } = route.useSearch()
  const [createOpen, setCreateOpen] = useState(false)
  const navigate = route.useNavigate()
  const client = useQueryClient()
  const [draftToDelete, setDraftToDelete] = useState<DefinitionSummary>()
  const [activationTarget, setActivationTarget] = useState<DefinitionSummary>()
  const { keyword, changeKeyword, listPagination } = useKeywordPagination()
  const query = useQuery(
    orpc.approvals.listDefinitions.queryOptions({
      input: {
        page: listPagination.page,
        pageSize: listPagination.pageSize,
        keyword: keyword.trim() || undefined,
      },
    }),
  )
  const remove = useMutation({
    mutationFn: (draft: DefinitionSummary) =>
      orpcClient.approvals.deleteDraft({ id: draft.id, expectedRevision: draft.revision }),
    onSuccess: ({ id }) => {
      client.removeQueries({
        queryKey: orpc.approvals.getDefinition.queryOptions({ input: { id } }).queryKey,
      })
      if (
        query.data?.items.length === 1 &&
        query.data.items[0]?.id === id &&
        listPagination.page > 1
      ) {
        listPagination.setPage(listPagination.page - 1)
      }
      void client.invalidateQueries({ queryKey: orpc.approvals.listDefinitions.key() })
      setDraftToDelete(undefined)
      toast.success(m.approvals_draft_deleted())
    },
    onError: (error) => {
      applyServerError(error)
      const status = getRequestErrorStatus(error)
      if (status === 404 || status === 409) {
        setDraftToDelete(undefined)
        void client.invalidateQueries({ queryKey: orpc.approvals.listDefinitions.key() })
      }
    },
  })
  const activation = useMutation({
    mutationFn: (definition: DefinitionSummary) =>
      orpcClient.approvals.setActive({
        id: definition.id,
        expectedRevision: definition.revision,
        active: !definition.isActive,
      }),
    onSuccess: (definition) => {
      cacheApprovalActivation(client, definition)
      setActivationTarget(undefined)
    },
    onError: (error, target) => {
      applyServerError(error)
      const status = getRequestErrorStatus(error)
      if (status === 404 || status === 409) {
        setActivationTarget(undefined)
        client.removeQueries({
          queryKey: orpc.approvals.getDefinition.queryOptions({ input: { id: target.id } })
            .queryKey,
        })
        void client.invalidateQueries({ queryKey: orpc.approvals.listDefinitions.key() })
      }
    },
  })
  const activationLabel = activationTarget?.isActive
    ? m.approvals_deactivate()
    : m.approvals_activate()
  const columns: AdminColumnDef<DefinitionSummary>[] = [
    {
      accessorKey: 'name',
      header: m.approvals_workflow_name(),
      meta: { className: 'min-w-48' },
      cell: ({ row }) => (
        <Link
          to="/approval-flow/$id/edit"
          params={{ id: row.original.id }}
          className="text-start font-medium hover:underline"
        >
          {row.original.name}
        </Link>
      ),
    },
    {
      accessorKey: 'key',
      header: m.approvals_workflow_key(),
      meta: { className: 'min-w-36' },
      cell: ({ row }) => <CodeValue>{row.original.key}</CodeValue>,
    },
    {
      accessorKey: 'businessType',
      header: m.approvals_business_type(),
      meta: { className: 'min-w-32' },
      cell: ({ row }) => approvalBusinessLabel(row.original.businessType),
    },
    {
      accessorKey: 'publishedVersion',
      header: m.approvals_workflow_versions(),
      meta: { className: 'w-28 text-center' },
      cell: ({ row }) =>
        row.original.publishedVersion === null
          ? '—'
          : m.approvals_published_version({ version: row.original.publishedVersion }),
    },
    {
      accessorKey: 'isActive',
      header: m.approvals_col_status(),
      meta: { className: 'w-28 text-center' },
      cell: ({ row }) => (
        <StatusBadge tone={row.original.isActive ? 'success' : 'neutral'}>
          {row.original.isActive
            ? m.approvals_active()
            : row.original.publishedVersion === null
              ? m.approvals_draft_only()
              : m.approvals_inactive()}
        </StatusBadge>
      ),
    },
    {
      accessorKey: 'updatedAt',
      header: m.approvals_col_updated_at(),
      meta: { className: 'w-[168px] text-center' },
      cell: ({ row }) => (
        <time
          dateTime={row.original.updatedAt}
          className="text-muted-foreground text-xs tabular-nums"
        >
          {formatDateTime(row.original.updatedAt)}
        </time>
      ),
    },
    {
      id: 'actions',
      header: m.approvals_col_actions(),
      cell: ({ row }) => {
        const definition = row.original
        return (
          <Can permission="approval:design">
            <RowActionList
              actions={[
                {
                  label: m.approvals_edit(),
                  icon: Pencil,
                  onClick: () =>
                    void navigate({ to: '/approval-flow/$id/edit', params: { id: definition.id } }),
                },
                definition.publishedVersion === null
                  ? {
                      label: m.approvals_delete_draft(),
                      icon: Trash2,
                      tone: 'destructive',
                      onClick: () => setDraftToDelete(definition),
                    }
                  : {
                      label: definition.isActive
                        ? m.approvals_deactivate()
                        : m.approvals_activate(),
                      icon: definition.isActive ? CirclePause : CirclePlay,
                      onClick: () => setActivationTarget(definition),
                    },
              ]}
            />
          </Can>
        )
      },
    },
  ]
  const items = query.data?.items ?? EMPTY_ARRAY
  const { table, display } = useListTable('approval-definitions', {
    data: items,
    columns,
    getRowId: (row) => row.id,
  })
  return (
    <>
      <ListPageShell
        tableDisplay={display}
        actions={
          <Can permission="approval:design">
            <Button size="lg" onClick={() => setCreateOpen(true)}>
              <Plus />
              {m.approvals_new_definition()}
            </Button>
          </Can>
        }
        responsiveToolbar={{
          search: (
            <TableSearchInput
              value={keyword}
              onChange={changeKeyword}
              placeholder={m.approvals_search_definitions()}
            />
          ),
          secondaryAction: {
            label: m.approvals_workflow_example(),
            icon: FlaskConical,
            onClick: () => void navigate({ to: '/approval-flow/example' }),
            permission: 'approval:design',
          },
        }}
        {...getListQueryState(query, items.length)}
        emptyTitle={m.approvals_empty_definitions()}
        pagination={toPaginationState(
          query.data?.pagination,
          listPagination.page,
          listPagination.setPage,
          listPagination.handlePageSizeChange,
        )}
      >
        <DataTable table={table} />
      </ListPageShell>
      {draftToDelete && (
        <ConfirmDialog
          open
          destructive
          isLoading={remove.isPending}
          title={m.approvals_delete_draft_confirm()}
          desc={m.approvals_delete_draft_description({ name: draftToDelete.name })}
          confirmText={m.approvals_delete_draft()}
          onOpenChange={(open) => {
            if (!open && !remove.isPending) {
              setDraftToDelete(undefined)
            }
          }}
          handleConfirm={() => remove.mutate(draftToDelete)}
        />
      )}
      {activationTarget && (
        <ConfirmDialog
          open
          isLoading={activation.isPending}
          title={activationLabel}
          desc={
            activationTarget.isActive
              ? m.approvals_deactivate_confirm()
              : m.approvals_activate_confirm()
          }
          confirmText={activationLabel}
          onOpenChange={(open) => {
            if (!open && !activation.isPending) {
              setActivationTarget(undefined)
            }
          }}
          handleConfirm={() => activation.mutate(activationTarget)}
        />
      )}
      {(createOpen || mode === 'new') && (
        <CreateDefinitionDialog
          onClose={() => {
            setCreateOpen(false)
            if (mode === 'new') {
              void navigate({ search: {}, replace: true })
            }
          }}
          onCreated={(item) => {
            setCreateOpen(false)
            void navigate({
              to: '/approval-flow/$id/edit',
              params: { id: item.id },
              replace: mode === 'new',
            })
          }}
        />
      )}
    </>
  )
}
