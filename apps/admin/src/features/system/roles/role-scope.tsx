import {
  installed as departmentsInstalled,
  useDepartmentOptions,
} from '@/app/modules/departments.gen'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Combobox } from '@/components/ui/combobox'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { DATA_SCOPE_LABELS } from '@/lib/data-scope'
import { updateSelectedIds } from '@/lib/selected-ids'
import { EMPTY_ARRAY } from '@/lib/stable-empty'
import { m } from '@/paraglide/messages.js'
import { ChevronDown } from 'lucide-react'
import { useState } from 'react'

import {
  DataScopeTypeSchema,
  type DataScopeType,
  type Permission,
  type Role,
  type RoleScopeOverride,
} from '@verluma/contract'

import { DepartmentScopePicker } from './department-scope-picker'

export function availableScope(scope: DataScopeType) {
  return departmentsInstalled || scope === 'ALL' ? scope : 'SELF_ONLY'
}

export const scopeOptions = DataScopeTypeSchema.options
  .filter((value) => availableScope(value) === value)
  .map((value) => ({ value, label: DATA_SCOPE_LABELS[value] }))

function scopeLabel({
  dataScope,
  customDepartmentIds,
}: Pick<Role, 'dataScope' | 'customDepartmentIds'>) {
  const scope = availableScope(dataScope)
  return scope === 'CUSTOM'
    ? m.roles_custom_dept_count({ count: customDepartmentIds.length })
    : DATA_SCOPE_LABELS[scope]
}

export function RoleScopeSummary({ role }: { readonly role: Role }) {
  return (
    <div className="flex flex-wrap items-center justify-center gap-1">
      <Badge variant="outline">{scopeLabel(role)}</Badge>
      {role.scopeOverrides.length > 0 && (
        <Popover>
          <PopoverTrigger
            render={<Button type="button" variant="secondary" size="xs" />}
            onClick={(event) => event.stopPropagation()}
          >
            {m.roles_override_count({ count: role.scopeOverrides.length })}
            <ChevronDown />
          </PopoverTrigger>
          <PopoverContent
            className="max-h-64 overflow-y-auto"
            onClick={(event) => event.stopPropagation()}
          >
            {role.scopeOverrides.map((item) => (
              <div key={item.permission} className="flex justify-between gap-2 text-xs">
                <code className="wrap-anywhere">{item.permission}</code>
                <span className="shrink-0">{scopeLabel(item)}</span>
              </div>
            ))}
          </PopoverContent>
        </Popover>
      )}
    </div>
  )
}

interface ScopeOverridesProps {
  readonly permissions: readonly { key: Permission; label: string }[]
  readonly dataScope: DataScopeType
  readonly overrides: readonly RoleScopeOverride[]
  readonly onChange: (next: RoleScopeOverride[]) => void
  readonly canReadDepartments: boolean
  readonly disabled: boolean
}

export function ScopeOverrides({
  permissions,
  dataScope,
  overrides,
  onChange,
  canReadDepartments,
  disabled,
}: ScopeOverridesProps) {
  function setOverride(permission: Permission, next?: RoleScopeOverride) {
    const remaining = overrides.filter((item) => item.permission !== permission)
    onChange(next ? [...remaining, next] : remaining)
  }

  const inherit = {
    value: 'inherit',
    label: m.roles_inherit_scope({ scope: DATA_SCOPE_LABELS[dataScope] }),
  }
  return (
    <Collapsible className="rounded-md border">
      <CollapsibleTrigger className="hover:bg-muted/50 flex w-full items-center gap-2 rounded-md p-3 text-sm font-medium">
        {m.roles_scope_overrides()}
        <span className="text-muted-foreground ms-auto text-xs tabular-nums">
          {m.roles_override_count({ count: overrides.length })}
        </span>
        <ChevronDown aria-hidden className="size-4 in-data-open:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 px-3 pb-3">
        <p className="text-muted-foreground text-xs">{m.roles_override_hint()}</p>
        {permissions.length === 0 && (
          <p className="text-muted-foreground text-sm">{m.roles_override_empty()}</p>
        )}
        {permissions.map(({ key, label }) => {
          const override = overrides.find((item) => item.permission === key)
          return (
            <div key={key} className="space-y-2 border-t pt-2">
              <div className="grid items-center gap-2 sm:grid-cols-2">
                <div className="text-xs">
                  <p>{label}</p>
                  <code className="text-muted-foreground wrap-anywhere">{key}</code>
                </div>
                <Combobox
                  aria-label={m.roles_override_for({ key })}
                  disabled={disabled}
                  value={override?.dataScope ?? 'inherit'}
                  options={[
                    inherit,
                    ...scopeOptions.filter(
                      ({ value }) =>
                        value !== 'CUSTOM' ||
                        canReadDepartments ||
                        override?.dataScope === 'CUSTOM',
                    ),
                  ]}
                  onValueChange={(value) =>
                    setOverride(
                      key,
                      value === 'inherit'
                        ? undefined
                        : {
                            permission: key,
                            dataScope: DataScopeTypeSchema.parse(value),
                            customDepartmentIds:
                              value === 'CUSTOM' ? (override?.customDepartmentIds ?? []) : [],
                          },
                    )
                  }
                  size="sm"
                  className="w-full"
                />
              </div>
              {override?.dataScope === 'CUSTOM' &&
                (canReadDepartments ? (
                  <OverrideDepartments
                    disabled={disabled}
                    selectedIds={override.customDepartmentIds}
                    onChange={(customDepartmentIds) =>
                      setOverride(key, { ...override, customDepartmentIds })
                    }
                  />
                ) : (
                  <p className="text-muted-foreground text-xs">
                    {m.roles_no_department_permission()}
                  </p>
                ))}
            </div>
          )
        })}
      </CollapsibleContent>
    </Collapsible>
  )
}

function OverrideDepartments({
  disabled,
  selectedIds,
  onChange,
}: {
  readonly disabled: boolean
  readonly selectedIds: readonly string[]
  readonly onChange: (ids: string[]) => void
}) {
  const [search, setSearch] = useState('')
  const query = useDepartmentOptions(search.trim() || undefined)
  return (
    <DepartmentScopePicker
      departments={query.data?.items ?? EMPTY_ARRAY}
      disabled={disabled}
      searchValue={search}
      onSearchChange={setSearch}
      loading={query.isFetching}
      selectedIds={selectedIds}
      onToggle={(id, checked) => onChange(updateSelectedIds(selectedIds, [id], checked))}
    />
  )
}
