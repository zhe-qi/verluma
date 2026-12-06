import { normalizeTabKey } from '@/lib/route-tabs'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useLocation } from '@tanstack/react-router'
import { useEffect, useEffectEvent, useLayoutEffect } from 'react'

import { AiNavigationSchema } from '@verluma/contract'

import type { AiNavigationPath } from './navigation'

export function useAiListSearch(
  pathname: AiNavigationPath,
  apply: (keyword: string | undefined, status: 'active' | 'disabled' | undefined) => void,
  filters: Readonly<Record<string, string | undefined>>,
) {
  const currentPath = useLocation({ select: (location) => normalizeTabKey(location.pathname) })
  const search = useLocation({ select: (location) => location.search })
  const applySearch = useEffectEvent(apply)
  useEffect(() => {
    if (currentPath !== pathname) {
      return
    }
    const parsed = AiNavigationSchema.shape.search.safeParse(search)
    const keyword = parsed.data?.keyword
    const status = parsed.data?.status
    if (keyword !== undefined || status !== undefined) {
      applySearch(keyword, status)
    }
  }, [currentPath, pathname, search])

  useLayoutEffect(() => {
    if (pathname !== currentPath) {
      return
    }
    const entries = Object.entries(filters).filter((entry): entry is [string, string] =>
      Boolean(entry[1]),
    )
    useAiAssistantStore.getState().updatePageSnapshot(pathname, {
      activeFilters: Object.fromEntries(entries),
    })
  }, [pathname, currentPath, filters])
}
