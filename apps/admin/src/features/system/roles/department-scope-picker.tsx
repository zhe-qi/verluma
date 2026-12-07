import { TableSearchInput } from '@/components/table-search-input'
import { Checkbox } from '@/components/ui/checkbox'
import { displayDepartmentName } from '@/lib/preset-labels'
import { m } from '@/paraglide/messages.js'

type DepartmentOption = { id: string; name: string; code: string; ancestors: string }

interface DepartmentScopePickerProps {
  readonly departments: readonly DepartmentOption[]
  readonly selectedIds: readonly string[]
  readonly onToggle: (departmentId: string, checked: boolean) => void
  readonly disabled?: boolean
  /** 搜索词变化回调；传入后启用服务端搜索，由调用方异步返回新的 `departments`。 */
  readonly searchValue?: string
  readonly onSearchChange?: (value: string) => void
  readonly loading?: boolean
}

/** 依据物化祖先路径推导层级深度，仅用于列表缩进展示。 */
function getDepartmentDepth(ancestors: string): number {
  if (ancestors === '/' || ancestors.trim().length === 0) {
    return 0
  }
  return ancestors.split('/').filter(Boolean).length
}

/**
 * 自定义数据权限部门多选：按部门树层级缩进渲染可滚动复选列表，
 * 供角色表单与公告定向选择部门集合；传入 `onSearchChange` 时改为服务端搜索。
 */
export function DepartmentScopePicker({
  departments,
  selectedIds,
  onToggle,
  disabled = false,
  searchValue = '',
  onSearchChange,
  loading = false,
}: DepartmentScopePickerProps) {
  const emptyText = loading
    ? m.roles_scope_loading()
    : searchValue
      ? m.roles_scope_empty()
      : m.roles_scope_none()

  return (
    <div className="space-y-2">
      {onSearchChange ? (
        <TableSearchInput
          value={searchValue}
          onChange={onSearchChange}
          placeholder={m.roles_scope_search()}
          className="sm:w-full"
        />
      ) : null}
      <div className="text-muted-foreground flex items-center justify-between text-xs">
        <span>
          {m.roles_scope_selected({ count: selectedIds.length })}
          {searchValue ? m.roles_scope_search_hint() : ''}
        </span>
        {loading ? <span>{m.roles_scope_searching()}</span> : null}
      </div>
      <div className="border-border max-h-60 overflow-y-auto rounded-md border p-1.5">
        {departments.length === 0 ? (
          <p className="text-muted-foreground p-3 text-center text-xs">{emptyText}</p>
        ) : (
          departments.map((department) => {
            const depth = getDepartmentDepth(department.ancestors)
            const checked = selectedIds.includes(department.id)
            return (
              <label
                key={department.id}
                style={{ paddingLeft: `${depth * 18 + 6}px` }}
                className="hover:bg-muted/50 flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs"
              >
                <Checkbox
                  checked={checked}
                  disabled={disabled}
                  onCheckedChange={(value) => onToggle(department.id, Boolean(value))}
                />
                <span className="font-medium">{displayDepartmentName(department)}</span>
                <code className="text-muted-foreground font-mono text-[0.6875rem]">
                  {department.code}
                </code>
              </label>
            )
          })
        )}
      </div>
    </div>
  )
}
