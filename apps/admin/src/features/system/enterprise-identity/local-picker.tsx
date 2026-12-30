import { useDepartmentOptions } from '@/app/modules/departments.gen'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { orpc } from '@/lib/orpc'
import { displayDepartmentName, displayRoleName } from '@/lib/preset-labels'
import { m } from '@/paraglide/messages.js'
import { useQuery } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useState } from 'react'

import { isDepartmentRoleAllowed } from '@verluma/contract/permissions'

export function LocalPicker({
  kind,
  value,
  onChange,
  disabled,
  clearable,
}: {
  kind: 'department' | 'role' | 'account'
  value: string
  onChange: (id: string) => void
  disabled?: boolean
  clearable?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [selection, setSelection] = useState<{ value: string; label: string }>()
  const [search, setSearch] = useState('')
  const keyword = useDebouncedValue(search.trim()) || undefined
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
    <div className="flex min-w-0 items-center gap-1">
      <Combobox
        aria-label={choices.title}
        placeholder={choices.title}
        className="w-full min-w-0"
        searchable
        onSearchChange={setSearch}
        onOpenChange={setOpen}
        options={choices.options ?? []}
        loading={choices.loading}
        value={value}
        fallbackLabel={selection?.value === value ? selection.label : value}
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
  )
}
