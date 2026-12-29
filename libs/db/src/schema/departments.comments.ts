import { DepartmentSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments, softDeleteColumnComments } from '../columns.ts'
import { departmentLeaders, departments, userDepartments, roleDepartments } from './departments.ts'

export const departmentsComments = [
  describeTable(departments, {
    table: '组织部门树表（单租户默认 + 部门数据权限底座）',
    columns: {
      ...baseColumnComments,
      ...softDeleteColumnComments,
      ...extractSchemaComments(DepartmentSchema, { omit: ['leaders'] }),
    },
  }),

  describeTable(userDepartments, {
    table: '用户当前部门任职',
    columns: {
      userId: '用户 ID',
      departmentId: '任职部门 ID',
      isPrimary: '是否为主部门，每人最多一个',
    },
  }),

  describeTable(departmentLeaders, {
    table: '部门负责人',
    columns: { departmentId: '部门 ID', userId: '负责人用户 ID' },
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
