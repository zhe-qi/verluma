import { departmentSearchOptions } from '@/features/system/departments/search-query'
import { readListSearch, validateListSearch } from '@/lib/list-search'
import { orpc } from '@/lib/orpc'
import { requireRoutePermission } from '@/lib/route-guard'
import { type QueryClient, noop } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/system/departments')({
  validateSearch: validateListSearch,
  beforeLoad: requireRoutePermission('department:read'),
  loader: ({ context, location }) => {
    void prefetchDepartmentsPage(context.queryClient, location.search)
  },
})

function prefetchDepartmentsPage(queryClient: QueryClient, search: unknown) {
  const { keyword } = readListSearch(search)
  if (keyword) {
    return queryClient.infiniteQuery(departmentSearchOptions(keyword)).then(noop, noop)
  }
  return queryClient.query(orpc.departments.listLevel.queryOptions({ input: {} })).then(noop, noop)
}
