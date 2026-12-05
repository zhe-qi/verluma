import { evaluateUserPermission } from '@/components/can'
import { useSearch, type PageCommandGroup } from '@/context/search-provider'
import { displayDictName } from '@/lib/preset-labels'
import { type AdminRow } from '@/lib/table'
import { m } from '@/paraglide/messages.js'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { ListTree, Pencil, Plus } from 'lucide-react'
import { useEffectEvent, useId, useLayoutEffect, useState } from 'react'

import { type DictType } from '@verluma/contract'

interface DictTypeKeyboardOptions {
  readonly dicts: readonly DictType[]
  readonly rowsReady: boolean
  readonly blocked: boolean
  readonly onCreate: () => void
  readonly onOpenItems: (dict: DictType) => void
  readonly onEdit: (dict: DictType) => void
}

const editableOrPopup =
  'input, textarea, select, [role="textbox"], [role="searchbox"], [role="combobox"], [role="menu"], [role="listbox"]'

export function useDictTypeKeyboard({
  dicts,
  rowsReady,
  blocked,
  onCreate,
  onOpenItems,
  onEdit,
}: DictTypeKeyboardOptions) {
  const { open: commandMenuOpen, setPageCommands } = useSearch()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const rowIdPrefix = useId()
  const user = useAuthStore((state) => state.auth.user)
  const canRead = !user?.mustChangePassword && evaluateUserPermission(user, 'dict:read')
  const canWrite = canRead && evaluateUserPermission(user, 'dict:write')
  const selectedDict = rowsReady ? dicts.find((dict) => dict.id === selectedId) : undefined

  const groupLabel = m.dicts_keyboard_group()
  const createLabel = m.dicts_keyboard_create()
  const selectedName = selectedDict && displayDictName(selectedDict)
  const selectedCode = selectedDict?.code

  const runCommand = useEffectEvent((action: 'create' | 'items' | 'edit') => {
    if (blocked || !canRead || isSigningOut()) {
      return
    }
    if (action === 'create' && canWrite) {
      onCreate()
    } else if (action === 'items' && selectedDict) {
      onOpenItems(selectedDict)
    } else if (action === 'edit' && canWrite && selectedDict) {
      onEdit(selectedDict)
    }
  })

  // Activity 隐藏标签时清理注册，避免命令出现在其他页面。
  useLayoutEffect(() => {
    if (blocked || !canRead) {
      return
    }
    const commands: PageCommandGroup['commands'][number][] = []
    if (canWrite) {
      commands.push({
        id: 'dicts.create',
        label: createLabel,
        icon: Plus,
        shortcut: 'C',
        run: () => runCommand('create'),
      })
    }
    if (selectedName !== undefined && selectedCode !== undefined) {
      commands.push({
        id: 'dicts.items',
        label: m.dicts_keyboard_open_items({ name: selectedName }),
        icon: ListTree,
        shortcut: 'Enter',
        keywords: [selectedCode],
        run: () => runCommand('items'),
      })
      if (canWrite) {
        commands.push({
          id: 'dicts.edit',
          label: m.dicts_keyboard_edit({ name: selectedName }),
          icon: Pencil,
          keywords: [selectedCode],
          run: () => runCommand('edit'),
        })
      }
    }
    if (commands.length > 0) {
      setPageCommands({ label: groupLabel, commands })
      return () => setPageCommands(null)
    }
  }, [
    blocked,
    canRead,
    canWrite,
    createLabel,
    groupLabel,
    selectedCode,
    selectedName,
    setPageCommands,
  ])

  function rowElementId(dictId: string) {
    return `${rowIdPrefix}-dict-${dictId}`
  }

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const key = event.key.toLowerCase()
    if (key !== 'c' && key !== 'j' && key !== 'k' && key !== 'enter') {
      return
    }
    if (
      blocked ||
      commandMenuOpen ||
      !canRead ||
      isSigningOut() ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      document.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open]')
    ) {
      return
    }
    const target = event.target
    if (
      target instanceof Element &&
      (target.closest(editableOrPopup) ||
        (target instanceof HTMLElement && target.isContentEditable))
    ) {
      return
    }
    if (key === 'c') {
      if (canWrite && !event.repeat) {
        event.preventDefault()
        onCreate()
      }
      return
    }
    if (key === 'enter') {
      if (
        selectedDict &&
        !event.repeat &&
        (target === document.body ||
          target === document.getElementById(rowElementId(selectedDict.id)))
      ) {
        event.preventDefault()
        onOpenItems(selectedDict)
      }
      return
    }
    if (!rowsReady || dicts.length === 0) {
      return
    }
    const currentIndex = dicts.findIndex((dict) => dict.id === selectedDict?.id)
    const nextIndex =
      currentIndex < 0
        ? key === 'j'
          ? 0
          : dicts.length - 1
        : Math.max(0, Math.min(dicts.length - 1, currentIndex + (key === 'j' ? 1 : -1)))
    const next = dicts.at(nextIndex)
    const row = next && document.getElementById(rowElementId(next.id))
    if (next && row) {
      event.preventDefault()
      setSelectedId(next.id)
      row.focus({ preventScroll: true })
      row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  })

  useLayoutEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => onKeyDown(event)
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [])

  return {
    clearSelection: () => setSelectedId(null),
    getRowProps: (row: AdminRow<DictType>) => {
      const id = row.original.id
      const selected = id === selectedDict?.id
      return {
        id: rowElementId(id),
        tabIndex: canRead && rowsReady ? -1 : undefined,
        'aria-current': selected || undefined,
        'data-state': selected ? ('selected' as const) : undefined,
        className:
          'scroll-mt-10 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        onFocus: (event: React.FocusEvent<HTMLTableRowElement>) => {
          if (event.target === event.currentTarget && rowsReady && canRead) {
            setSelectedId(id)
          }
        },
      }
    },
  }
}
