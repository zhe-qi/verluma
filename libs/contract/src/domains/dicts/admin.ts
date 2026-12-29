import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'
import { DeleteResultSchema } from '#core/primitives'

import {
  CreateDictItemInputSchema,
  CreateDictTypeInputSchema,
  DictItemSchema,
  DictTypeIdInputSchema,
  DictTypeSchema,
  ListDictItemsInputSchema,
  ListDictItemsOutputSchema,
  ListDictTypesInputSchema,
  ListDictTypesOutputSchema,
  MoveDictItemInputSchema,
  MoveDictItemOutputSchema,
  UpdateDictItemInputSchema,
  UpdateDictTypeInputSchema,
} from './schema.ts'

const dictWriteErrors = pickOrpcErrors(['CONFLICT', 'UNIQUE_VIOLATION'])
const dictUpdateErrors = { ...dictWriteErrors, ...pickOrpcErrors(['IMMUTABLE_RESOURCE']) }
const dictRemoveErrors = pickOrpcErrors(['DEPENDENCY_IN_USE', 'IMMUTABLE_RESOURCE'])

export const contract = {
  list: adminProcedure('dict:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dicts',
        summary: '分页查询字典类型列表',
        tags: ['字典管理'],
      }),
    )
    .input(ListDictTypesInputSchema)
    .output(ListDictTypesOutputSchema),

  getById: adminProcedure('dict:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dicts/{id}',
        summary: '按 ID 获取字典类型详情',
        tags: ['字典管理'],
      }),
    )
    .input(DictTypeIdInputSchema)
    .output(DictTypeSchema),

  create: audited(
    adminProcedure('dict:write')
      .errors(dictWriteErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/dicts',
          summary: '新增字典类型',
          tags: ['字典管理'],
          successStatus: 201,
        }),
      )
      .input(CreateDictTypeInputSchema)
      .output(DictTypeSchema),
    { resource: 'dict_type' },
  ),

  update: audited(
    adminProcedure('dict:write')
      .errors(dictUpdateErrors)
      .meta(
        contractRoute({
          method: 'PATCH',
          path: '/dicts/{id}',
          summary: '局部更新字典类型',
          tags: ['字典管理'],
        }),
      )
      .input(UpdateDictTypeInputSchema)
      .output(DictTypeSchema),
    { resource: 'dict_type' },
  ),

  remove: audited(
    adminProcedure('dict:write')
      .errors(dictRemoveErrors)
      .meta(
        contractRoute({
          method: 'DELETE',
          path: '/dicts/{id}',
          summary: '删除字典类型',
          tags: ['字典管理'],
        }),
      )
      .input(DictTypeIdInputSchema)
      .output(DeleteResultSchema),
    { resource: 'dict_type' },
  ),

  listItems: adminProcedure('dict:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/dicts/{dictTypeId}/items',
        summary: '分页查询指定字典类型下的字典项',
        tags: ['字典管理'],
      }),
    )
    .input(ListDictItemsInputSchema)
    .output(ListDictItemsOutputSchema),

  createItem: audited(
    adminProcedure('dict:write')
      .errors(dictWriteErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/dicts/{dictTypeId}/items',
          summary: '新增字典项',
          tags: ['字典管理'],
          successStatus: 201,
        }),
      )
      .input(CreateDictItemInputSchema)
      .output(DictItemSchema),
    { resource: 'dict_item' },
  ),

  updateItem: audited(
    adminProcedure('dict:write')
      .errors(dictUpdateErrors)
      .meta(
        contractRoute({
          method: 'PATCH',
          path: '/dicts/items/{id}',
          summary: '局部更新字典项',
          tags: ['字典管理'],
        }),
      )
      .input(UpdateDictItemInputSchema)
      .output(DictItemSchema),
    { resource: 'dict_item' },
  ),

  moveItem: audited(
    adminProcedure('dict:write')
      .errors(pickOrpcErrors(['OPTIMISTIC_LOCK_CONFLICT']))
      .meta(
        contractRoute({
          method: 'POST',
          path: '/dicts/{dictTypeId}/items/{id}/move',
          summary: '将字典项移到指定位置或参照项之前、之后',
          tags: ['字典管理'],
        }),
      )
      .input(MoveDictItemInputSchema)
      .output(MoveDictItemOutputSchema),
    { resource: 'dict_item' },
  ),

  removeItem: audited(
    adminProcedure('dict:write')
      .errors(dictRemoveErrors)
      .meta(
        contractRoute({
          method: 'DELETE',
          path: '/dicts/items/{id}',
          summary: '删除字典项',
          tags: ['字典管理'],
        }),
      )
      .input(DictTypeIdInputSchema)
      .output(DeleteResultSchema),
    { resource: 'dict_item' },
  ),
}
