import { getStoredValue } from '@/lib/storage'
import { z } from 'zod'

export const TABLE_DENSITIES = ['compact', 'standard', 'comfortable'] as const
export type TableDensity = (typeof TABLE_DENSITIES)[number]
export const DEFAULT_TABLE_DENSITY: TableDensity = 'standard'
export const DEFAULT_PIN_TABLE_ACTIONS = true

export const tableDensitySchema = z.enum(TABLE_DENSITIES)
const displayPreferencesSchema = z
  .object({
    densityOverride: tableDensitySchema.optional(),
    pinActionsOverride: z.boolean().optional(),
    density: tableDensitySchema.optional(),
    hiddenColumns: z.array(z.string()),
  })
  .transform(({ densityOverride, density, pinActionsOverride, hiddenColumns }) => ({
    // 旧版隐藏列时也会写入标准密度，该值仍视为继承默认。
    densityOverride: densityOverride ?? (density === DEFAULT_TABLE_DENSITY ? undefined : density),
    pinActionsOverride,
    hiddenColumns,
  }))
export type DisplayPreferences = z.infer<typeof displayPreferencesSchema>

export const DEFAULT_PREFERENCES: DisplayPreferences = {
  densityOverride: undefined,
  pinActionsOverride: undefined,
  hiddenColumns: [],
}

export function readTableDisplayPreferences(key: string | undefined): DisplayPreferences {
  const stored = key && getStoredValue(key)
  if (!stored) {
    return DEFAULT_PREFERENCES
  }
  try {
    const result = displayPreferencesSchema.safeParse(JSON.parse(stored))
    return result.success ? result.data : DEFAULT_PREFERENCES
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error
    }
    return DEFAULT_PREFERENCES
  }
}

const primaryColumns = {
  'ai-audit-conversations': 'title',
  'ai-audit-tools': 'toolName',
  'audit-logins': 'username',
  'audit-operations': 'createdAt',
  departments: 'name',
  dicts: 'code',
  example: 'code',
  exports: 'jobType',
  imports: 'originalFilename',
  notices: 'title',
  params: 'key',
  resources: 'originalName',
  'role-members': 'name',
  roles: 'code',
  sessions: 'userName',
  users: 'name',
  webhooks: 'eventId',
} as const
export type ListTableView = keyof typeof primaryColumns

export function tableDisplayStorageKey(userId: string | undefined, view: ListTableView) {
  return userId ? `admin.table-display.v1:${userId}:${view}` : undefined
}

export function isOptionalTableColumn(view: ListTableView, id: string): boolean {
  return Boolean(id) && id !== primaryColumns[view] && id !== 'select' && id !== 'actions'
}

export const tableDensityStyles = {
  compact: { head: 'h-8 px-3', cell: 'h-8 px-3 py-1' },
  standard: { head: undefined, cell: undefined },
  comfortable: { head: 'h-12 px-5', cell: 'h-12 px-5 py-4' },
} satisfies Record<TableDensity, { head?: string; cell?: string }>
