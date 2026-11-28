import { orpcPublic } from '@/lib/orpc'
import { displaySiteName } from '@/lib/preset-labels'
import { m } from '@/paraglide/messages.js'
import { useQuery } from '@tanstack/react-query'

export const startupConfigQuery = orpcPublic.params.startup.queryOptions({
  staleTime: 60_000,
})

export function useSiteName() {
  const { data } = useQuery(startupConfigQuery)
  return displaySiteName(data?.siteName ?? m.app_title())
}
