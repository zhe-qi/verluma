import { orpcPublic } from '@/lib/orpc'
import { useQuery } from '@tanstack/react-query'

export const startupConfigQuery = orpcPublic.params.startup.queryOptions({
  staleTime: 60_000,
})

export function useSiteName() {
  const { data } = useQuery(startupConfigQuery)
  return data?.siteName ?? 'Verluma 管理控制台'
}
