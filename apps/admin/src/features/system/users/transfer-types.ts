import type { ListUsersInput } from '@verluma/contract'

export interface UsersExportSelection {
  readonly filters: Pick<ListUsersInput, 'keyword' | 'status' | 'departmentId'>
  readonly departmentLabel?: string
  readonly visibleColumns: readonly string[]
}

export interface UserTransferDialogsProps {
  readonly importing: boolean
  readonly exportSelection: UsersExportSelection | null
  readonly closeImport: () => void
  readonly closeExport: () => void
}
