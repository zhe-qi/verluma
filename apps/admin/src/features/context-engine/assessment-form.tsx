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
import { Checkbox } from '@/components/ui/checkbox'
import { Combobox } from '@/components/ui/combobox'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { m } from '@/paraglide/messages.js'
import { useForm } from '@tanstack/react-form'
import { ListChecks } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { ContextAssessmentInputSchema, type ContextAssessmentInput } from '@verluma/contract'

import { ContextDateTime } from './context-date-time'
import { enumerationDefaults, prepareEnumeration, EnumerationFields } from './enumeration'
import { contextTimestamp } from './file-upload'
import { ToolOptions } from './tool-layout'

const schema = ContextAssessmentInputSchema.shape
const tasks: Record<ContextAssessmentInput['task'], () => string> = {
  lookup: m.context_engine_assess_lookup,
  multiHop: m.context_engine_assess_multi_hop,
  summary: m.context_engine_assess_summary,
  enumerate: m.context_engine_assess_enumerate,
  statistics: m.context_engine_assess_statistics,
  diagnose: m.context_engine_assess_diagnose,
  explainExport: m.context_engine_assess_export,
  resume: m.context_engine_assess_resume,
}
export const operations: Record<
  NonNullable<ContextAssessmentInput['measure']>['operation'],
  () => string
> = {
  sum: m.context_engine_assess_sum,
  average: m.context_engine_assess_average,
  count: m.context_engine_assess_count,
}
const limits = [
  ['maxBytes', m.context_engine_assess_bytes, '128–1048576'],
  ['maxTokens', m.context_engine_assess_tokens, '1–1048576'],
  ['historyTokens', m.context_engine_assess_history_tokens, '0–1048576'],
  ['toolTokens', m.context_engine_assess_tool_tokens, '0–1048576'],
  ['outputTokens', m.context_engine_assess_output_tokens, '0–1048576'],
  ['deadlineMs', m.context_engine_assess_deadline, '1–60000'],
  ['candidates', m.context_engine_assess_candidates, '1–1024'],
  ['rounds', m.context_engine_assess_rounds, '1–3'],
] as const
const defaults = {
  ...enumerationDefaults,
  task: 'lookup',
  query: '',
  collectionIds: '',
  aspects: '',
  validAt: '',
  knownAt: '',
  operation: 'sum',
  column: '',
  unit: '',
  scale: '2',
  filterColumn: '',
  equals: '',
  maxBytes: '',
  maxTokens: '',
  historyTokens: '',
  toolTokens: '',
  outputTokens: '',
  deadlineMs: '',
  candidates: '',
  rounds: '',
}
type Draft = typeof defaults

function list(raw: string) {
  const values = raw
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
  return values.length ? values : undefined
}

function integer(raw: string) {
  return /^\d{1,7}$/.test(raw) ? Number(raw) : Number.NaN
}

