import { normalizeTabKey } from '@/app/routing/route-tabs'
import type { SelectionPage } from '@/features/system/users/selection-page'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useLocation } from '@tanstack/react-router'
import { useLayoutEffect, useMemo } from 'react'

import { AI_PAGE_SELECTION_LIMIT, UuidSchema } from '@verluma/contract'

import { useUserSelection } from './user-selection'

export function useAiPageSelection(
  pathname: string,
  selectedIds: readonly string[],
  page?: SelectionPage,
) {
  const currentPath = useLocation({ select: (location) => normalizeTabKey(location.pathname) })
  // 布局副作用重放不代表重新勾选。按原始选择生成一次截断样本，保留每次实际改选的引用差异。
  const snapshot = useMemo(() => {
    const ids = new Set<string>()
    for (const value of selectedIds) {
      const id = UuidSchema.safeParse(value).data
      if (id) {
        ids.add(id)
      }
    }
    return {
      selectedIds: [...ids].slice(0, AI_PAGE_SELECTION_LIMIT),
      selectedCount: ids.size,
    }
  }, [selectedIds])
  useLayoutEffect(() => {
    if (pathname === currentPath) {
      useAiAssistantStore.getState().updatePageSnapshot(pathname, snapshot)
    }
  }, [pathname, currentPath, snapshot])
  return useUserSelection(currentPath === pathname ? page : undefined, selectedIds)
}
