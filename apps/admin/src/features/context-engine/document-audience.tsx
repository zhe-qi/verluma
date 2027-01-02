import {
  installed as departmentsInstalled,
  useDepartmentOptions,
} from '@/app/modules/departments.gen'
import { Can, canUseOptionalAction, evaluateUserPermission } from '@/components/can'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { Textarea } from '@/components/ui/textarea'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { displayDepartmentName, displayRoleName } from '@/lib/preset-labels'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useForm } from '@tanstack/react-form'
import { useDebouncedValue } from '@tanstack/react-pacer'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import {
  ContextAudienceSchema,
  type ContextAudience,
  type ContextAudiences,
} from '@verluma/contract'

type Level = ContextAudience['level']
type Mode = ContextAudience['audience']['mode']

const choices: Record<Mode, () => string> = {
  all: m.context_engine_audience_all,
  inherit: m.context_engine_audience_inherit,
  roles: m.context_engine_audience_roles,
  departments: m.context_engine_audience_departments,
}

const names: Record<Level, () => string> = {
  document: m.context_engine_audience_document,
  collection: m.context_engine_audience_collection,
}

function TargetPicker({ mode, add }: { mode: 'roles' | 'departments'; add: (id: string) => void }) {
  const [open, setOpen] = useState(false)
  const [keyword, setKeyword] = useState('')
  const [debounced] = useDebouncedValue(keyword.trim(), { wait: 250 })
  const search = debounced || undefined
  const user = useAuthStore((s) => s.auth.user)
  const roles = mode === 'roles' && evaluateUserPermission(user, 'role:read')
  const departments =
    mode === 'departments' && departmentsInstalled && canUseOptionalAction(user, 'department:read')
  const roleQuery = useQuery({
    ...orpc.roles.list.queryOptions({
      input: { page: 1, pageSize: 20, status: 'active', keyword: search },
    }),
    enabled: open && roles,
  })
  const departmentQuery = useDepartmentOptions(search, open && departments, 20)
  if (!roles && !departments) {
    return null
  }
  const options = roles
    ? roleQuery.data?.items.map((row) => ({
        value: row.id,
        label: displayRoleName(row),
        description: row.code,
      }))
    : departmentQuery.data?.items.map((row) => ({
        value: row.id,
        label: displayDepartmentName(row),
        description: row.code,
      }))
  return (
    <Combobox
      value=""
      searchable
      options={options ?? []}
      onOpenChange={setOpen}
      loading={roles ? roleQuery.isFetching : departmentQuery.isFetching}
      aria-label={m.context_engine_audience_select()}
      placeholder={m.context_engine_audience_lookup()}
      onSearchChange={setKeyword}
      onValueChange={add}
    />
  )
}

function splitIds(text: string) {
  return text.split(/[\s,，]+/).filter(Boolean)
}

