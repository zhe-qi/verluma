import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Combobox } from '@/components/ui/combobox'
import { Textarea } from '@/components/ui/textarea'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { Tabs } from '@base-ui/react/tabs'
import { useStore } from '@tanstack/react-form'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Eye,
  FileJson,
  Loader2,
  RefreshCw,
  ShieldCheck,
  History,
  Network,
  KeyRound,
} from 'lucide-react'
import { useId, useRef, useState, type ReactNode } from 'react'
import { toast } from 'sonner'

import { type EnterpriseMapping, type EnterpriseStatus } from '@verluma/contract'

import { readMapping, useMappingForm } from './mapping-form'
import {
  ManualGrantReview,
  MemberEditor,
  type ManualGrant,
  type ReviewTarget,
} from './member-editor'
import { Organization } from './organization'
import { RecoveryReview } from './recovery-review'
import { RunHistory, type Batch } from './run-history'
import { SyncReport, SyncSummary } from './sync-report'

const example: EnterpriseMapping = {
  roots: ['1'],
  departments: [{ externalId: '1', departmentId: '' }],
  primaryOverrides: [],
  links: [],
  allowCreate: false,
  rules: [],
}

const guide: Record<keyof EnterpriseMapping, string> = {
  roots: m.enterprise_identity_roots(),
  departments: m.enterprise_identity_departments(),
  primaryOverrides: m.enterprise_identity_overrides(),
  links: m.enterprise_identity_links(),
  allowCreate: m.enterprise_identity_allow_create(),
  rules: m.enterprise_identity_rules(),
  reactivate: m.enterprise_identity_reactivate_hint(),
  releaseHold: m.enterprise_identity_release_hint(),
  excluded: m.enterprise_identity_excluded_hint(),
}

type Command =
  | { mode: 'preview'; mapping: EnterpriseMapping }
  | { mode: 'confirm'; mapping: EnterpriseMapping; proof: string }
  | { mode: 'reconcile'; subjectId?: string }
  | { mode: 'department'; externalDepartmentId: string }
  | { mode: 'resume'; version: string }

type Pending =
  | Exclude<Command, { mode: 'preview' }>
  | { mode: 'restore'; batch: Batch }
  | { mode: 'rotate'; application: string }

function confirmation(pending: Pending | null) {
  switch (pending?.mode) {
    case 'rotate':
      return {
        title: m.enterprise_identity_rotate(),
        desc: m.enterprise_identity_rotate_desc({ application: pending.application }),
      }
    case 'department':
      return {
        title: m.enterprise_identity_by_department(),
        desc: m.enterprise_identity_by_department_desc(),
      }
    case 'reconcile':
      return pending.subjectId
        ? {
            title: m.enterprise_identity_single(),
            desc: m.enterprise_identity_single_desc({ subjectId: pending.subjectId }),
          }
        : {
            title: m.enterprise_identity_reconcile(),
            desc: m.enterprise_identity_reconcile_desc(),
          }
    case 'resume':
      return {
        title: m.enterprise_identity_resume(),
        desc: m.enterprise_identity_resume_desc({ version: pending.version }),
      }
    case 'restore':
      return {
        title: m.enterprise_identity_restore(),
        desc: m.enterprise_identity_restore_desc({ version: pending.batch.version }),
      }
    case 'confirm':
    case undefined:
      return { title: m.enterprise_identity_apply(), desc: m.enterprise_identity_confirm_desc() }
  }
}

const sections = [
  ['mapping', m.enterprise_identity_tab_mapping],
  ['members', m.enterprise_identity_tab_members],
  ['runs', m.enterprise_identity_tab_runs],
  ['settings', m.enterprise_identity_tab_settings],
] as const
type Section = (typeof sections)[number][0]

