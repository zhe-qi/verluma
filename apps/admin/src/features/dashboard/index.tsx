import { useAiWorkbenchPreview } from '@/app/modules/ai.gen'
import { beginRouteProgress, endRouteProgress } from '@/app/routing/route-progress'
import { DashboardShell } from '@/components/shells/dashboard-shell'
import { Button } from '@/components/ui/button'
import { applyServerError, getRequestErrorStatus } from '@/lib/error-handler'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { authAccessKey, useAuthStore, type AdminAuthProfile } from '@/stores/auth-store'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Undo2 } from 'lucide-react'
import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import { toast } from 'sonner'

import {
  applyWorkbenchEdits,
  createWorkbenchPreset,
  workbenchEntries,
  WorkbenchViewSchema,
  type WorkbenchCapabilities,
  type WorkbenchEdits,
  type WorkbenchProjection,
  type WorkbenchView,
} from '@verluma/contract'

import { DashboardSkeleton } from './dashboard-skeleton'
import { WorkbenchCatalog } from './workbench-catalog'
import { dashboardCapabilities } from './workbench-data'
import { WorkbenchHistory } from './workbench-history'
import { WorkbenchRenderer } from './workbench-renderer'

type Draft = {
  base: WorkbenchView
  edits: WorkbenchEdits
  definition: WorkbenchProjection
  requestId: string
  conflict: boolean
}

