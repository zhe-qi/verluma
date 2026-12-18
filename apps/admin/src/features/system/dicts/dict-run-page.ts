import type { DictType } from '@verluma/contract'

export interface DictRunPage {
  readonly blocked: boolean
  readonly onOpen: (dict: DictType) => void
  readonly onDraft: (draft: Pick<DictType, 'code' | 'name'>) => boolean
}
