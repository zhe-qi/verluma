import { orpc } from '@/lib/orpc'
import { keepPreviousData, useQuery } from '@tanstack/react-query'

export const installed: boolean = true

export function useDepartmentOptions(keyword: string | undefined, enabled = true, limit?: number) {
  return useQuery({
    ...orpc.departments.list.queryOptions({ input: { status: 'active', keyword, limit } }),
    enabled,
    placeholderData: keepPreviousData,
  })
}
