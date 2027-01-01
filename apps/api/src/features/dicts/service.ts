import { Effect } from 'effect'

import { AuditService } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import { cachedJson, invalidateCacheKeys } from '#shared/cache'
import { createOnce } from '#shared/creation-receipt'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import {
  buildOffsetPage,
  DictWithItemsSchema,
  isPresetDict,
  type CreateDictItemInput,
  type CreateDictTypeInput,
  type ListDictItemsInput,
  type ListDictTypesInput,
  type MoveDictItemInput,
  type UpdateDictItemInput,
  type UpdateDictTypeInput,
} from '@verluma/contract'

import { toDictItem, toDictItemAuditSnapshot, toDictType, toPublicDict } from './logic.ts'
import {
  createDictItemRepo,
  createDictTypeRepo,
  findDictCodeRepo,
  findDictItemForWriteRepo,
  findDictTypeByIdRepo,
  findDictTypeForWriteRepo,
  findPublicDictByCodeRepo,
  lockActiveDictTypeRepo,
  lockDictTypeForMoveRepo,
  moveDictItemRepo,
  listDictItemsRepo,
  listDictTypesRepo,
  softDeleteDictItemRepo,
  softDeleteDictTypeRepo,
  updateDictItemRepo,
  updateDictTypeRepo,
} from './repo.ts'

const PUBLIC_DICT_CACHE_TTL_SECONDS = 300
const PUBLIC_DICT_NULL_TTL_SECONDS = 30

function publicDictCacheKey(code: string): string {
  return `cache:dict:public:${code}`
}

export const getPublicDictByCode = Effect.fn('dicts.getPublicByCode')(function* (code: string) {
  const dict = yield* cachedJson(
    publicDictCacheKey(code),
    DictWithItemsSchema,
    { ttlSeconds: PUBLIC_DICT_CACHE_TTL_SECONDS, nullTtlSeconds: PUBLIC_DICT_NULL_TTL_SECONDS },
    findPublicDictByCodeRepo(code).pipe(
      Effect.map((found) => (found ? toPublicDict(found) : null)),
    ),
  )
  if (!dict) {
    return yield* appError('NOT_FOUND', { resource: '字典' })
  }
  return dict
})

export const listDictTypes = Effect.fn('dicts.listTypes')(function* (input: ListDictTypesInput) {
  const { rows, total } = yield* listDictTypesRepo(input)
  return buildOffsetPage({
    items: rows.map(toDictType),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const getDictTypeById = Effect.fn('dicts.getTypeById')(function* (id: string) {
  const row = yield* findDictTypeByIdRepo(id)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '字典' })
  }
  return toDictType(row)
})

export const createDictType = Effect.fn('dicts.createType')(function* (input: CreateDictTypeInput) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const created = yield* createDictTypeRepo(input, user.id)
      const dto = toDictType(created)
      yield* audit.record('dict_type', {
        action: 'dict:create',
        resourceId: dto.id,
        afterSnapshot: dto,
      })
      yield* db.onAfterCommit(invalidateCacheKeys(publicDictCacheKey(dto.code)))
      return dto
    }),
  )
})

/** 人工新增、审计和操作回执同事务提交。幂等记录只留定位信息，重放时复查实际版本。 */
export const createDictTypeOnce = Effect.fn('dicts.createTypeOnce')(function* (
  input: CreateDictTypeInput,
  operationId: string,
  runId?: string,
) {
  return yield* createOnce(
    'dict',
    operationId,
    runId,
    input,
    createDictType(input).pipe(Effect.map(({ id }) => ({ id }))),
    Effect.fnUntraced(function* (id: string, actorId: string) {
      const row = yield* findDictTypeForWriteRepo(id)
      if (
        !row ||
        row.code !== input.code ||
        row.createdBy !== actorId ||
        row.updatedBy !== actorId ||
        !row.createdAt.equals(row.updatedAt)
      ) {
        return yield* appError('CONFLICT', { resource: '字典类型' })
      }
      return toDictType(row)
    }),
  )
})

export const updateDictType = Effect.fn('dicts.updateType')(function* (input: UpdateDictTypeInput) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const before = yield* findDictTypeForWriteRepo(input.id)
      if (!before) {
        return yield* appError('NOT_FOUND', { resource: '字典' })
      }
      if (input.status === 'disabled' && isPresetDict(before.code)) {
        return yield* appError('IMMUTABLE_RESOURCE', { resource: '预置字典', operation: '停用' })
      }
      const updated = yield* updateDictTypeRepo(input, user.id)
      if (!updated) {
        return yield* appError('NOT_FOUND', { resource: '字典' })
      }
      const afterDto = toDictType(updated)
      yield* audit.record('dict_type', {
        action: 'dict:update',
        resourceId: afterDto.id,
        beforeSnapshot: toDictType(before),
        afterSnapshot: afterDto,
      })
      yield* db.onAfterCommit(invalidateCacheKeys(publicDictCacheKey(afterDto.code)))
      return afterDto
    }),
  )
})

