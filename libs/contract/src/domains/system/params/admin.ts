import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'
import { DeleteResultSchema } from '#core/primitives'

import {
  CreateParamInputSchema,
  ListParamsCursorInputSchema,
  ListParamsCursorOutputSchema,
  ListParamsInputSchema,
  ListParamsOutputSchema,
  ParamIdInputSchema,
  ParamKeyInputSchema,
  ParamSchema,
  UpdateParamInputSchema,
} from './schema.ts'

const paramCreateErrors = pickOrpcErrors([
  'CONFLICT',
  'UNIQUE_VIOLATION',
  'INVALID_PARAM_VALUE',
  'UNPROCESSABLE_ENTITY',
])

/** 修改已有参数时除值类型/唯一键校验外，还可能命中「只读不变量」冲突 */
const paramUpdateErrors = pickOrpcErrors([
  'CONFLICT',
  'UNIQUE_VIOLATION',
  'INVALID_PARAM_VALUE',
  'UNPROCESSABLE_ENTITY',
  'IMMUTABLE_RESOURCE',
])

const paramRemoveErrors = pickOrpcErrors(['IMMUTABLE_RESOURCE'])

export const adminParamsContract = {
  list: adminProcedure('param:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/params',
        summary: '按 Offset 分页查询系统参数列表',
        tags: ['系统参数'],
      }),
    )
    .input(ListParamsInputSchema)
    .output(ListParamsOutputSchema),

  listCursor: adminProcedure('param:read')
    .errors(pickOrpcErrors(['INVALID_CURSOR']))
    .meta(
      contractRoute({
        method: 'GET',
        path: '/params/cursor',
        summary: '按游标分页查询系统参数列表',
        tags: ['系统参数'],
      }),
    )
    .input(ListParamsCursorInputSchema)
    .output(ListParamsCursorOutputSchema),

  getByKey: adminProcedure('param:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/params/{key}',
        summary: '按参数键获取系统参数详情',
        tags: ['系统参数'],
      }),
    )
    .input(ParamKeyInputSchema)
    .output(ParamSchema),

  create: audited(
    adminProcedure('param:write')
      .errors(paramCreateErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/params',
          summary: '新增系统参数',
          tags: ['系统参数'],
          successStatus: 201,
        }),
      )
      .input(CreateParamInputSchema)
      .output(ParamSchema),
  ),

  update: audited(
    adminProcedure('param:write')
      .errors(paramUpdateErrors)
      .meta(
        contractRoute({
          method: 'PATCH',
          path: '/params/{id}',
          summary: '局部更新系统参数',
          tags: ['系统参数'],
        }),
      )
      .input(UpdateParamInputSchema)
      .output(ParamSchema),
  ),

  remove: audited(
    adminProcedure('param:write')
      .errors(paramRemoveErrors)
      .meta(
        contractRoute({
          method: 'DELETE',
          path: '/params/{id}',
          summary: '删除系统参数',
          tags: ['系统参数'],
        }),
      )
      .input(ParamIdInputSchema)
      .output(DeleteResultSchema),
  ),
}
