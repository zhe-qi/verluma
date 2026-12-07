export const installed: boolean = false

export const shells = {}

export function useDepartmentOptions(
  _keyword: string | undefined,
  _enabled = true,
  _limit?: number,
): {
  data?: { items: { id: string; name: string; code: string; ancestors: string }[] }
  isFetching: boolean
  isLoading: boolean
} {
  return { isFetching: false, isLoading: false }
}
