import type { SelectionPage } from '@/features/system/users/selection-page'
import { normalizeTabKey } from '@/lib/route-tabs'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useLocation } from '@tanstack/react-router'
import { useLayoutEffect } from 'react'

import { AI_PAGE_SELECTION_LIMIT, UuidSchema } from '@verluma/contract'

import { useUserSelection } from './user-selection'

export function useAiPageSelection(
  pathname: string,
  selectedIds: readonly string[],
  page?: SelectionPage,
) {
  const currentPath = useLocation({ select: (location) => normalizeTabKey(location.pathname) })
  useLayoutEffect(() => {
    if (pathname !== currentPath) {
      return
    }
    const ids = new Set(
      selectedIds.filter((id) => UuidSchema.safeParse(id).success).map((id) => id.toLowerCase()),
    )
    useAiAssistantStore.getState().updatePageSnapshot(pathname, {
      selectedIds: [...ids].slice(0, AI_PAGE_SELECTION_LIMIT),
      selectedCount: ids.size,
    })
  }, [pathname, currentPath, selectedIds])
  return useUserSelection(currentPath === pathname ? page : undefined, selectedIds)
}
