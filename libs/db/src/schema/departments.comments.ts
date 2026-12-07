import { DepartmentSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments, softDeleteColumnComments } from '../columns.ts'
import { departments, userDepartments, roleDepartments } from './departments.ts'

export const departmentsComments = [
  describeTable(departments, {
    table: '组织部门树表（单租户默认 + 部门数据权限底座）',
    columns: {
      ...baseColumnComments,
      ...softDeleteColumnComments,
      ...extractSchemaComments(DepartmentSchema, { omit: ['leaderUserName'] }),
    },
  }),

  describeTable(userDepartments, {
    table: '用户当前部门归属',
    columns: { userId: '用户 ID，每人至多一个部门', departmentId: '所属部门 ID' },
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
