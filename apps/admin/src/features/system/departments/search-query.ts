import { orpc } from '@/lib/orpc'

import type { ListDepartmentsInput } from '@verluma/contract'

export function departmentSearchOptions(searchKeyword: string) {
  return orpc.departments.list.infiniteOptions({
    input: (cursor: ListDepartmentsInput['cursor'] | null) => ({
      keyword: searchKeyword,
      limit: 50,
      cursor: cursor ?? undefined,
    }),
    initialPageParam: null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  })
}
