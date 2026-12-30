import { normalizeTabKey } from '@/app/routing/route-tabs'
import { useLocation } from '@tanstack/react-router'

export function useAiPageKey() {
  return useLocation({ select: (location) => normalizeTabKey(location.pathname) })
}