function AudienceForm({
  documentId,
  audiences,
  level,
  close,
  changed,
  failed,
}: {
  documentId: string
  audiences: ContextAudiences
  level: Level
  close: () => void
  changed: () => void
  failed: () => void
}) {
  const current = audiences[level]
  const [mode, setMode] = useState<Mode>(current.mode)
  const base = level === 'collection' ? 'all' : 'inherit'
  const options: Mode[] = [base, 'roles']
  if (departmentsInstalled || current.mode === 'departments') {
    options.push('departments')
  }
  const pending = useRef<AbortController | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  function input(text: string) {
    const audience =
      mode === 'roles' || mode === 'departments' ? { mode, ids: splitIds(text) } : { mode }
    return ContextAudienceSchema.safeParse({
      documentId,
      level,
      expected: audiences.version,
      audience,
    })
  }
  const form = useForm({
    defaultValues: { ids: 'ids' in current ? current.ids.join('\n') : '' },
    validators: {
      onSubmit: ({ value }) =>
        input(value.ids).success
          ? undefined
          : { fields: { ids: m.context_engine_audience_invalid() } },
    },
    onSubmit: async ({ value, formApi }) => {
      const parsed = input(value.ids)
      if (!parsed.success || pending.current) {
        return
      }
      const controller = new AbortController()
      pending.current = controller
      try {
        await orpcClient.contextEngine.setAudience(parsed.data, { signal: controller.signal })
        if (!controller.signal.aborted) {
          toast.success(m.context_engine_audience_applied())
          changed()
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          applyServerError(error, formApi)
          failed()
        }
      } finally {
        pending.current = null
      }
    },
  })
  return (
    <form
      className="grid min-w-0 gap-3 rounded-lg border p-3"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault()
        void form.handleSubmit()
      }}
    >
      <form.Subscribe selector={(state) => state.isSubmitting}>
        {(busy) => (
          <fieldset disabled={busy} className="grid min-w-0 gap-3">
            <legend className="mb-2 text-sm font-medium">{names[level]()}</legend>
            {level === 'collection' && (
              <p className="text-destructive text-xs">{m.context_engine_audience_alert()}</p>
            )}
            <div className="flex flex-wrap gap-2">
              {options.map((choice) => (
                <Button
                  type="button"
                  size="sm"
                  variant={mode === choice ? 'default' : 'outline'}
                  key={choice}
                  aria-pressed={mode === choice}
                  onClick={() => {
                    if (choice !== mode) {
                      setMode(choice)
                      form.setFieldValue(
                        'ids',
                        choice === current.mode && 'ids' in current ? current.ids.join('\n') : '',
                      )
                    }
                  }}
                >
                  {choices[choice]()}
                </Button>
              ))}
            </div>
            {(mode === 'roles' || mode === 'departments') && (
              <>
                <TargetPicker
                  key={mode}
                  mode={mode}
                  add={(id) => {
                    const items = new Set(splitIds(form.getFieldValue('ids')))
                    items.add(id)
                    form.setFieldValue('ids', [...items].join('\n'))
                  }}
                />
                <FormField
                  form={form}
                  name="ids"
                  render={({ field }) => (
                    <FormItem className="min-w-0">
                      <FormLabel>{m.context_engine_audience_targets()}</FormLabel>
                      <FormControl>
                        <Textarea
                          value={field.state.value}
                          rows={3}
                          className="max-h-48 tabular-nums"
                          spellCheck={false}
                          onBlur={field.handleBlur}
                          onChange={(e) => field.handleChange(e.target.value)}
                        />
                      </FormControl>
                      <FormMessage />
                      <p className="text-muted-foreground text-xs">
                        {m.context_engine_audience_help()}
                      </p>
                    </FormItem>
                  )}
                />
                <form.Subscribe selector={(state) => state.values.ids}>
                  {(ids) =>
                    !splitIds(ids).length && (
                      <p className="text-destructive text-xs">
                        {m.context_engine_audience_empty()}
                      </p>
                    )
                  }
                </form.Subscribe>
              </>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" type="button" onClick={close}>
                {m.common_cancel()}
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? m.common_loading() : m.context_engine_audience_save()}
              </Button>
            </div>
          </fieldset>
        )}
      </form.Subscribe>
    </form>
  )
}

export function DocumentAudience({
  documentId,
  audiences,
  changed,
  failed,
}: {
  documentId: string
  audiences: ContextAudiences
  changed: () => void
  failed: () => void
}) {
  const [edit, setEdit] = useState<Level | null>(null)
  return (
    <Can permission={['context:share', 'context:write']} mode="all">
      <section className="grid min-w-0 gap-2 border-b pb-4 text-sm">
        <h3 className="font-medium">{m.context_engine_audience_visibility()}</h3>
        <p className="text-muted-foreground text-xs">{m.context_engine_audience_scope()}</p>
        {(['collection', 'document'] as const).map((level) => {
          const audience = audiences[level]
          const label = choices[audience.mode]()
          return (
            <div key={level} className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <p>{names[level]()}</p>
                <p className="text-muted-foreground text-xs tabular-nums">
                  {'ids' in audience
                    ? m.context_engine_audience_count({ mode: label, count: audience.ids.length })
                    : label}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={edit !== null}
                aria-label={m.context_engine_audience_change() + ' · ' + names[level]()}
                onClick={() => setEdit(level)}
              >
                {m.context_engine_audience_change()}
              </Button>
            </div>
          )
        })}
        {edit && (
          <AudienceForm
            key={edit}
            documentId={documentId}
            level={edit}
            audiences={audiences}
            close={() => setEdit(null)}
            changed={changed}
            failed={failed}
          />
        )}
      </section>
    </Can>
  )
}
