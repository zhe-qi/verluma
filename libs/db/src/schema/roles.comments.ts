import { RoleSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments, softDeleteColumnComments } from '../columns.ts'
import { roles } from './roles.ts'

export const rolesComments = [
  describeTable(roles, {
    table: 'RBAC 角色与数据权限配置表',
    columns: {
      ...baseColumnComments,
      ...softDeleteColumnComments,
      ...extractSchemaComments(RoleSchema, { omit: ['customDepartmentIds'] }),
    },
  }),
] as const
