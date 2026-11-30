import { Effect } from 'effect'

import { AuditService } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import {
  buildOffsetPage,
  type CreateDictItemInput,
  type CreateDictTypeInput,
  type ListDictItemsInput,
  type ListDictTypesInput,
  type UpdateDictItemInput,
  type UpdateDictTypeInput,
} from '@verluma/contract'

import { toDictItem, toDictItemAuditSnapshot, toDictType, toPublicDict } from './logic.ts'
import {
  createDictItemRepo,
  createDictTypeRepo,
  findDictItemByIdRepo,
  findDictTypeByIdRepo,
  findDictCodeRepo,
  findPublicDictByCodeRepo,
  lockActiveDictTypeRepo,
  listDictItemsRepo,
  listDictTypesRepo,
  softDeleteDictItemRepo,
  softDeleteDictTypeRepo,
  updateDictItemRepo,
  updateDictTypeRepo,
} from './repo.ts'

export const getPublicDictByCode = Effect.fn('dicts.getPublicByCode')(function* (code: string) {
  const found = yield* findPublicDictByCodeRepo(code)
  if (!found) {
    return yield* appError('NOT_FOUND', { resource: '字典' })
  }
  return toPublicDict(found)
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
      yield* audit.record({
        action: 'dict:create',
        resourceType: 'dict_type',
        resourceId: dto.id,
        afterSnapshot: dto,
      })
      return dto
    }),
  )
})

export const updateDictType = Effect.fn('dicts.updateType')(function* (input: UpdateDictTypeInput) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const before = yield* findDictTypeByIdRepo(input.id)
      if (!before) {
        return yield* appError('NOT_FOUND', { resource: '字典' })
      }
      const updated = yield* updateDictTypeRepo(input, user.id)
      if (!updated) {
        return yield* appError('NOT_FOUND', { resource: '字典' })
      }
      const afterDto = toDictType(updated)
      yield* audit.record({
        action: 'dict:update',
        resourceType: 'dict_type',
        resourceId: afterDto.id,
        beforeSnapshot: toDictType(before),
        afterSnapshot: afterDto,
      })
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
      const before = yield* findDictTypeByIdRepo(id)
      if (!before) {
        return yield* appError('NOT_FOUND', { resource: '字典' })
      }
      const deleted = yield* softDeleteDictTypeRepo(id, user.id)
      if (!deleted) {
        return yield* appError('NOT_FOUND', { resource: '字典' })
      }
      yield* audit.record({
        action: 'dict:delete',
        resourceType: 'dict_type',
        resourceId: id,
        beforeSnapshot: toDictType(before),
      })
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
      yield* audit.record({
        action: 'dict:item-create',
        resourceType: 'dict_item',
        resourceId: dto.id,
        afterSnapshot: toDictItemAuditSnapshot(dto),
      })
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
      const existing = yield* findDictItemByIdRepo(input.id)
      if (!existing) {
        return yield* appError('NOT_FOUND', { resource: '字典项' })
      }
      const updated = yield* updateDictItemRepo(input, user.id)
      if (!updated) {
        return yield* appError('NOT_FOUND', { resource: '字典项' })
      }
      const afterDto = toDictItem(updated, existing.dictCode)
      yield* audit.record({
        action: 'dict:item-update',
        resourceType: 'dict_item',
        resourceId: afterDto.id,
        beforeSnapshot: toDictItemAuditSnapshot(toDictItem(existing.item, existing.dictCode)),
        afterSnapshot: toDictItemAuditSnapshot(afterDto),
      })
      return afterDto
    }),
  )
})

export const removeDictItem = Effect.fn('dicts.removeItem')(function* (id: string) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const existing = yield* findDictItemByIdRepo(id)
      if (!existing) {
        return yield* appError('NOT_FOUND', { resource: '字典项' })
      }
      const deleted = yield* softDeleteDictItemRepo(id, user.id)
      if (!deleted) {
        return yield* appError('NOT_FOUND', { resource: '字典项' })
      }
      yield* audit.record({
        action: 'dict:item-delete',
        resourceType: 'dict_item',
        resourceId: id,
        beforeSnapshot: toDictItemAuditSnapshot(toDictItem(existing.item, existing.dictCode)),
      })
      return { id, deleted: true as const }
    }),
  )
})
