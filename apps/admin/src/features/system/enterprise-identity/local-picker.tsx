import { useDepartmentOptions } from '@/app/modules/departments.gen'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { orpc } from '@/lib/orpc'
import { displayDepartmentName, displayRoleName } from '@/lib/preset-labels'
import { m } from '@/paraglide/messages.js'
import { useDebouncedValue } from '@tanstack/react-pacer'
import { useQuery } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useId, useState } from 'react'

import { isDepartmentRoleAllowed } from '@verluma/contract/permissions'

export function LocalPicker({
  kind,
  value,
  onChange,
  disabled,
  clearable,
  id,
  error,
  onBlur,
}: {
  kind: 'department' | 'role' | 'account'
  value: string
  onChange: (id: string) => void
  disabled?: boolean
  clearable?: boolean
  id?: string
  error?: string
  onBlur?: () => void
}) {
  const errorId = useId()
  const [open, setOpen] = useState(false)
  const [selection, setSelection] = useState<{ value: string; label: string }>()
  const [search, setSearch] = useState('')
  const [debounced] = useDebouncedValue(search.trim(), { wait: 250 })
  const keyword = debounced || undefined
  const input = { page: 1, pageSize: 50, keyword, status: 'active' as const }
  const departments = useDepartmentOptions(keyword, open && kind === 'department', 50)
  const roles = useQuery({
    ...orpc.roles.list.queryOptions({ input }),
    enabled: open && kind === 'role',
  })
  const users = useQuery({
    ...orpc.users.list.queryOptions({ input }),
    enabled: open && kind === 'account',
  })
  // 搜索结果只有一页，已保存的映射需要独立回显，不能当作可选项重新授权。
  const resolveName = !!value && value !== selection?.value
  const directory = useDepartmentOptions(undefined, kind === 'department' && resolveName)
  const savedDepartment = directory.data?.items.find((item) => item.id === value)
  const savedRole = useQuery({
    ...orpc.roles.getById.queryOptions({ input: { id: value } }),
    enabled: kind === 'role' && resolveName,
    retry: false,
  })
  const savedAccount = useQuery({
    ...orpc.users.getById.queryOptions({ input: { id: value } }),
    enabled: kind === 'account' && resolveName,
    retry: false,
  })
  const savedLabel =
    kind === 'department'
      ? savedDepartment
        ? displayDepartmentName(savedDepartment)
        : undefined
      : kind === 'role'
        ? savedRole.data
          ? displayRoleName(savedRole.data)
          : undefined
        : savedAccount.data?.username
  const choices = {
    department: {
      title: m.enterprise_identity_local_department(),
      loading: departments.isFetching,
      options: departments.data?.items.map((item) => ({
        value: item.id,
        label: displayDepartmentName(item),
        description: item.code,
      })),
    },
    role: {
      title: m.enterprise_identity_local_role(),
      loading: roles.isFetching,
      options: roles.data?.items
        .filter(isDepartmentRoleAllowed)
        .map((item) => ({ value: item.id, label: displayRoleName(item), description: item.code })),
    },
    account: {
      title: m.enterprise_identity_user(),
      loading: users.isFetching,
      options: users.data?.items
        .filter((item) => !item.isSuperAdmin)
        .map((item) => ({
          value: item.id,
          label: item.username || item.id,
          description: item.departmentName ?? undefined,
        })),
    },
  }[kind]
  return (
    <div className="min-w-0 space-y-1">
      <div
        className="flex min-w-0 items-center gap-1"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            onBlur?.()
          }
        }}
      >
        <Combobox
          id={id}
          aria-invalid={!!error}
          aria-describedby={error ? errorId : undefined}
          aria-label={choices.title}
          placeholder={choices.title}
          className={error ? 'border-destructive w-full min-w-0' : 'w-full min-w-0'}
          searchable
          onSearchChange={setSearch}
          onOpenChange={setOpen}
          options={choices.options ?? []}
          loading={choices.loading}
          value={value}
          fallbackLabel={selection?.value === value ? selection.label : savedLabel || value}
          onValueChange={(next) => {
            setSelection(choices.options?.find((option) => option.value === next))
            onChange(next)
          }}
          disabled={disabled}
        />
        {clearable && value && (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            disabled={disabled}
            aria-label={m.enterprise_identity_clear({ target: choices.title })}
            onClick={() => onChange('')}
          >
            <X />
          </Button>
        )}
      </div>
      {kind === 'department' && resolveName && directory.data && !savedDepartment && !error && (
        <p className="text-muted-foreground text-xs">{m.enterprise_identity_local_names()}</p>
      )}
      {error && (
        <p id={errorId} className="text-destructive text-sm wrap-anywhere">
          {error}
        </p>
      )}
    </div>
  )
}