// 对输入只做一次规范化，提交付费请求时复用用户确认前校验过的同一份条件。
function prepare(draft: Draft) {
  const query = schema.query.safeParse(draft.query)
  const aspects = schema.aspects.safeParse(list(draft.aspects))
  if (!query.success || !aspects.success) {
    return m.context_engine_assess_query_invalid()
  }
  const ids = schema.collectionIds.safeParse(list(draft.collectionIds))
  const asOf = schema.asOf.safeParse(
    draft.validAt || draft.knownAt
      ? { validAt: contextTimestamp(draft.validAt), knownAt: contextTimestamp(draft.knownAt) }
      : undefined,
  )
  if (
    !ids.success ||
    !asOf.success ||
    new Set(ids.data?.map((id) => id.toLowerCase())).size !== (ids.data?.length ?? 0)
  ) {
    return m.context_engine_assess_scope_invalid()
  }
  const selection = draft.task === 'enumerate' ? prepareEnumeration(draft) : undefined
  if (typeof selection === 'string') {
    return selection
  }
  const measure = schema.measure.safeParse(
    draft.task === 'statistics'
      ? {
          operation: draft.operation,
          column: draft.column,
          unit: draft.unit,
          scale: integer(draft.scale),
          ...(draft.filterColumn || draft.equals
            ? { filter: { column: draft.filterColumn, equals: draft.equals } }
            : {}),
        }
      : undefined,
  )
  if (!measure.success) {
    return m.context_engine_assess_measure_invalid()
  }
  const inputLimits = limits
    .filter(([name]) => draft[name] !== '')
    .map(([name]) => [name, integer(draft[name])])
  const budget = schema.budget.safeParse(
    inputLimits.length ? Object.fromEntries(inputLimits) : undefined,
  )
  if (!budget.success) {
    return m.context_engine_assess_budget_invalid()
  }
  const b = budget.data
  if (
    (b?.historyTokens ?? 0) + (b?.toolTokens ?? 0) + (b?.outputTokens ?? 0) >=
    (b?.maxTokens ?? 131072)
  ) {
    return m.context_engine_assess_budget_invalid()
  }
  const input = ContextAssessmentInputSchema.safeParse({
    version: 2,
    task: draft.task,
    query: query.data,
    generate: false,
    ...(ids.data && { collectionIds: ids.data }),
    ...(aspects.data && { aspects: aspects.data }),
    ...(asOf.data && { asOf: asOf.data }),
    ...(measure.data && { measure: measure.data }),
    ...(selection && { selection }),
    ...(b && { budget: b }),
  })
  return input.success ? input.data : m.context_engine_assess_query_invalid()
}

