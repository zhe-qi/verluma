import type { readListSearch } from '@/lib/list-search'

type Search = Pick<ReturnType<typeof readListSearch>, 'keyword' | 'status'>

export interface AiListSearchProps {
  readonly pathname: string
  readonly filters: Search
  readonly changeFilters: (patch: Partial<Search>) => void
  readonly blocked?: boolean
  readonly query?: {
    readonly data?: unknown
    readonly isError: boolean
    readonly isFetching: boolean
    readonly isPlaceholderData: boolean
    readonly isSuccess: boolean
  }
}
