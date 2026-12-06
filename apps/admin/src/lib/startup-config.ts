import { orpc, orpcPublic } from '@/lib/orpc'
import { displaySiteName } from '@/lib/preset-labels'
import { m } from '@/paraglide/messages.js'
import { useQuery, type QueryClient } from '@tanstack/react-query'

import { SITE_NAME_PARAM_KEY } from '@verluma/contract'

export const startupConfigQuery = orpcPublic.params.startup.queryOptions({
  staleTime: 60_000,
})

export function invalidateSystemParams(client: QueryClient, key?: string) {
  void client.invalidateQueries({ queryKey: orpc.params.list.key() })
  if (key === undefined || key === SITE_NAME_PARAM_KEY) {
    void client.invalidateQueries({ queryKey: startupConfigQuery.queryKey })
  }
}

export function useSiteName() {
  const { data } = useQuery(startupConfigQuery)
  return displaySiteName(data?.siteName ?? m.app_title())
}