function Field({
  form,
  name,
  label,
  hint,
  rows,
  date,
  focus,
}: {
  form: unknown
  name: keyof Draft
  label: string
  hint?: string
  rows?: number
  date?: () => void
  focus?: boolean
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (focus) {
      ref.current?.focus()
    }
  }, [focus])
  return (
    <FormField
      form={form}
      name={name}
      render={({ field }) => (
        <FormItem className="min-w-0">
          <FormLabel className="leading-snug">{label}</FormLabel>
          <FormControl>
            {rows ? (
              <Textarea
                ref={ref}
                rows={rows}
                spellCheck={false}
                value={field.state.value}
                className="max-h-36 resize-y"
                onChange={(event) => field.handleChange(event.target.value)}
                onBlur={field.handleBlur}
              />
            ) : date ? (
              <ContextDateTime
                label={label}
                value={field.state.value}
                change={(next) => {
                  date()
                  field.handleChange(next)
                }}
                onBlur={field.handleBlur}
              />
            ) : (
              <Input
                type="text"
                inputMode={hint ? 'numeric' : undefined}
                className="min-w-0 tabular-nums"
                value={field.state.value}
                spellCheck={false}
                placeholder={hint}
                onChange={(event) => field.handleChange(event.target.value)}
                onBlur={field.handleBlur}
              />
            )}
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  )
}

export interface ExternalApproval {
  maxCostCny: string
  generate: boolean
  cloudRetrieval?: ContextAssessmentInput['cloudRetrieval']
}

function Consent({
  cloud,
  close,
  confirm,
}: {
  cloud: boolean
  close: () => void
  confirm: (approval: ExternalApproval) => void
}) {
  const [cost, setCost] = useState('')
  const [rerank, setRerank] = useState(false)
  const [generate, setGenerate] = useState(!cloud)
  useEffect(() => {
    function hidden() {
      if (document.hidden) {
        close()
      }
    }
    document.addEventListener('visibilitychange', hidden)
    return () => document.removeEventListener('visibilitychange', hidden)
  }, [close])
  const allowed =
    /[1-9]/.test(cost) && schema.budget.unwrap().shape.maxCostCny.safeParse(cost).success
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          close()
        }
      }}
    >
      <AlertDialogContent className="max-h-[90dvh] overflow-y-auto wrap-anywhere">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {cloud ? m.context_engine_assess_cloud() : m.context_engine_assess_paid()}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {cloud ? m.context_engine_assess_cloud_hint() : m.context_engine_assess_paid_hint()}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {cloud && (
          <div className="grid min-w-0 gap-3">
            <Label className="items-start leading-snug">
              <Checkbox checked={rerank} onCheckedChange={setRerank} />
              {m.context_engine_assess_cloud_rerank()}
            </Label>
            <Label className="leading-snug">
              <Checkbox checked={generate} onCheckedChange={setGenerate} />
              {m.context_engine_assess_paid()}
            </Label>
            {generate && (
              <p className="text-muted-foreground text-sm">{m.context_engine_assess_paid_hint()}</p>
            )}
          </div>
        )}
        <Label className="grid gap-2 leading-snug">
          {m.context_engine_assess_amount()}
          <Input
            autoComplete="off"
            inputMode="decimal"
            className="tabular-nums"
            value={cost}
            onChange={(event) => setCost(event.target.value)}
          />
        </Label>
        <p className="text-muted-foreground text-xs">{m.context_engine_assess_amount_hint()}</p>
        <AlertDialogFooter>
          <AlertDialogCancel>{m.common_cancel()}</AlertDialogCancel>
          <Button
            type="button"
            disabled={!allowed}
            onClick={() =>
              confirm({
                maxCostCny: cost,
                generate,
                ...(cloud && { cloudRetrieval: rerank ? 'qwen-rerank' : 'qwen' }),
              })
            }
          >
            {m.context_engine_assess_approve()}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function AssessmentForm({
  changed,
  submit,
  busy,
}: {
  changed: () => void
  submit: (input: ContextAssessmentInput, approval?: ExternalApproval) => Promise<void>
  busy: boolean
}) {
  const [approval, setApproval] = useState<{ request: ContextAssessmentInput; cloud: boolean }>()
  const [error, setError] = useState<string>()
  const form = useForm({
    defaultValues: defaults,
    onSubmitMeta: { action: 'local' as 'local' | 'deepseek' | 'cloud' },
    onSubmit: async ({ value, meta }) => {
      const request = prepare(value)
      if (typeof request === 'string') {
        setError(request)
      } else if (meta.action !== 'local') {
        setApproval({ request, cloud: meta.action === 'cloud' })
      } else {
        await submit(request)
      }
    },
  })
  function edit() {
    setError(undefined)
    setApproval(undefined)
    changed()
  }
  return (
    <>
      <form
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault()
          void form.handleSubmit({ action: 'local' })
        }}
        onChange={edit}
      >
        <fieldset disabled={busy || !!approval} className="grid min-w-0 gap-4">
          <div className="grid min-w-0 items-start gap-3 @xl:grid-cols-[12rem_1fr]">
            <form.Field name="task">
              {(field) => (
                <div className="grid min-w-0 gap-2">
                  <p className="font-medium">{m.context_engine_assess_task()}</p>
                  <Combobox
                    className="w-full"
                    aria-label={m.context_engine_assess_task()}
                    value={field.state.value}
                    disabled={busy}
                    options={Object.entries(tasks).map(([value, label]) => ({
                      value,
                      label: label(),
                    }))}
                    onValueChange={(value) => {
                      edit()
                      field.handleChange(schema.task.parse(value))
                    }}
                  />
                </div>
              )}
            </form.Field>
            <Field
              form={form}
              name="query"
              label={m.context_engine_assess_query()}
              rows={4}
              focus
            />
          </div>
          <form.Subscribe selector={(state) => state.values.task}>
            {(task) =>
              task === 'enumerate' ? (
                <EnumerationFields form={form} changed={edit} disabled={busy || !!approval} />
              ) : (
                task === 'statistics' && (
                  <div className="bg-muted/40 grid min-w-0 gap-3 rounded-lg p-3 @sm:grid-cols-2 @2xl:grid-cols-3">
                    <form.Field name="operation">
                      {(field) => (
                        <div className="grid min-w-0 gap-2">
                          <p className="font-medium">{m.context_engine_assess_operation()}</p>
                          <Combobox
                            className="w-full"
                            aria-label={m.context_engine_assess_operation()}
                            value={field.state.value}
                            disabled={busy}
                            options={Object.entries(operations).map(([value, label]) => ({
                              value,
                              label: label(),
                            }))}
                            onValueChange={(value) => {
                              edit()
                              field.handleChange(
                                schema.measure.unwrap().shape.operation.parse(value),
                              )
                            }}
                          />
                        </div>
                      )}
                    </form.Field>
                    <Field form={form} name="column" label={m.context_engine_assess_column()} />
                    <Field form={form} name="unit" label={m.context_engine_assess_unit()} />
                    <Field
                      form={form}
                      name="scale"
                      label={m.context_engine_assess_scale()}
                      hint="0–8"
                    />
                    <Field
                      form={form}
                      name="filterColumn"
                      label={m.context_engine_assess_filter_column()}
                    />
                    <Field form={form} name="equals" label={m.context_engine_assess_equals()} />
                  </div>
                )
              )
            }
          </form.Subscribe>
          <ToolOptions title={m.context_engine_assess_scope()}>
            <div className="grid min-w-0 gap-3 @sm:grid-cols-2">
              <Field
                form={form}
                name="aspects"
                label={m.context_engine_assess_aspects()}
                rows={2}
              />
              <Field
                form={form}
                name="collectionIds"
                label={m.context_engine_assess_collections()}
                rows={2}
              />
              <Field
                form={form}
                name="validAt"
                label={m.context_engine_assess_valid()}
                date={edit}
              />
              <Field
                form={form}
                name="knownAt"
                label={m.context_engine_assess_known()}
                date={edit}
              />
              <p className="text-muted-foreground text-xs @sm:col-span-2">
                {m.context_engine_assess_scope_hint()}
              </p>
            </div>
          </ToolOptions>
          <ToolOptions title={m.context_engine_assess_budget()}>
            <div className="grid min-w-0 gap-3 @sm:grid-cols-2 @2xl:grid-cols-4">
              {limits.map(([name, label, hint]) => (
                <Field key={name} form={form} name={name} label={label()} hint={hint} />
              ))}
            </div>
            <p className="text-muted-foreground mt-3 text-xs">
              {m.context_engine_assess_budget_hint()}
            </p>
          </ToolOptions>
          {error && (
            <p className="text-destructive" role="alert">
              {error}
            </p>
          )}
          <div className="grid min-w-0 grid-cols-1 gap-2 @xs:grid-cols-2">
            <Button type="submit" className="col-span-full" disabled={busy}>
              <ListChecks />
              {busy ? m.common_loading() : m.context_engine_assess_run()}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void form.handleSubmit({ action: 'deepseek' })}
            >
              {m.context_engine_assess_paid()}
            </Button>
            <form.Subscribe
              selector={({ values }) =>
                !values.validAt &&
                !values.knownAt &&
                !['summary', 'enumerate', 'statistics'].includes(values.task)
              }
            >
              {(eligible) => (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy || !eligible}
                    onClick={() => void form.handleSubmit({ action: 'cloud' })}
                  >
                    {m.context_engine_assess_cloud()}
                  </Button>
                  {!eligible && (
                    <p className="text-muted-foreground col-span-full text-xs">
                      {m.context_engine_assess_cloud_limit()}
                    </p>
                  )}
                </>
              )}
            </form.Subscribe>
          </div>
          <p className="text-muted-foreground text-xs">{m.context_engine_assess_paid_once()}</p>
        </fieldset>
      </form>
      {approval && (
        <Consent
          cloud={approval.cloud}
          close={() => setApproval(undefined)}
          confirm={(authorization) => {
            setApproval(undefined)
            void submit(approval.request, authorization)
          }}
        />
      )}
    </>
  )
}
