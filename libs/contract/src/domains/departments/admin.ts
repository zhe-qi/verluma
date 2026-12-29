import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'
import { DeleteResultSchema } from '#core/primitives'

import {
  CreateDepartmentInputSchema,
  DepartmentIdInputSchema,
  DepartmentSchema,
  ListDepartmentLevelInputSchema,
  ListDepartmentLevelOutputSchema,
  ListDepartmentsInputSchema,
  ListDepartmentsOutputSchema,
  UpdateDepartmentInputSchema,
} from './schema.ts'

const departmentWriteErrors = pickOrpcErrors(['CONFLICT', 'UNIQUE_VIOLATION'])
const departmentRemoveErrors = pickOrpcErrors(['DEPENDENCY_IN_USE'])

export const contract = {
  list: adminProcedure('department:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/departments',
        summary: '查询组织部门列表（按物化路径与排序号有序返回）',
        tags: ['组织架构'],
      }),
    )
    .input(ListDepartmentsInputSchema)
    .output(ListDepartmentsOutputSchema),

  listLevel: adminProcedure('department:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/departments/level',
        summary: '查询顶级部门或指定部门的直属子部门',
        tags: ['组织架构'],
      }),
    )
    .input(ListDepartmentLevelInputSchema)
    .output(ListDepartmentLevelOutputSchema),

  create: audited(
    adminProcedure('department:write')
      .errors({ ...departmentWriteErrors, ...pickOrpcErrors(['UNPROCESSABLE_ENTITY']) })
      .meta(
        contractRoute({
          method: 'POST',
          path: '/departments',
          summary: '新增组织部门',
          tags: ['组织架构'],
          successStatus: 201,
        }),
      )
      .input(CreateDepartmentInputSchema)
      .output(DepartmentSchema),
  ),

  update: audited(
    adminProcedure('department:write')
      .errors({ ...departmentWriteErrors, ...departmentRemoveErrors })
      .meta(
        contractRoute({
          method: 'PATCH',
          path: '/departments/{id}',
          summary: '局部更新组织部门信息',
          tags: ['组织架构'],
        }),
      )
      .input(UpdateDepartmentInputSchema)
      .output(DepartmentSchema),
  ),

  remove: audited(
    adminProcedure('department:write')
      .errors(departmentRemoveErrors)
      .meta(
        contractRoute({
          method: 'DELETE',
          path: '/departments/{id}',
          summary: '软删除组织部门（存在子部门或成员时拒绝删除）',
          tags: ['组织架构'],
        }),
      )
      .input(DepartmentIdInputSchema)
      .output(DeleteResultSchema),
  ),
}
