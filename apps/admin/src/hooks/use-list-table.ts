import { useLayout } from '@/context/layout-provider'
import { removeStoredValue, setStoredValue } from '@/lib/storage'
import { adminTableFeatures, useTable } from '@/lib/table'
import {
  DEFAULT_PREFERENCES,
  isOptionalTableColumn,
  readTableDisplayPreferences,
  tableDisplayStorageKey,
  type DisplayPreferences,
  type ListTableView,
  type TableDensity,
} from '@/lib/table-display'
import { useAuthStore } from '@/stores/auth-store'
import { type RowData, type TableOptions } from '@tanstack/react-table'
import { useState } from 'react'

export interface ListTableDisplay {
  readonly density: TableDensity
  readonly pinActions: boolean
  readonly columns: readonly { id: string; label: string; visible: boolean }[]
  readonly columnWidths?: Record<string, number>
  readonly setColumnWidth?: (id: string, width: number | undefined) => void
  readonly canReset: boolean
  readonly setDensity: (density: TableDensity) => void
  readonly setPinActions: (pinActions: boolean) => void
  readonly setColumnVisible: (id: string, visible: boolean) => void
  readonly reset: () => void
}

export function useListTable<TData extends RowData>(
  view: ListTableView,
  options: Omit<TableOptions<typeof adminTableFeatures, TData>, 'features'>,
  displayOverride?: {
    readonly value: DisplayPreferences
    readonly onChange: (value: DisplayPreferences) => void
  },
) {
  // 表格实例引用稳定，但列模型会随可见性状态变化。
  'use no memo'
  const { tableDensity, pinTableActions } = useLayout()
  const userId = useAuthStore((state) => state.auth.user?.id)
  const key = tableDisplayStorageKey(userId, view)
  const [stored, setStored] = useState(() => ({
    key,
    preferences: readTableDisplayPreferences(key),
  }))
  let storedPreferences = stored.preferences
  if (stored.key !== key) {
    // 会话切换时同步切到新账户的视图，避免旧设置出现在首帧。
    storedPreferences = readTableDisplayPreferences(key)
    setStored({ key, preferences: storedPreferences })
  }
  const preferences = displayOverride?.value ?? storedPreferences

  const configurableIds = new Set(
    options.columns.flatMap((column) => {
      const id = column.id ?? ('accessorKey' in column ? String(column.accessorKey) : '')
      return isOptionalTableColumn(view, id) &&
        column.enableHiding !== false &&
        typeof column.header === 'string'
        ? [id]
        : []
    }),
  )
  const hiddenColumns = preferences.hiddenColumns.filter((id) => configurableIds.has(id))
  const table = useTable({
    ...options,
    features: adminTableFeatures,
    state: {
      ...options.state,
      columnVisibility: {
        ...options.state?.columnVisibility,
        ...Object.fromEntries(hiddenColumns.map((id) => [id, false])),
      },
    },
  })

  function save(next: DisplayPreferences) {
    if (displayOverride) {
      displayOverride.onChange(next)
      return
    }
    setStored({ key, preferences: next })
    if (key) {
      if (
        next.densityOverride === undefined &&
        next.pinActionsOverride === undefined &&
        !Object.keys(next.columnWidths ?? {}).length &&
        next.hiddenColumns.length === 0
      ) {
        removeStoredValue(key)
      } else {
        setStoredValue(key, JSON.stringify(next))
      }
    }
  }

  const display: ListTableDisplay = {
    density: preferences.densityOverride ?? tableDensity,
    pinActions: preferences.pinActionsOverride ?? pinTableActions,
    columns: table.getAllLeafColumns().flatMap((column) => {
      const label = column.columnDef.header
      return configurableIds.has(column.id) && typeof label === 'string'
        ? [{ id: column.id, label, visible: column.getIsVisible() }]
        : []
    }),
    columnWidths: preferences.columnWidths,
    setColumnWidth: (id, width) => {
      const columnWidths = { ...preferences.columnWidths }
      if (width === undefined) {
        delete columnWidths[id]
      } else {
        columnWidths[id] = width
      }
      save({ ...preferences, columnWidths })
    },
    canReset:
      Object.keys(preferences.columnWidths ?? {}).length > 0 ||
      preferences.densityOverride !== undefined ||
      preferences.pinActionsOverride !== undefined ||
      hiddenColumns.length > 0,
    setDensity: (densityOverride) => save({ ...preferences, densityOverride, hiddenColumns }),
    setPinActions: (pinActionsOverride) =>
      save({ ...preferences, pinActionsOverride, hiddenColumns }),
    setColumnVisible: (id, visible) =>
      save({
        ...preferences,
        hiddenColumns: visible
          ? hiddenColumns.filter((hidden) => hidden !== id)
          : [...hiddenColumns, id],
      }),
    reset: () => save(DEFAULT_PREFERENCES),
  }
  return { table, display }
}
