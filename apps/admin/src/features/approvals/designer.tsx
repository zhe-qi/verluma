import { Can, evaluateUserPermission } from '@/components/can'
import { Main } from '@/components/layout/main'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ApprovalFlowPage } from '@/features/_approval-flow'
import { ApprovalFlowRouteFallback } from '@/features/_approval-flow/approval-flow-layout'
import { applyServerError, getRequestErrorStatus } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getRouteApi, useBlocker } from '@tanstack/react-router'
import { FlaskConical, Save, Upload } from 'lucide-react'
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react'
import { toast } from 'sonner'

import {
  ApprovalGraphSchema,
  SaveApprovalDraftSchema,
  type ApprovalDefinition,
  type ApprovalGraph,
} from '@verluma/contract'

import { approvalBusinessLabel } from './presentation'
import { cacheApprovalActivation } from './queries'
import { ServerSimulationDialog } from './server-simulation'

const route = getRouteApi('/_authenticated/approval-flow_/$id/edit')
const exampleRoute = getRouteApi('/_authenticated/approval-flow_/example')
const AUTOSAVE_DELAY_MS = 1000

function DraftActions({
  definition,
  graph,
  valid,
  adapterAvailable,
}: {
  definition: ApprovalDefinition
  graph: ApprovalGraph
  valid: boolean
  adapterAvailable: boolean
}) {
  const id = useId()
  const client = useQueryClient()
  const canDesign = useAuthStore((state) =>
    evaluateUserPermission(state.auth.user, 'approval:design'),
  )
  const saving = useRef(false)
  const [composingName, setComposingName] = useState(false)
  const [saved, setSaved] = useState(definition)
  const [name, setName] = useState(definition.name)
  const [publishOpen, setPublishOpen] = useState(false)
  const [activationOpen, setActivationOpen] = useState(false)
  const [simulateOpen, setSimulateOpen] = useState(false)
  const normalized = ApprovalGraphSchema.safeParse(graph)
  const dirty =
    !normalized.success ||
    JSON.stringify(ApprovalGraphSchema.parse(saved.graph)) !== JSON.stringify(normalized.data) ||
    saved.name !== name.trim()

  function updateSaved(value: ApprovalDefinition) {
    setSaved(value)
    client.setQueryData(orpc.approvals.getDefinition.queryKey({ input: { id: value.id } }), value)
    void client.invalidateQueries({ queryKey: orpc.approvals.listDefinitions.key() })
  }

  const save = useMutation({
    mutationFn: (input: ReturnType<typeof SaveApprovalDraftSchema.parse>) =>
      orpcClient.approvals.saveDraft(input),
    onSuccess: updateSaved,
    onError: (error) => {
      applyServerError(error)
      if (getRequestErrorStatus(error) === 409) {
        void client.invalidateQueries({
          queryKey: orpc.approvals.getDefinition.queryKey({ input: { id: definition.id } }),
        })
        // 放弃本地草稿后，列表上的启停操作也必须使用服务端的新修订号。
        void client.invalidateQueries({ queryKey: orpc.approvals.listDefinitions.key() })
      }
    },
    onSettled: () => {
      saving.current = false
    },
  })
  const publish = useMutation({
    mutationFn: (expectedRevision: number) =>
      orpcClient.approvals.publish({ id: definition.id, expectedRevision }),
    onSuccess: (version, expectedRevision) => {
      updateSaved({
        ...saved,
        revision: expectedRevision + 1,
        publishedVersion: version.version,
        updatedAt: version.createdAt,
      })
      void client.invalidateQueries({ queryKey: orpc.approvals.listPublished.key() })
      void client.invalidateQueries({ queryKey: orpc.approvals.listVersions.key() })
      setPublishOpen(false)
      toast.success(m.approvals_draft_published({ version: version.version }))
    },
    onError: (error) => applyServerError(error),
  })
  const activation = useMutation({
    mutationFn: (active: boolean) =>
      orpcClient.approvals.setActive({ id: saved.id, expectedRevision: saved.revision, active }),
    onSuccess: (value) => {
      setSaved(value)
      cacheApprovalActivation(client, value)
      setActivationOpen(false)
    },
    onError: (error) => applyServerError(error),
  })
  const activationLabel = saved.isActive ? m.approvals_deactivate() : m.approvals_activate()
  const payload = SaveApprovalDraftSchema.safeParse({
    id: saved.id,
    name,
    key: saved.key,
    businessType: saved.businessType,
    graph,
    expectedRevision: saved.revision,
  })
  const busy = save.isPending || publish.isPending || activation.isPending
  const conflict = getRequestErrorStatus(save.error) === 409
  const canSave =
    canDesign &&
    adapterAvailable &&
    dirty &&
    payload.success &&
    !busy &&
    !composingName &&
    !conflict
  const autoSave = canSave && !save.isError && !publishOpen && !activationOpen
  const unsaved = dirty || save.isPending || composingName
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      unsaved &&
      current.fullPath === '/approval-flow/$id/edit' &&
      current.params.id === saved.id &&
      (next.fullPath !== '/approval-flow/$id/edit' || next.params.id !== saved.id),
    withResolver: true,
    enableBeforeUnload: unsaved,
    disabled: !unsaved,
  })

  function saveNow() {
    if (canSave && !saving.current) {
      saving.current = true
      save.mutate(payload.data)
    }
  }

  const saveAfterEdit = useEffectEvent(() => {
    if (autoSave) {
      saveNow()
    }
  })
  useEffect(() => {
    if (!autoSave) {
      return
    }
    const timer = window.setTimeout(saveAfterEdit, AUTOSAVE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [autoSave, graph, name])

  return (
    <div className="space-y-2">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="max-w-sm min-w-0 flex-[1_1_16rem]">
          <Label htmlFor={id} className="sr-only">
            {m.approvals_workflow_name()}
          </Label>
          <Input
            id={id}
            value={name}
            maxLength={120}
            onChange={(event) => setName(event.target.value)}
            onCompositionStart={() => setComposingName(true)}
            onCompositionEnd={() => setComposingName(false)}
          />
        </div>
        <Can permission="approval:design">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button variant="outline" disabled={!canSave} onClick={saveNow}>
              <Save />
              {save.isError && !conflict ? m.approvals_draft_retry() : m.approvals_draft_save()}
            </Button>
            <Button
              disabled={!adapterAvailable || dirty || !valid || busy}
              onClick={() => setPublishOpen(true)}
            >
              <Upload />
              {m.approvals_draft_publish()}
            </Button>
            {saved.publishedVersion !== null && (
              <Button
                variant="outline"
                disabled={busy || (!saved.isActive && !adapterAvailable)}
                onClick={() => setActivationOpen(true)}
              >
                {activationLabel}
              </Button>
            )}
            <Button
              variant="outline"
              disabled={!adapterAvailable}
              onClick={() => setSimulateOpen(true)}
            >
              <FlaskConical />
              {m.approvals_workflow_simulation()}
            </Button>
          </div>
        </Can>
      </div>
      <p role="status" className="text-muted-foreground w-full text-xs tabular-nums">
        {approvalBusinessLabel(saved.businessType)} ·{' '}
        {m.approvals_draft_revision({ revision: saved.revision })}
        {saved.publishedVersion !== null &&
          ` · ${m.approvals_published_version({ version: saved.publishedVersion })} · ${
            saved.isActive ? m.approvals_active() : m.approvals_inactive()
          }`}
        {conflict && ` · ${m.approvals_draft_conflict()}`}
        {save.isPending && ` · ${m.approvals_draft_saving()}`}
        {dirty &&
          !save.isPending &&
          !conflict &&
          ` · ${save.isError ? m.approvals_draft_save_failed() : m.approvals_draft_unsaved()}`}
        {!dirty && save.isSuccess && ` · ${m.approvals_draft_saved()}`}
        {!adapterAvailable && ` · ${m.approvals_workflow_catalog_empty()}`}
      </p>
      {blocker.status === 'blocked' && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              blocker.reset()
            }
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{m.approvals_draft_exit()}</AlertDialogTitle>
              <AlertDialogDescription>
                {m.approvals_draft_exit_description()}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{m.approvals_draft_continue()}</AlertDialogCancel>
              <Button variant="destructive" onClick={blocker.proceed}>
                {m.approvals_draft_discard()}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {publishOpen && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open && !publish.isPending) {
              setPublishOpen(false)
            }
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{m.approvals_draft_publish()}</AlertDialogTitle>
              <AlertDialogDescription>{m.approvals_draft_publish_confirm()}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={publish.isPending}>
                {m.common_cancel()}
              </AlertDialogCancel>
              <Button
                disabled={publish.isPending || dirty}
                onClick={() => publish.mutate(saved.revision)}
              >
                {m.approvals_draft_publish()}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {activationOpen && (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open && !activation.isPending) {
              setActivationOpen(false)
            }
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{activationLabel}</AlertDialogTitle>
              <AlertDialogDescription>
                {saved.isActive ? m.approvals_deactivate_confirm() : m.approvals_activate_confirm()}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={activation.isPending}>
                {m.common_cancel()}
              </AlertDialogCancel>
              <Button
                disabled={activation.isPending}
                onClick={() => activation.mutate(!saved.isActive)}
              >
                {activationLabel}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {simulateOpen && (
        <ServerSimulationDialog
          definition={saved}
          draft={graph}
          draftValid={valid}
          onClose={() => setSimulateOpen(false)}
        />
      )}
    </div>
  )
}

function DraftEditor({
  definition,
  fields,
  organizationLeader,
}: {
  definition: ApprovalDefinition
  fields?: readonly string[]
  organizationLeader: boolean
}) {
  // 固定打开时所见修订，后台重新拉取不会替换编辑中的画布或跳过版本冲突。
  const [initial] = useState(definition)
  return (
    <ApprovalFlowPage
      draft={{
        graph: initial.graph,
        capabilities: { fields: fields ?? [], organizationLeader },
        actions: (graph, valid) => (
          <DraftActions
            definition={initial}
            graph={graph}
            valid={valid}
            adapterAvailable={Boolean(fields)}
          />
        ),
      }}
    />
  )
}

export function ApprovalDesigner() {
  const { id } = route.useParams()
  return <DefinitionEditor key={id} id={id} />
}

export function ApprovalExamplePage() {
  const navigate = exampleRoute.useNavigate()
  return <ApprovalFlowPage onBack={() => void navigate({ to: '/approval-flow' })} />
}

function DefinitionEditor({ id }: { id: string }) {
  const navigate = route.useNavigate()
  const definition = useQuery(orpc.approvals.getDefinition.queryOptions({ input: { id } }))
  const catalog = useQuery(orpc.approvals.catalog.queryOptions({ input: {} }))
  if ((definition.isError && !definition.data) || (catalog.isError && !catalog.data)) {
    return (
      <Main fluid className="space-y-3">
        <p role="alert">{m.list_load_failed()}</p>
        <Button variant="outline" onClick={() => void navigate({ to: '/approval-flow' })}>
          {m.approvals_workflow_back()}
        </Button>
        <Button
          variant="outline"
          onClick={() => {
            void definition.refetch()
            void catalog.refetch()
          }}
        >
          {m.common_retry()}
        </Button>
      </Main>
    )
  }
  return definition.data && catalog.data ? (
    <DraftEditor
      definition={definition.data}
      fields={
        catalog.data.adapters.find(
          ({ businessType }) => businessType === definition.data.businessType,
        )?.fields
      }
      organizationLeader={catalog.data.organizationLeader}
    />
  ) : (
    <ApprovalFlowRouteFallback />
  )
}
