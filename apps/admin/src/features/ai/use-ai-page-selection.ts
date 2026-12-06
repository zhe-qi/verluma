import { normalizeTabKey } from '@/lib/route-tabs'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useLocation } from '@tanstack/react-router'
import { useLayoutEffect } from 'react'

import { UuidSchema } from '@verluma/contract'

export function useAiPageSelection(pathname: string, selectedIds: readonly string[]) {
  const currentPath = useLocation({ select: (location) => normalizeTabKey(location.pathname) })
  useLayoutEffect(() => {
    if (pathname !== currentPath) {
      return
    }
    const ids = selectedIds.filter((id) => UuidSchema.safeParse(id).success).slice(0, 20)
    useAiAssistantStore.getState().updatePageSnapshot(pathname, { selectedIds: ids })
  }, [pathname, currentPath, selectedIds])
}
