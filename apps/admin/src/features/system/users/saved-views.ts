import { getStoredValue, removeStoredValue, setStoredValue } from '@/lib/storage'
import { displayPreferencesSchema } from '@/lib/table-display'
import { z } from 'zod'

import { RecordStatusSchema } from '@verluma/contract'

export const savedUsersViewNameLimit = 60

const viewSchema = z.object({
  name: z.string().trim().min(1).max(savedUsersViewNameLimit),
  status: RecordStatusSchema.optional(),
  departmentId: z.uuid().optional(),
  departmentLabel: z.string().optional(),
  display: displayPreferencesSchema,
})

const preferencesSchema = z.object({
  views: z.array(viewSchema),
  defaultName: z.string().optional(),
})

export type SavedUsersView = z.infer<typeof viewSchema>
export type SavedUsersViews = z.infer<typeof preferencesSchema>

function viewsKey(userId: string) {
  return `admin.saved-views.v1:${userId}:users`
}

export function readSavedUsersViews(userId: string): SavedUsersViews {
  try {
    const parsed = preferencesSchema.safeParse(JSON.parse(getStoredValue(viewsKey(userId)) ?? '{}'))
    return parsed.success ? parsed.data : { views: [] }
  } catch {
    return { views: [] }
  }
}

export function readDefaultSavedUsersView(userId: string | undefined) {
  if (!userId) {
    return undefined
  }
  const saved = readSavedUsersViews(userId)
  return saved.views.find((view) => view.name === saved.defaultName)
}

export function writeSavedUsersViews(userId: string, state: SavedUsersViews) {
  if (state.views.length === 0) {
    removeStoredValue(viewsKey(userId))
    return
  }
  setStoredValue(viewsKey(userId), JSON.stringify(state))
}
