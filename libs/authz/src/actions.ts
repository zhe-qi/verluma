import type * as cedar from '@cedar-policy/cedar-wasm/nodejs'

import {
  ACTIONS,
  ALL_PERMISSIONS,
  isPermission,
  type ActionMetadata,
  type Permission,
} from '@verluma/contract/permissions'

export const CEDAR_NAMESPACE = 'Verluma' as const

export { ACTIONS, ALL_PERMISSIONS, isPermission, type ActionMetadata, type Permission }

export type CedarSchemaJson = cedar.SchemaJson<string>

/**
 * 从 `ACTIONS` 单一真理源确定性生成标准 Cedar Schema JSON（用于生成与校验 `cedar.schema.json`）。
 */
export function buildCedarSchemaJson(): CedarSchemaJson {
  const actions: Record<string, cedar.ActionType<string>> = {}

  for (const permission of ALL_PERMISSIONS) {
    actions[permission] = {
      appliesTo: {
        principalTypes: ['User'],
        resourceTypes: ['Resource'],
        context: {
          type: 'Record',
          attributes: {
            actionKey: { type: 'String' },
            principalId: { type: 'String' },
          },
        },
      },
    }
  }

  return {
    [CEDAR_NAMESPACE]: {
      entityTypes: {
        Role: {
          shape: {
            type: 'Record',
            attributes: {
              code: { type: 'String' },
              permissions: {
                type: 'Set',
                element: { type: 'String' },
              },
            },
          },
        },
        User: {
          memberOfTypes: ['Role'],
          shape: {
            type: 'Record',
            attributes: {
              isSuperAdmin: { type: 'Boolean' },
              isDisabled: { type: 'Boolean' },
              departmentId: { type: 'String' },
              dataScope: { type: 'String' },
              visibleDepartmentIds: {
                type: 'Set',
                element: { type: 'String' },
              },
              permissions: {
                type: 'Set',
                element: { type: 'String' },
              },
            },
          },
        },
        Resource: {
          shape: {
            type: 'Record',
            attributes: {
              resourceType: { type: 'String' },
              ownerId: { type: 'String' },
              departmentId: { type: 'String' },
            },
          },
        },
      },
      actions,
    },
  }
}
