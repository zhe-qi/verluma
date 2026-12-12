import { resolveTabMeta } from '@/lib/route-tabs'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { useAuthStore } from '@/stores/auth-store'
import { useTabsStore } from '@/stores/tabs-store'
import type { z } from 'zod'

import { type AiPageReadResult, type AiPageReadTargetSchema } from '@verluma/contract'

import { resolveAiNavigation } from './navigation'

export function observeAiPageTabs() {
  return useTabsStore.subscribe(({ tabs }, previous) => {
    if (tabs === previous.tabs) {
      return
    }
    const discarded = previous.tabs
      .filter(
        (old) =>
          !tabs.some((tab) => tab.key === old.key && tab.refreshVersion === old.refreshVersion),
      )
      .map((tab) => tab.key)
    if (discarded.length) {
      useAiAssistantStore.getState().forgetPageSnapshots(discarded)
    }
  })
}

export function readAiPageContext(
  target: z.output<typeof AiPageReadTargetSchema>,
  sourcePathname: string,
): AiPageReadResult {
  const pathname = target.pathname ?? sourcePathname
  const unavailable = { status: 'unavailable' } as const
  const user = useAuthStore.getState().auth.user
  const allowed = resolveAiNavigation(user, { pathname })
  const tab = useTabsStore.getState().tabs.find((entry) => entry.key === pathname)
  const page = useAiAssistantStore.getState().pageSnapshots[pathname]
  if (!allowed || !tab || tab.pendingActivation || !page) {
    return unavailable
  }
  const identity = {
    status: 'available' as const,
    pathname: allowed.pathname,
    title: resolveTabMeta(pathname).title.slice(0, 128),
  }
  if (target.field === 'filters' && page.activeFilters !== undefined) {
    return { ...identity, activeFilters: page.activeFilters }
  }
  if (target.field === 'selection' && page.selectedIds !== undefined) {
    return { ...identity, selectedIds: page.selectedIds }
  }
  return unavailable
}