function Workbench({
  caps,
  access,
  draft,
  setDraft,
}: {
  caps: WorkbenchCapabilities
  access: string
  draft: Draft | undefined
  setDraft: Dispatch<SetStateAction<Draft | undefined>>
}) {
  const client = useQueryClient()
  const agentDraft = useAiWorkbenchPreview()
  const [peek, setPeek] = useState(false)
  const [previewId, setPreviewId] = useState<string | null>()
  const [savedId, setSavedId] = useState<string>()
  const current = useQuery(orpc.dashboard.workbench.queryOptions())
  const viewing = previewId !== undefined
  const preview = useQuery({
    ...orpc.dashboard.workbenchPreview.queryOptions({ input: { versionId: previewId ?? null } }),
    enabled: viewing,
  })
  const stillActive = () => authAccessKey(useAuthStore.getState().auth.user) === access

  async function handleError(error: unknown, action: 'save' | 'select') {
    if (!stillActive()) {
      return
    }
    const status = getRequestErrorStatus(error)
    if (status !== 409) {
      if (status === 403) {
        void client.invalidateQueries({ queryKey: orpc.auth.me.key() })
      }
      applyServerError(error)
      return
    }
    if (action === 'save') {
      setDraft((old) => old && { ...old, conflict: true, requestId: crypto.randomUUID() })
    } else {
      toast.error(m.dashboard_workbench_select_conflict())
    }
    await current.refetch()
  }

  const select = useMutation({
    ...orpc.dashboard.selectWorkbench.mutationOptions(),
    // 离线时立即反馈失败，避免上线后自动提交旧的选择或草稿。
    networkMode: 'always',
    onSuccess: async () => {
      if (!stillActive()) {
        return
      }
      setPreviewId(undefined)
      setSavedId(undefined)
      await current.refetch()
    },
    onError: (error) => handleError(error, 'select'),
  })
  const save = useMutation({
    ...orpc.dashboard.saveWorkbench.mutationOptions(),
    networkMode: 'always',
    onSuccess: async (receipt) => {
      if (!stillActive()) {
        return
      }
      setDraft(undefined)
      setSavedId(receipt.selected ? undefined : receipt.versionId)
      toast.success(
        receipt.selected ? m.dashboard_workbench_saved() : m.dashboard_workbench_history_saved(),
      )
      await Promise.all([
        current.refetch(),
        client.invalidateQueries({ queryKey: orpc.dashboard.workbenchHistory.key() }),
      ])
    },
    onError: (error) => handleError(error, 'save'),
  })

  useEffect(() => {
    if (!current.isLoading) {
      return
    }
    beginRouteProgress()
    return () => endRouteProgress()
  }, [current.isLoading])

  if (current.isPending) {
    return <DashboardSkeleton caps={caps} />
  }
  const parsed = WorkbenchViewSchema.safeParse(current.data)
  if (current.isError || !parsed.success) {
    return (
      <>
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          {m.dashboard_workbench_failed()}
          <Button size="sm" variant="outline" onClick={() => void current.refetch()}>
            {m.dashboard_retry()}
          </Button>
        </div>
        <WorkbenchRenderer
          definition={createWorkbenchPreset(caps)}
          actions={<h2 className="font-semibold">{m.dashboard_workbench_preset()}</h2>}
        />
      </>
    )
  }

  const view = parsed.data
  const busy = save.isPending || select.isPending
  const editing = draft && !peek && !view.readOnly
  const generating = agentDraft && !draft && !viewing && !view.readOnly
  const snapshot = viewing ? preview.data : editing ? draft.base : view
  const canSave =
    editing &&
    !busy &&
    JSON.stringify(workbenchEntries(draft.base.definition)) !==
      JSON.stringify(workbenchEntries(draft.definition))

  function change(base: WorkbenchView, edits: WorkbenchEdits) {
    try {
      const definition = edits.length
        ? applyWorkbenchEdits(base.definition, edits, caps)
        : base.definition
      setSavedId(undefined)
      setDraft({
        base,
        edits,
        definition,
        requestId: crypto.randomUUID(),
        conflict: draft?.conflict ?? false,
      })
    } catch {
      toast.error(m.dashboard_workbench_limit())
    }
  }

  function submit() {
    if (!draft || !canSave) {
      return
    }
    save.mutate({
      requestId: draft.requestId,
      sourceVersionId: draft.base.versionId,
      presetRevision: draft.base.presetRevision,
      revision: draft.base.revision,
      mode: draft.conflict ? 'history' : 'select',
      edits: draft.edits,
    })
  }

  function useVersion(versionId: string | null) {
    select.mutate({ versionId, revision: view.revision })
  }

  if (viewing && (preview.isError || !snapshot)) {
    return (
      <div className="flex items-center gap-3">
        {preview.isError ? (
          <Button variant="outline" onClick={() => void preview.refetch()}>
            {m.dashboard_retry()}
          </Button>
        ) : (
          <span role="status">{m.common_loading()}</span>
        )}
        <Button variant="ghost" onClick={() => setPreviewId(undefined)}>
          {m.dashboard_workbench_cancel_preview()}
        </Button>
      </div>
    )
  }

  const title = snapshot?.versionId ? snapshot.title : m.dashboard_workbench_preset()
  const actions = (
    <>
      <h2 className="me-1 text-base font-semibold wrap-anywhere">{title}</h2>
      {!viewing && !peek && !generating && !view.readOnly && (
        <WorkbenchCatalog
          caps={caps}
          definition={editing ? draft.definition : view.definition}
          disabled={busy}
          add={(card) =>
            change(editing ? draft.base : view, [
              ...(editing ? draft.edits : []),
              { op: 'add', id: 'c' + crypto.randomUUID(), card },
            ])
          }
        />
      )}
      {viewing ? (
        <>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => setPreviewId(undefined)}
          >
            {m.dashboard_workbench_cancel_preview()}
          </Button>
          {!view.readOnly && (
            <Button
              size="sm"
              disabled={busy || previewId === view.versionId}
              onClick={() => useVersion(previewId)}
            >
              {m.dashboard_workbench_select()}
            </Button>
          )}
        </>
      ) : peek ? (
        <Button size="sm" variant="outline" onClick={() => setPeek(false)}>
          {m.dashboard_workbench_draft()}
        </Button>
      ) : editing ? (
        <>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy || !draft.edits.length}
            onClick={() => change(draft.base, draft.edits.slice(0, -1))}
          >
            <Undo2 />
            {m.dashboard_workbench_undo()}
          </Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setDraft(undefined)}>
            {m.common_cancel()}
          </Button>
          <Button size="sm" disabled={!canSave} onClick={submit}>
            {draft.conflict ? m.dashboard_workbench_history_only() : m.dashboard_workbench_save()}
          </Button>
        </>
      ) : generating ? (
        <span role="status" className="text-muted-foreground text-xs">
          {m.dashboard_workbench_ai_preview()}
        </span>
      ) : (
        <>
          <WorkbenchHistory current={view} preview={setPreviewId} />
          {!view.readOnly && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => change(view, [])}>
              <Pencil />
              {m.dashboard_workbench_edit()}
            </Button>
          )}
        </>
      )}
    </>
  )
  return (
    <>
      {view.readOnly && (
        <span role="status" className="text-muted-foreground text-sm">
          {m.dashboard_workbench_read_only()}
        </span>
      )}
      {editing && draft.conflict && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          {m.dashboard_workbench_conflict()}
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setPeek(true)}>
            {m.dashboard_workbench_latest()}
          </Button>
        </div>
      )}
      {savedId && !viewing && !view.readOnly && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-sm">
          {m.dashboard_workbench_history_saved()}
          <Button variant="outline" size="sm" disabled={busy} onClick={() => useVersion(savedId)}>
            {m.dashboard_workbench_select()}
          </Button>
        </div>
      )}
      <WorkbenchRenderer
        key={`${snapshot?.versionId ?? 'preset'}-${generating ? 'ai' : 'saved'}`}
        definition={editing ? draft.definition : generating ? agentDraft : snapshot!.definition}
        actions={actions}
        edit={editing && !busy ? (edit) => change(draft.base, [...draft.edits, edit]) : undefined}
      />
    </>
  )
}

// 账号切换时清空布局草稿。权限刷新只重建查询和预览，卡片仍按最新权限渲染。
function AccountWorkbench({ user }: { user: AdminAuthProfile }) {
  const [draft, setDraft] = useState<Draft>()
  const access = authAccessKey(user)
  return (
    <Workbench
      key={access}
      access={access}
      caps={dashboardCapabilities(user)}
      draft={draft}
      setDraft={setDraft}
    />
  )
}

export function Dashboard() {
  const user = useAuthStore((state) => state.auth.user)
  return (
    <DashboardShell>
      <div className="@container/dashboard mx-auto flex w-full max-w-[1560px] min-w-0 flex-col gap-4">
        {user && <AccountWorkbench key={user.id} user={user} />}
      </div>
    </DashboardShell>
  )
}
