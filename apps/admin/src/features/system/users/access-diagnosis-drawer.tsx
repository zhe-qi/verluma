import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import type { DetailDrawerController } from '@/hooks/use-detail-drawer'
import { DATA_SCOPE_LABELS } from '@/lib/data-scope'
import { orpc } from '@/lib/orpc'
import { displayDepartmentName, displayUserDepartment, displayUserName } from '@/lib/preset-labels'
import { m } from '@/paraglide/messages.js'
import { useDebouncedValue } from '@tanstack/react-pacer'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'

import {
  DiagnoseAccessInputSchema,
  type AdminUser,
  type DiagnoseAccessInput,
  type DiagnoseAccessOutput,
} from '@verluma/contract'

const operations: Record<DiagnoseAccessInput['operation'], () => string> = {
  read: m.users_diagnose_read,
  update: m.users_diagnose_update,
  disable: m.users_diagnose_disable,
}

const reasons: Record<DiagnoseAccessOutput['reason'], () => string> = {
  allowed: m.users_diagnose_allowed,
  disabled: m.users_diagnose_disabled,
  login_required: m.users_diagnose_login,
  missing_permission: m.users_diagnose_missing,
  out_of_scope: m.users_diagnose_scope,
  higher_authority: m.users_diagnose_higher,
  business_rule: m.users_diagnose_business,
}

export function AccessDiagnosisDrawer({
  drawer,
}: {
  readonly drawer: DetailDrawerController<AdminUser>
}) {
  const { selected, open, onOpenChange, onOpenChangeComplete } = drawer
  return (
    <DetailDrawerShell
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      title={m.users_diagnose()}
      description={
        selected &&
        m.users_diagnose_subject({ name: displayUserName(selected), username: selected.username })
      }
    >
      {selected && <Diagnosis key={selected.id} user={selected} />}
    </DetailDrawerShell>
  )
}

function Diagnosis({ user }: { readonly user: AdminUser }) {
  const [operation, setOperation] = useState<DiagnoseAccessInput['operation']>('read')
  const [search, setSearch] = useState('')
  const [target, setTarget] = useState<{ value: string; label: string }>()
  const [keyword] = useDebouncedValue(search.trim(), { wait: 250 })
  const users = useQuery(
    orpc.users.list.queryOptions({
      input: { page: 1, pageSize: 20, keyword: keyword || undefined },
    }),
  )
  const options = (users.data?.items ?? []).map((user) => ({
    value: user.id,
    label: m.users_diagnose_account({ name: displayUserName(user), username: user.username }),
    description: displayUserDepartment(user) ?? undefined,
  }))

  return (
    <div className="space-y-4 text-sm">
      <div className="space-y-1.5">
        <p className="font-medium">{m.users_diagnose_target()}</p>
        <Combobox
          searchable
          aria-label={m.users_diagnose_target()}
          placeholder={m.users_search_placeholder()}
          options={options}
          value={target?.value ?? ''}
          fallbackLabel={target?.label}
          onValueChange={(value) => setTarget(options.find((item) => item.value === value))}
          onSearchChange={setSearch}
          loading={users.isFetching}
        />
        {users.isError && (
          <Button variant="outline" size="sm" onClick={() => void users.refetch()}>
            {m.common_retry()}
          </Button>
        )}
      </div>
      <div className="space-y-1.5">
        <p className="font-medium">{m.users_diagnose_operation()}</p>
        <Combobox
          aria-label={m.users_diagnose_operation()}
          value={operation}
          className="w-full"
          options={Object.entries(operations).map(([value, label]) => ({ value, label: label() }))}
          onValueChange={(value) =>
            setOperation(DiagnoseAccessInputSchema.shape.operation.parse(value))
          }
        />
        <p className="text-muted-foreground text-xs">{m.users_diagnose_hint()}</p>
      </div>
      {target && (
        <Decision
          id={user.id}
          targetUserId={target.value}
          operation={operation}
          memberships={user.memberships}
        />
      )}
    </div>
  )
}

function Decision({ memberships, ...input }: DiagnoseAccessInput & Pick<AdminUser, 'memberships'>) {
  const query = useQuery({
    ...orpc.users.diagnoseAccess.queryOptions({ input }),
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
    retry: false,
  })
  if (query.isFetching) {
    return <p role="status">{m.users_diagnose_loading()}</p>
  }
  if (query.isError || !query.data) {
    return (
      <div role="alert" className="space-y-2">
        <p>{m.users_diagnose_failed()}</p>
        <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
          {m.common_retry()}
        </Button>
      </div>
    )
  }
  const { allowed, reason, sources, isSuperAdmin } = query.data
  return (
    <section aria-live="polite" className="space-y-3 border-t pt-4">
      <div className="flex items-center gap-2">
        <StatusBadge tone={allowed ? 'success' : 'danger'}>
          {allowed ? m.users_diagnose_yes() : m.users_diagnose_no()}
        </StatusBadge>
        {isSuperAdmin && <span>{m.users_badge_super_admin()}</span>}
        <Button
          size="sm"
          variant="outline"
          className="ms-auto"
          onClick={() => void query.refetch()}
        >
          {m.users_diagnose_refresh()}
        </Button>
      </div>
      <p>{reasons[reason]()}</p>
      {sources.length > 0 && (
        <>
          <h3 className="font-medium">{m.users_diagnose_sources()}</h3>
          <ul className="divide-y rounded-lg border px-3">
            {sources.map((item) => (
              <li
                className="flex items-center justify-between gap-2 py-3"
                key={JSON.stringify([item.roleCode, item.departmentId, item.source, item.sourceId])}
              >
                <div className="min-w-0 space-y-1 text-xs">
                  <code className="wrap-anywhere">
                    {item.roleCode} · {item.permission}
                  </code>
                  <p className="text-muted-foreground">
                    {item.overridden ? m.users_diagnose_override() : m.users_diagnose_inherit()}
                    {' · '}
                    {DATA_SCOPE_LABELS[item.dataScope]}
                  </p>
                  <p className="text-muted-foreground wrap-anywhere">
                    {memberships
                      .filter(({ id }) => id === item.departmentId)
                      .map(displayDepartmentName)
                      .join('') || m.users_grant_global()}
                    {' · '}
                    {item.source === 'manual'
                      ? m.users_grant_manual()
                      : item.source + ' · ' + item.sourceId}
                  </p>
                </div>
                <StatusBadge tone={item.matched ? 'info' : 'neutral'}>
                  {item.matched ? m.users_diagnose_matched() : m.users_diagnose_unmatched()}
                </StatusBadge>
              </li>
            ))}
          </ul>
          {allowed && sources.filter((item) => item.matched).length > 1 && (
            <p className="text-muted-foreground text-xs">{m.users_diagnose_multiple()}</p>
          )}
        </>
      )}
    </section>
  )
}
