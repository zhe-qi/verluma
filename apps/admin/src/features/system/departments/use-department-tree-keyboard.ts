import { evaluateUserPermission } from '@/components/can'
import { useSearch } from '@/context/search-provider'
import { displayDepartmentName } from '@/lib/preset-labels'
import { type AdminRow, type AdminTable } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { GitBranchPlus, Pencil } from 'lucide-react'
import { useEffectEvent, useId, useLayoutEffect, useState, type ComponentProps } from 'react'

import { type Department } from '@verluma/contract'

interface DepartmentTreeKeyboardOptions<T extends Department> {
  readonly table: AdminTable<T>
  readonly rowsReady: boolean
  readonly blocked: boolean
  readonly onToggle: (row: AdminRow<T>) => void
  readonly onCreateChild: (parent: T) => void
  readonly onEdit: (department: T) => void
}

const openPopup =
  '[role="dialog"][data-open], [role="alertdialog"][data-open], [role="menu"][data-open], [role="listbox"][data-open], [data-slot="popover-content"][data-open]'
const interactiveCellContent =
  'button, a[href], input, textarea, select, [contenteditable], [role="button"], [role="combobox"]'

export function useDepartmentTreeKeyboard<T extends Department>({
  table,
  rowsReady,
  blocked,
  onToggle,
  onCreateChild,
  onEdit,
}: DepartmentTreeKeyboardOptions<T>) {
  // 表格实例引用不变，须在每次渲染时读取实际展开的行模型。
  'use no memo'
  const { open: commandMenuOpen, setPageCommands } = useSearch()
  const user = useAuthStore((state) => state.auth.user)
  const canRead = !user?.mustChangePassword && evaluateUserPermission(user, 'department:read')
  const canWrite = canRead && evaluateUserPermission(user, 'department:write')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const rowIdPrefix = `${useId()}-department-`
  const rows = table.getRowModel().rows
  const canSelect = rowsReady && canRead
  const selectedRow = canSelect ? rows.find((row) => row.id === selectedId) : undefined
  if (selectedId !== null && !selectedRow) {
    // 折叠或数据变化隐藏该行后，重新出现时也需要用户再次选择。
    setSelectedId(null)
  }

  const groupLabel = m.departments_keyboard_group()
  const commandId = selectedRow?.id
  const code = selectedRow?.original.code
  const name = selectedRow && displayDepartmentName(selectedRow.original)
  const createLabel = name === undefined ? undefined : m.departments_keyboard_create_child({ name })
  const editLabel = name === undefined ? undefined : m.departments_keyboard_edit({ name })

  const runCommand = useEffectEvent((id: string, action: 'create-child' | 'edit') => {
    if (!blocked && canWrite && !isSigningOut() && selectedRow?.id === id) {
      if (action === 'create-child') {
        onCreateChild(selectedRow.original)
      } else {
        onEdit(selectedRow.original)
      }
    }
  })

  // Activity 隐藏标签时清理命令，返回时按当前可见行重新注册。
  useLayoutEffect(() => {
    if (blocked || !canWrite || !commandId || code === undefined || !createLabel || !editLabel) {
      return
    }
    setPageCommands({
      label: groupLabel,
      commands: [
        {
          id: 'departments.create-child',
          label: createLabel,
          icon: GitBranchPlus,
          keywords: [code],
          run: () => runCommand(commandId, 'create-child'),
        },
        {
          id: 'departments.edit',
          label: editLabel,
          icon: Pencil,
          keywords: [code],
          run: () => runCommand(commandId, 'edit'),
        },
      ],
    })
    return () => setPageCommands(null)
  }, [blocked, canWrite, code, commandId, createLabel, editLabel, groupLabel, setPageCommands])

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const { key, target } = event
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'ArrowRight' && key !== 'ArrowLeft') {
      return
    }
    if (
      !canSelect ||
      blocked ||
      commandMenuOpen ||
      isSigningOut() ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      (target !== document.body &&
        !(target instanceof HTMLTableRowElement && target.id.startsWith(rowIdPrefix))) ||
      document.querySelector(openPopup)
    ) {
      return
    }

    const selectedIndex = selectedRow ? rows.indexOf(selectedRow) : -1
    let nextRow: AdminRow<T> | undefined
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const nextIndex =
        selectedIndex < 0
          ? key === 'ArrowDown'
            ? 0
            : rows.length - 1
          : Math.max(0, Math.min(rows.length - 1, selectedIndex + (key === 'ArrowDown' ? 1 : -1)))
      nextRow = rows.at(nextIndex)
    } else if (selectedRow) {
      event.preventDefault()
      const expanded = selectedRow.getCanExpand() && selectedRow.getIsExpanded()
      if (key === 'ArrowRight') {
        if (selectedRow.getCanExpand() && !expanded) {
          onToggle(selectedRow)
          return
        }
        const firstChild = rows.at(selectedIndex + 1)
        if (expanded && firstChild?.parentId === selectedRow.id) {
          nextRow = firstChild
        }
      } else if (expanded) {
        onToggle(selectedRow)
        return
      } else {
        nextRow = selectedRow.getParentRow()
      }
    }

    if (!nextRow) {
      return
    }
    const element = document.getElementById(`${rowIdPrefix}${nextRow.id}`)
    if (element) {
      event.preventDefault()
      setSelectedId(nextRow.id)
      element.focus({ preventScroll: true })
      element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  })

  useLayoutEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => onKeyDown(event)
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [])

  return {
    clearSelection: (id?: string) =>
      setSelectedId((current) => (id && id !== current ? current : null)),
    getRowProps: (row: AdminRow<T>): ComponentProps<'tr'> & { 'data-state'?: 'selected' } => {
      if (!canSelect) {
        return {}
      }
      const selected = row.id === selectedRow?.id
      return {
        id: `${rowIdPrefix}${row.id}`,
        tabIndex: row.id === (selectedRow ?? rows.at(0))?.id ? 0 : -1,
        'aria-current': selected || undefined,
        'data-state': selected ? 'selected' : undefined,
        className:
          'scroll-mt-10 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        onFocus: (event) => {
          if (!blocked && !commandMenuOpen && event.target === event.currentTarget) {
            setSelectedId(row.id)
          }
        },
        onClick: (event) => {
          if (
            !blocked &&
            !commandMenuOpen &&
            !event.defaultPrevented &&
            event.target instanceof Element &&
            !event.target.closest(interactiveCellContent)
          ) {
            setSelectedId(row.id)
            event.currentTarget.focus({ preventScroll: true })
          }
        },
      }
    },
  }
}
