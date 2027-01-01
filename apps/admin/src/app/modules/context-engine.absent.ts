import type { NavGroup } from '@/components/layout/types'
import type { ElementType } from 'react'

import type { Permission } from '@verluma/contract/permissions'

export const contextEnginePermissionMessages = {}
export const contextEngineNavGroups = (): NavGroup[] => []

export const documentReadPermissions = [] as const
export const documentLocators = (_result: unknown) => null
export function DocumentAnswer(_props: { result: unknown }) {
  return null
}
// module:ai
export function StepEvidence(_props: {
  refId: string
  refs?: readonly string[]
  readLabel: string
  onRead: () => void
}) {
  return null
}
// endmodule

export function getContextEngineTabRoute(_pathname: string):
  | {
      parentPath: string
      title: () => string
      icon: ElementType
      permission: Permission | readonly Permission[]
    }
  | undefined {
  return undefined
}
