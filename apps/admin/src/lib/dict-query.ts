import { orpc, orpcPublic } from '@/lib/orpc'
import type { QueryClient } from '@tanstack/react-query'

export function dictQueryOptions(code: string) {
  return orpcPublic.dicts.getByCode.queryOptions({ input: { code }, staleTime: 60_000 })
}

export function invalidateDictItems(client: QueryClient, dictTypeId?: string, code?: string) {
  void client.invalidateQueries({
    queryKey: orpc.dicts.listItems.key(dictTypeId ? { input: { dictTypeId } } : undefined),
  })
  void client.invalidateQueries({
    queryKey: code ? dictQueryOptions(code).queryKey : orpcPublic.dicts.getByCode.key(),
  })
}
