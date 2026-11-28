import { DepartmentSchema, RoleSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments, softDeleteColumnComments } from '../columns.ts'
import { departments, roleDepartments, roles } from './org.ts'

export const orgComments = [
  describeTable(departments, {
    table: '组织部门树表（单租户默认 + 部门数据权限底座）',
    columns: {
      ...baseColumnComments,
      ...softDeleteColumnComments,
      ...extractSchemaComments(DepartmentSchema, { omit: ['leaderUserName'] }),
    },
  }),

  describeTable(roles, {
    table: 'RBAC 角色与数据权限配置表',
    columns: {
      ...baseColumnComments,
      ...softDeleteColumnComments,
      ...extractSchemaComments(RoleSchema, { omit: ['customDepartmentIds'] }),
    },
  }),

  describeTable(roleDepartments, {
    table: '角色自定义数据范围（dataScope=CUSTOM）关联部门表',
    columns: {
      roleId: '角色 ID',
      departmentId: '关联部门 ID',
      createdAt: baseColumnComments.createdAt,
    },
  }),
] as const
