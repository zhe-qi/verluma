import { orpcPublic } from '@/lib/orpc'

export function dictQueryOptions(code: string) {
  return orpcPublic.dicts.getByCode.queryOptions({ input: { code }, staleTime: 60_000 })
}