export const removeDictType = Effect.fn('dicts.removeType')(function* (id: string) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const before = yield* findDictTypeForWriteRepo(id)
      if (!before) {
        return yield* appError('NOT_FOUND', { resource: '字典' })
      }
      if (isPresetDict(before.code)) {
        return yield* appError('IMMUTABLE_RESOURCE', { resource: '预置字典', operation: '删除' })
      }
      const deleted = yield* softDeleteDictTypeRepo(id, user.id)
      if (!deleted) {
        return yield* appError('NOT_FOUND', { resource: '字典' })
      }
      yield* audit.record('dict_type', {
        action: 'dict:delete',
        resourceId: id,
        beforeSnapshot: toDictType(before),
      })
      yield* db.onAfterCommit(invalidateCacheKeys(publicDictCacheKey(before.code)))
      return { id, deleted: true as const }
    }),
  )
})

export const listDictItems = Effect.fn('dicts.listItems')(function* (input: ListDictItemsInput) {
  const code = yield* findDictCodeRepo(input.dictTypeId)
  if (code === null) {
    return yield* appError('NOT_FOUND', { resource: '字典' })
  }
  const { rows, total } = yield* listDictItemsRepo(input)
  return buildOffsetPage({
    items: rows.map((item) => toDictItem(item, code)),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const createDictItem = Effect.fn('dicts.createItem')(function* (input: CreateDictItemInput) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const parent = yield* lockActiveDictTypeRepo(input.dictTypeId)
      if (!parent) {
        return yield* appError('NOT_FOUND', { resource: '字典' })
      }
      const created = yield* createDictItemRepo(input, user.id)
      const dto = toDictItem(created, parent.code)
      yield* audit.record('dict_item', {
        action: 'dict:item-create',
        resourceId: dto.id,
        afterSnapshot: toDictItemAuditSnapshot(dto),
      })
      yield* db.onAfterCommit(invalidateCacheKeys(publicDictCacheKey(parent.code)))
      return dto
    }),
  )
})

export const updateDictItem = Effect.fn('dicts.updateItem')(function* (input: UpdateDictItemInput) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const existing = yield* findDictItemForWriteRepo(input.id)
      if (!existing) {
        return yield* appError('NOT_FOUND', { resource: '字典项' })
      }
      if (
        isPresetDict(existing.dictCode, existing.item.value) &&
        (input.status === 'disabled' ||
          (input.value !== undefined && input.value !== existing.item.value))
      ) {
        return yield* appError('IMMUTABLE_RESOURCE', {
          resource: '预置字典项',
          operation: '停用或修改值',
        })
      }
      const updated = yield* updateDictItemRepo(input, user.id)
      if (!updated) {
        return yield* appError('NOT_FOUND', { resource: '字典项' })
      }
      const afterDto = toDictItem(updated, existing.dictCode)
      yield* audit.record('dict_item', {
        action: 'dict:item-update',
        resourceId: afterDto.id,
        beforeSnapshot: toDictItemAuditSnapshot(toDictItem(existing.item, existing.dictCode)),
        afterSnapshot: toDictItemAuditSnapshot(afterDto),
      })
      yield* db.onAfterCommit(invalidateCacheKeys(publicDictCacheKey(existing.dictCode)))
      return afterDto
    }),
  )
})

export const moveDictItem = Effect.fn('dicts.moveItem')(function* (input: MoveDictItemInput) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService
  const { dictTypeId, id } = input
  if ('targetId' in input && id === input.targetId) {
    return yield* appError('BAD_REQUEST')
  }

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const parent = yield* lockDictTypeForMoveRepo(dictTypeId)
      if (!parent) {
        return yield* appError('NOT_FOUND', { resource: '字典' })
      }
      const plan = yield* moveDictItemRepo(input, user.id)
      if (!plan) {
        return yield* appError('NOT_FOUND', { resource: '字典项' })
      }
      if (plan.fromIndex === plan.toIndex) {
        return { moved: true as const }
      }

      yield* audit.record('dict_item', {
        action: 'dict:item-move',
        resourceId: id,
        beforeSnapshot: { id, dictTypeId, sortOrder: plan.oldSortOrder, position: plan.fromIndex },
        afterSnapshot: {
          id,
          dictTypeId,
          sortOrder: plan.toIndex,
          position: plan.toIndex,
          ...('targetId' in input ? { targetId: input.targetId, placement: input.placement } : {}),
        },
      })
      yield* db.onAfterCommit(invalidateCacheKeys(publicDictCacheKey(parent.code)))
      return { moved: true as const }
    }),
  )
})

export const removeDictItem = Effect.fn('dicts.removeItem')(function* (id: string) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const existing = yield* findDictItemForWriteRepo(id)
      if (!existing) {
        return yield* appError('NOT_FOUND', { resource: '字典项' })
      }
      if (isPresetDict(existing.dictCode, existing.item.value)) {
        return yield* appError('IMMUTABLE_RESOURCE', { resource: '预置字典项', operation: '删除' })
      }
      const deleted = yield* softDeleteDictItemRepo(id, user.id)
      if (!deleted) {
        return yield* appError('NOT_FOUND', { resource: '字典项' })
      }
      yield* audit.record('dict_item', {
        action: 'dict:item-delete',
        resourceId: id,
        beforeSnapshot: toDictItemAuditSnapshot(toDictItem(existing.item, existing.dictCode)),
      })
      yield* db.onAfterCommit(invalidateCacheKeys(publicDictCacheKey(existing.dictCode)))
      return { id, deleted: true as const }
    }),
  )
})