export function MappingEditor({
  addConnection,
  dirty,
  connector,
  disabled,
  rotationTarget,
  onDirtyChange,
}: {
  addConnection: ReactNode
  dirty: boolean
  connector: EnterpriseStatus['connectors'][number]
  disabled: boolean
  rotationTarget?: string
  onDirtyChange: (dirty: boolean) => void
}) {
  const client = useQueryClient()
  const [pending, setPending] = useState<Pending | null>(null)
  const [review, setReview] = useState<ReviewTarget | null>(null)
  const [selectedDepartment, setSelectedDepartment] = useState('')
  const [section, setSection] = useState<Section>('mapping')
  const history = section === 'runs'
  const settings = section === 'settings'
  const members = section === 'members'
  const [advanced, setAdvanced] = useState(false)
  const [beforeJson, setBeforeJson] = useState<EnterpriseMapping>(connector.mapping ?? example)
  const id = connector.id
  const inputId = useId()
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: orpc.enterpriseIdentity.status.key() }),
      client.invalidateQueries({ queryKey: orpc.enterpriseIdentity.history.key() }),
    ])
  const inspection = useMutation({
    mutationKey: orpc.enterpriseIdentity.key(),
    gcTime: 0,
    mutationFn: (input: { id: string; roots: string[]; roleIds: string[] }) =>
      orpcClient.enterpriseIdentity.inspect(input),
    onError: (error) => applyServerError(error),
  })
  const sync = useMutation({
    mutationKey: orpc.enterpriseIdentity.key(),
    gcTime: 0,
    mutationFn: (command: Command) => {
      switch (command.mode) {
        case 'preview':
          return orpcClient.enterpriseIdentity.preview({ id, mapping: command.mapping })
        case 'confirm':
          return orpcClient.enterpriseIdentity.confirm({
            id,
            mapping: command.mapping,
            proof: command.proof,
          })
        case 'reconcile':
          return orpcClient.enterpriseIdentity.reconcile({ id, subjectId: command.subjectId })
        case 'department':
          return orpcClient.enterpriseIdentity.reconcile({
            id,
            externalDepartmentId: command.externalDepartmentId,
          })
        case 'resume':
          return orpcClient.enterpriseIdentity.resume({ id, version: command.version })
      }
    },
    onSuccess: (result, command) => {
      if (command.mode === 'confirm' && result.state === 'applied') {
        // 复职只用于本次显式确认，不能进入下次预览或自动核对。
        const next = { ...command.mapping }
        delete next.reactivate
        delete next.releaseHold
        inspection.reset()
        form.reset({ mapping: next, json: null })
        setBeforeJson(next)
        onDirtyChange(false)
      }
      if (
        command.mode !== 'preview' &&
        (result.state === 'applied' || result.state === 'blocked')
      ) {
        void client.invalidateQueries({ queryKey: orpc.users.key() })
        void client.invalidateQueries({ queryKey: orpc.roles.key() })
      }
    },
    onError: (error) => applyServerError(error, form),
    onSettled: refresh,
  })
  const rotate = useMutation({
    mutationKey: orpc.enterpriseIdentity.key(),
    mutationFn: () => orpcClient.enterpriseIdentity.rotate({ id }),
    onMutate: () => {
      sync.reset()
      inspection.reset()
    },
    onSuccess: () => {
      toast.success(m.enterprise_identity_rotated())
    },
    onError: (error) => applyServerError(error),
    onSettled: refresh,
  })
  const revoke = useMutation({
    mutationKey: orpc.enterpriseIdentity.key(),
    gcTime: 0,
    mutationFn: ({ userId, grant }: { userId: string; grant: ManualGrant }) =>
      orpcClient.users.assignRoles({
        id: userId,
        ...(grant.departmentId !== null && { departmentId: grant.departmentId }),
        addRoleIds: [],
        removeRoleIds: [grant.roleId],
      }),
    onSuccess: () => {
      sync.reset()
      setPending(null)
      return Promise.all([
        client.invalidateQueries({ queryKey: orpc.users.key() }),
        client.invalidateQueries({ queryKey: orpc.roles.key() }),
        refresh(),
      ])
    },
    onError: (error) => applyServerError(error),
  })
  const focusInvalid = useRef<(() => void) | null>(null)
  const form = useMappingForm(
    connector.mapping ?? example,
    (mapping) => {
      revoke.reset()
      sync.mutate({ mode: 'preview', mapping })
    },
    () => {
      if (section === 'settings' && advanced) {
        document.getElementById(inputId)?.focus()
      } else {
        setSection('mapping')
        focusInvalid.current?.()
      }
    },
    markEdited,
  )
  const { mapping: visual, json } = useStore(form.store, (state) => state.values)
  const submitted = useStore(form.store, (state) => state.submissionAttempts > 0)
  const value = json ?? visual
  const parsed =
    typeof value === 'string' ? readMapping(value) : { mapping: value, error: undefined }
  const mapping = parsed.mapping
  const issue = parsed.error ?? (submitted && advanced ? readMapping(value).error : undefined)
  function switchSection(next: Section) {
    if (next === 'mapping' || next === 'members') {
      if (json !== null) {
        if (!mapping) {
          setSection('settings')
          requestAnimationFrame(() => document.getElementById(inputId)?.focus())
          return
        }
        form.setFieldValue('mapping', mapping)
        form.setFieldValue('json', null)
      }
      setAdvanced(false)
    }
    setSection(next)
  }
  // 切换编辑方式保留有效草稿，内容变更立即废弃旧预览和确认凭证。
  function markEdited(next: EnterpriseMapping | string) {
    sync.reset()
    setPending(null)
    if (
      typeof next === 'string' ||
      json !== null ||
      next.roots.join(',') !== visual.roots.join(',')
    ) {
      inspection.reset()
    }
    const draft = typeof next === 'string' ? (readMapping(next).mapping ?? next) : next
    onDirtyChange(JSON.stringify(draft) !== JSON.stringify(connector.mapping ?? example))
  }
  function change(next: EnterpriseMapping | string) {
    markEdited(next)
    if (typeof next === 'string') {
      form.setFieldValue('json', next)
    } else {
      if (json !== null) {
        form.setFieldValue('json', null)
      }
      form.setFieldValue('mapping', next)
    }
  }
  const approved =
    sync.variables?.mode === 'preview' && sync.data?.state === 'preview' && sync.data.proof
      ? { mode: 'confirm' as const, proof: sync.data.proof, mapping: sync.variables.mapping }
      : null
  // 只能用当次预览的冲突记录确定账号与授权，历史、核对结果和草稿链接均不能作为撤销依据。
  const conflict =
    approved && review?.conflict
      ? sync.data?.summary?.find((row) => row.subjectId === review.subjectId && row.conflict)
      : undefined
  const manual =
    conflict?.userId && conflict.conflict && conflict.manualReview?.length
      ? {
          userId: conflict.userId,
          subjectId: conflict.subjectId,
          conflict: conflict.conflict,
          grants: conflict.manualReview,
        }
      : undefined
  const busy =
    disabled || sync.isPending || inspection.isPending || rotate.isPending || revoke.isPending
  const confirm = confirmation(pending)
  const mapped = connector.mapping?.departments ?? []
  const names =
    pending?.mode === 'department'
      ? new Map(inspection.data?.departments.map((item) => [item.externalId, item.name]))
      : null
  const canConfirm =
    !busy &&
    (pending?.mode !== 'rotate' || pending.application === rotationTarget) &&
    !(pending?.mode === 'confirm' && !approved) &&
    (pending?.mode !== 'department' ||
      mapped.some((item) => item.externalId === pending.externalDepartmentId))
  const reconcile = connector.mapping
    ? (subjectId: string) => setPending({ mode: 'reconcile', subjectId })
    : undefined
  const editing = !history && (!settings || advanced)
  return (
    <Tabs.Root value={section} onValueChange={switchSection} className="grid min-w-0 gap-4">
      <Tabs.List
        aria-label={m.enterprise_identity_mapping()}
        className="flex min-w-0 gap-1 overflow-x-auto border-b @md/content:gap-4"
      >
        {sections.map(([key, label]) => (
          <Tabs.Tab
            key={key}
            value={key}
            className="text-muted-foreground hover:text-foreground data-active:text-foreground data-active:border-primary focus-visible:ring-ring flex min-h-10 flex-1 items-center justify-center border-b-2 border-transparent px-1 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset @md/content:flex-none @md/content:px-2"
          >
            {label()}
          </Tabs.Tab>
        ))}
      </Tabs.List>
      <Tabs.Panel value={section} tabIndex={-1} className="grid min-w-0 gap-4">
        {settings && (
          <>
            {addConnection}
            <Card className="gap-0 divide-y px-4 py-0">
              {rotationTarget && (
                <div className="flex flex-wrap items-center justify-between gap-3 py-4">
                  <p className="text-muted-foreground min-w-0 flex-1 basis-56">
                    {m.enterprise_identity_rotate_hint()}
                  </p>
                  <Button
                    type="button"
                    disabled={busy}
                    variant="outline"
                    onClick={() => setPending({ mode: 'rotate', application: rotationTarget })}
                  >
                    <KeyRound />
                    {m.enterprise_identity_rotate()}
                  </Button>
                </div>
              )}
              <RecoveryReview connectorId={id} disabled={busy} />
              <div className="flex flex-wrap items-center justify-between gap-3 py-4">
                <p className="text-muted-foreground min-w-0 flex-1 basis-56">
                  {m.enterprise_identity_advanced_hint()}
                </p>
                <Button
                  type="button"
                  disabled={busy}
                  variant="outline"
                  aria-expanded={advanced}
                  onClick={() => {
                    if (advanced) {
                      switchSection('mapping')
                      return
                    }
                    setBeforeJson(visual)
                    setAdvanced(true)
                  }}
                >
                  {advanced ? <Network /> : <FileJson />}
                  {advanced ? m.enterprise_identity_visual() : m.enterprise_identity_advanced()}
                </Button>
              </div>
            </Card>
          </>
        )}
        {history && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-muted-foreground min-w-0 flex-1 basis-52 text-sm">
              {m.enterprise_identity_reconcile_hint()}
            </p>
            <div className="flex flex-wrap gap-2">
              {mapped.length > 0 && (
                <Button
                  type="button"
                  disabled={busy}
                  variant="outline"
                  onClick={() => setPending({ mode: 'department', externalDepartmentId: '' })}
                >
                  <Network />
                  {m.enterprise_identity_by_department()}
                </Button>
              )}
              <Button
                type="button"
                disabled={busy || !connector.mapping}
                variant="outline"
                onClick={() => setPending({ mode: 'reconcile' })}
              >
                <RefreshCw />
                {m.enterprise_identity_reconcile()}
              </Button>
            </div>
          </div>
        )}
        {editing && (
          <Card className="min-w-0 gap-4 px-4">
            <form
              className="grid min-w-0 gap-4"
              onSubmit={(event) => {
                event.preventDefault()
                void form.handleSubmit()
              }}
            >
              {settings ? (
                <>
                  <p
                    id={inputId + '-hint'}
                    className="text-muted-foreground text-sm leading-relaxed"
                  >
                    {connector.mapping
                      ? m.enterprise_identity_mapping_hint()
                      : m.enterprise_identity_sample()}
                  </p>
                  <form.Field name="json">
                    {(field) => (
                      <Textarea
                        id={inputId}
                        aria-label={m.enterprise_identity_json()}
                        aria-invalid={!!issue}
                        aria-describedby={issue ? inputId + '-issue' : inputId + '-hint'}
                        spellCheck={false}
                        className="bg-muted/25 field-sizing-fixed h-80 font-mono text-xs leading-relaxed tabular-nums md:text-xs"
                        disabled={busy}
                        value={typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
                        onChange={(event) => change(event.target.value)}
                        onBlur={field.handleBlur}
                      />
                    )}
                  </form.Field>
                  {issue && (
                    <p id={inputId + '-issue'} role="alert" className="text-destructive text-sm">
                      {issue}
                    </p>
                  )}
                  {!mapping && (
                    <p className="text-muted-foreground text-xs">
                      {m.enterprise_identity_json_return()}
                    </p>
                  )}
                  {!mapping && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        change(beforeJson)
                        setAdvanced(false)
                        setSection('mapping')
                      }}
                    >
                      {m.enterprise_identity_discard_json()}
                    </Button>
                  )}
                  <details>
                    <summary className="cursor-pointer text-sm font-medium">
                      {m.enterprise_identity_fields()}
                    </summary>
                    <dl className="mt-2 grid gap-3 text-sm leading-5 wrap-anywhere">
                      {Object.entries(guide).map(([key, description]) => (
                        <div className="space-y-1" key={key}>
                          <dt className="font-mono text-xs font-semibold">{key}</dt>
                          <dd className="text-muted-foreground">{description}</dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                </>
              ) : (
                mapping && (
                  <Organization
                    selected={selectedDepartment}
                    setSelected={setSelectedDepartment}
                    members={members}
                    onMapping={() => switchSection('mapping')}
                    focusInvalid={focusInvalid}
                    form={form}
                    submitted={submitted}
                    prefix={inputId}
                    initial={!connector.mapping}
                    id={id}
                    data={inspection.data}
                    mapping={mapping}
                    inspecting={inspection.isPending}
                    inspectedRoles={inspection.variables?.roleIds}
                    disabled={busy}
                    onInspect={(input) => {
                      sync.reset()
                      inspection.mutate(input)
                    }}
                    onChange={change}
                    onReview={setReview}
                  />
                )
              )}
              {!!mapping?.releaseHold?.length && (
                <p className="text-sm font-medium wrap-anywhere" role="status">
                  {m.enterprise_identity_release_list({
                    members: mapping.releaseHold.join(' · '),
                  })}
                </p>
              )}
              {!!mapping?.reactivate?.length && (
                <p className="text-sm font-medium wrap-anywhere" role="status">
                  {m.enterprise_identity_reactivation_list({
                    members: mapping.reactivate.join(' · '),
                  })}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-3 border-t pt-4">
                <div className="grid min-w-0 flex-1 basis-48 gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {dirty && (
                      <span className="text-xs font-medium">{m.enterprise_identity_changed()}</span>
                    )}
                    <span className="text-muted-foreground text-xs tabular-nums">
                      {mapping &&
                        m.enterprise_identity_draft_summary({
                          departments: mapping.departments.filter((item) => item.departmentId)
                            .length,
                          rules: mapping.rules.length,
                        })}
                    </span>
                  </div>
                  <p className="text-muted-foreground text-xs leading-5">
                    {m.enterprise_identity_preview_hint()}
                  </p>
                </div>
                <Button
                  className="w-full @md/content:w-auto"
                  type="submit"
                  disabled={busy}
                  variant={approved ? 'outline' : 'default'}
                >
                  {sync.isPending ? <Loader2 className="motion-safe:animate-spin" /> : <Eye />}
                  {m.enterprise_identity_preview()}
                </Button>
              </div>
              {revoke.isSuccess && !sync.data && (
                <p role="status" className="text-sm">
                  {m.enterprise_identity_manual_revoked()}
                </p>
              )}
            </form>
          </Card>
        )}
        {sync.data && (history ? sync.variables.mode !== 'preview' : editing) && (
          <SyncReport
            result={sync.data}
            disabled={busy}
            onReview={setReview}
            onReconcile={reconcile}
          >
            {approved && (
              <Button type="button" disabled={busy} onClick={() => setPending(approved)}>
                <ShieldCheck />
                {m.enterprise_identity_apply()}
              </Button>
            )}
            {(sync.data.state === 'blocked' || sync.data.state === 'failed') && !history && (
              <Button type="button" variant="outline" onClick={() => setSection('runs')}>
                <History />
                {m.enterprise_identity_open_history()}
              </Button>
            )}
          </SyncReport>
        )}

        {history && (
          <RunHistory
            id={id}
            disabled={busy}
            onReconcile={reconcile}
            onRestore={(batch) => setPending({ mode: 'restore', batch })}
            onResume={(version) => setPending({ mode: 'resume', version })}
          />
        )}
      </Tabs.Panel>
      {review && mapping && !manual && (
        <MemberEditor
          key={review.subjectId}
          target={review}
          inspection={inspection.data}
          mapping={mapping}
          onClose={() => setReview(null)}
          onSave={(next) => {
            change(next)
            setReview(null)
          }}
        />
      )}
      {manual && (
        <ManualGrantReview
          {...manual}
          disabled={busy}
          onClose={() => setReview(null)}
          onRevoke={(grant) => {
            if (busy || !manual.grants.includes(grant)) {
              return
            }
            setReview(null)
            revoke.mutate({ userId: manual.userId, grant })
          }}
        />
      )}
      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPending(null)
          }
        }}
        title={confirm.title}
        destructive={pending?.mode === 'rotate'}
        className="max-h-[90dvh] overflow-y-auto wrap-anywhere"
        desc={
          pending?.mode === 'confirm' ? (
            <>
              {sync.data && <SyncSummary result={sync.data} confirm />}
              <p className="mt-2">{confirm.desc}</p>
            </>
          ) : (
            confirm.desc
          )
        }
        confirmText={
          pending?.mode === 'restore'
            ? m.enterprise_identity_restore()
            : m.enterprise_identity_confirm()
        }
        disabled={!canConfirm}
        handleConfirm={() => {
          if (!pending || !canConfirm) {
            return
          }
          setPending(null)
          if (pending.mode === 'rotate') {
            rotate.mutate()
            return
          }
          if (pending.mode === 'restore') {
            if (pending.batch.mapping) {
              change(pending.batch.mapping)
              inspection.reset()
              setAdvanced(false)
              setSection('mapping')
            }
            return
          }
          sync.mutate(pending)
        }}
      >
        {pending?.mode === 'department' && (
          <Combobox
            className="w-full min-w-0"
            searchable={mapped.length > 8}
            aria-label={m.enterprise_identity_approved_department()}
            placeholder={m.enterprise_identity_approved_department()}
            options={mapped.map(({ externalId, departmentId }) => {
              const name = names?.get(externalId)
              return {
                value: externalId,
                label: name ? name + ' · ' + externalId : externalId,
                description: departmentId,
              }
            })}
            value={pending.externalDepartmentId}
            onValueChange={(externalDepartmentId) =>
              setPending({ mode: 'department', externalDepartmentId })
            }
          />
        )}
      </ConfirmDialog>
    </Tabs.Root>
  )
}
