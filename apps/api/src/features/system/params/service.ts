import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { AuditService } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import {
  buildCursorPage,
  buildOffsetPage,
  SITE_NAME_PARAM_KEY,
  type CreateParamInput,
  type ListParamsCursorInput,
  type ListParamsInput,
  type PublicParamsInput,
  type UpdateParamInput,
} from '@verluma/contract'

import {
  isValidParamValue,
  parseParamCursor,
  parseSiteName,
  sanitizeParamSnapshot,
  toClientParam,
  toParam,
} from './logic.ts'
import {
  createParamRepo,
  deleteParamRepo,
  findParamByIdRepo,
  findParamByKeyRepo,
  listParamsCursorRepo,
  listParamsOffsetRepo,
  listPublicParamsRepo,
  updateParamRepo,
} from './repo.ts'

export const listPublicParams = Effect.fn('params.listPublic')(function* (
  input: PublicParamsInput = {},
) {
  const rows = yield* listPublicParamsRepo(input)
  if (input.limit !== undefined && rows.length > input.limit) {
    const items = rows.slice(0, input.limit).map(toClientParam)
    return { items, nextCursor: items[items.length - 1]!.key }
  }
  return { items: rows.map(toClientParam) }
})

export const getPublicStartupParams = Effect.fn('params.getPublicStartup')(function* () {
  const row = yield* findParamByKeyRepo(SITE_NAME_PARAM_KEY)
  return { siteName: row?.isPublic ? parseSiteName(row.value, row.valueType) : null }
})

export const getClientParamByKey = Effect.fn('params.getClientByKey')(function* (key: string) {
  const row = yield* findParamByKeyRepo(key)
  if (!row || !row.isPublic) {
    return yield* appError('NOT_FOUND', { resource: '系统参数' })
  }
  return toClientParam(row)
})

export const listParams = Effect.fn('params.list')(function* (input: ListParamsInput) {
  const { rows, total } = yield* listParamsOffsetRepo(input)
  return buildOffsetPage({
    items: rows.map(toParam),
    total,
    page: input.page,
    pageSize: input.pageSize,
  })
})

export const listParamsCursor = Effect.fn('params.listCursor')(function* (
  input: ListParamsCursorInput,
) {
  const decoded = yield* match(parseParamCursor(input.cursor, input.sortBy ?? 'createdAt'))
    .with({ kind: 'none' }, () => Effect.succeed(null))
    .with({ kind: 'invalid' }, () => appError('INVALID_CURSOR'))
    .with({ kind: 'decoded' }, ({ cursor }) => Effect.succeed(cursor))
    .exhaustive()

  const rows = yield* listParamsCursorRepo(input, decoded)
  return buildCursorPage(rows.map(toParam), input.limit, (lastItem) => ({
    sortByVal: input.sortBy === 'key' ? lastItem.key : lastItem.createdAt,
    id: lastItem.id,
  }))
})

export const getParamByKey = Effect.fn('params.getByKey')(function* (key: string) {
  const row = yield* findParamByKeyRepo(key)
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '系统参数' })
  }
  return toParam(row)
})

export const createParam = Effect.fn('params.create')(function* (input: CreateParamInput) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  if (!isValidParamValue(input.key, input.value, input.valueType)) {
    return yield* appError('INVALID_PARAM_VALUE', {
      key: input.key,
      valueType: input.valueType,
    })
  }

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const created = yield* createParamRepo(input, user.id)
      const dto = toParam(created)
      yield* audit.record({
        action: 'param:create',
        resourceType: 'param',
        resourceId: dto.id,
        afterSnapshot: sanitizeParamSnapshot(dto),
      })
      return dto
    }),
  )
})

export const updateParam = Effect.fn('params.update')(function* (input: UpdateParamInput) {
  const user = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const before = yield* findParamByIdRepo(input.id, true)
      if (!before) {
        return yield* appError('NOT_FOUND', { resource: '系统参数' })
      }
      const nextValue = input.value ?? before.value
      const nextValueType = input.valueType ?? before.valueType
      if (!isValidParamValue(before.key, nextValue, nextValueType)) {
        return yield* appError('INVALID_PARAM_VALUE', {
          key: before.key,
          valueType: nextValueType,
        })
      }

      const result = yield* updateParamRepo(input, user.id)
      const afterDto = yield* match(result)
        .with({ status: 'updated' }, ({ row }) => Effect.succeed(toParam(row)))
        .with({ status: 'missing' }, () => appError('NOT_FOUND', { resource: '系统参数' }))
        .with({ status: 'readonly' }, () =>
          appError('IMMUTABLE_RESOURCE', {
            resource: `系统参数 ${before.key}`,
            operation: '修改',
          }),
        )
        .exhaustive()
      yield* audit.record({
        action: 'param:update',
        resourceType: 'param',
        resourceId: afterDto.id,
        beforeSnapshot: sanitizeParamSnapshot(toParam(before)),
        afterSnapshot: sanitizeParamSnapshot(afterDto),
      })
      return afterDto
    }),
  )
})

export const removeParam = Effect.fn('params.remove')(function* (id: string) {
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const before = yield* findParamByIdRepo(id)
      if (!before) {
        return yield* appError('NOT_FOUND', { resource: '系统参数' })
      }
      const result = yield* deleteParamRepo(id)
      yield* match(result)
        .with({ status: 'deleted' }, () => Effect.void)
        .with({ status: 'missing' }, () => appError('NOT_FOUND', { resource: '系统参数' }))
        .with({ status: 'immutable' }, () =>
          appError('IMMUTABLE_RESOURCE', {
            resource: `系统参数 ${before.key}`,
            operation: '删除',
          }),
        )
        .exhaustive()
      yield* audit.record({
        action: 'param:delete',
        resourceType: 'param',
        resourceId: id,
        beforeSnapshot: sanitizeParamSnapshot(toParam(before)),
      })
      return { id, deleted: true as const }
    }),
  )
})
