import { Effect } from 'effect'
import { match } from 'ts-pattern'

import { AuditService } from '#infra/audit.layer'
import { DbService } from '#infra/db.layer'
import { cachedJson, invalidateCacheKeys, invalidateCachePrefix } from '#shared/cache'
import { appError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import {
  buildCursorPage,
  buildOffsetPage,
  ParamSchema,
  PublicParamSchema,
  PublicParamsOutputSchema,
  PublicStartupParamsSchema,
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
  lockParamByIdRepo,
  findParamByKeyRepo,
  findParamRepo,
  listParamsCursorRepo,
  listParamsOffsetRepo,
  listPublicParamsRepo,
  updateParamRepo,
} from './repo.ts'

const PARAM_CACHE_TTL_SECONDS = 300
const PARAM_NULL_TTL_SECONDS = 30
const PARAM_STARTUP_CACHE_KEY = 'cache:param:startup'
const PARAM_PUBLIC_LIST_PREFIX = 'cache:param:public-list:'

function publicParamListCacheKey(input: PublicParamsInput): string {
  return `${PARAM_PUBLIC_LIST_PREFIX}${input.limit ?? 'all'}:${input.cursor ?? ''}`
}

function publicParamCacheKey(key: string): string {
  return `cache:param:public:${key}`
}

function paramByKeyCacheKey(key: string): string {
  return `cache:param:key:${key}`
}

function invalidateParamCache(key: string) {
  return Effect.all(
    [
      invalidateCacheKeys(
        paramByKeyCacheKey(key),
        publicParamCacheKey(key),
        ...(key === SITE_NAME_PARAM_KEY ? [PARAM_STARTUP_CACHE_KEY] : []),
      ),
      invalidateCachePrefix(PARAM_PUBLIC_LIST_PREFIX),
    ],
    { discard: true },
  )
}

export const listPublicParams = Effect.fn('params.listPublic')(function* (
  input: PublicParamsInput = {},
) {
  const result = yield* cachedJson(
    publicParamListCacheKey(input),
    PublicParamsOutputSchema,
    { ttlSeconds: PARAM_CACHE_TTL_SECONDS },
    listPublicParamsRepo(input).pipe(
      Effect.map((rows) => {
        if (input.limit !== undefined && rows.length > input.limit) {
          const items = rows.slice(0, input.limit).map(toClientParam)
          return { items, nextCursor: items[items.length - 1]!.key }
        }
        return { items: rows.map(toClientParam) }
      }),
    ),
  )
  return result!
})

export const getPublicStartupParams = Effect.fn('params.getPublicStartup')(function* () {
  const result = yield* cachedJson(
    PARAM_STARTUP_CACHE_KEY,
    PublicStartupParamsSchema,
    { ttlSeconds: PARAM_CACHE_TTL_SECONDS },
    findParamByKeyRepo(SITE_NAME_PARAM_KEY).pipe(
      Effect.map((row) => ({
        siteName: row?.isPublic ? parseSiteName(row.value, row.valueType) : null,
      })),
    ),
  )
  return result!
})

export const getClientParamByKey = Effect.fn('params.getClientByKey')(function* (key: string) {
  const param = yield* cachedJson(
    publicParamCacheKey(key),
    PublicParamSchema,
    { ttlSeconds: PARAM_CACHE_TTL_SECONDS, nullTtlSeconds: PARAM_NULL_TTL_SECONDS },
    findParamByKeyRepo(key).pipe(
      Effect.map((row) => (row && row.isPublic ? toClientParam(row) : null)),
    ),
  )
  if (!param) {
    return yield* appError('NOT_FOUND', { resource: '系统参数' })
  }
  return param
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

/**
 * `fresh` 用于 AI 写提案冻结漂移基线：必须读取当前数据库行，
 * 命中读缓存会让冻结前值落后于实际数据，导致审批侧加锁核对时产生虚假冲突。
 */
export const getParam = Effect.fn('params.get')(function* (
  target: { id: string } | { key: string },
  lock = false,
  fresh = false,
) {
  if (lock || fresh || !('key' in target)) {
    const row = yield* findParamRepo(target, lock)
    if (!row) {
      return yield* appError('NOT_FOUND', { resource: '系统参数' })
    }
    return toParam(row)
  }

  const param = yield* cachedJson(
    paramByKeyCacheKey(target.key),
    ParamSchema,
    { ttlSeconds: PARAM_CACHE_TTL_SECONDS, nullTtlSeconds: PARAM_NULL_TTL_SECONDS },
    findParamRepo(target, false).pipe(Effect.map((row) => (row ? toParam(row) : null))),
  )
  if (!param) {
    return yield* appError('NOT_FOUND', { resource: '系统参数' })
  }
  return param
})

export const getParamByKey = (key: string) => getParam({ key })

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
      yield* audit.record('param', {
        action: 'param:create',
        resourceId: dto.id,
        afterSnapshot: sanitizeParamSnapshot(dto),
      })
      yield* db.onAfterCommit(invalidateParamCache(dto.key))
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
      const before = yield* lockParamByIdRepo(input.id)
      if (!before) {
        return yield* appError('NOT_FOUND', { resource: '系统参数' })
      }
      if (
        input.expectedUpdatedAt &&
        Temporal.Instant.compare(before.updatedAt, input.expectedUpdatedAt) !== 0
      ) {
        return yield* appError(
          'CONFLICT',
          { resource: '系统参数' },
          { message: '参数已发生变化，请重新加载后再修改' },
        )
      }
      const nextValue = input.value ?? before.value
      const nextValueType = input.valueType ?? before.valueType
      if (!isValidParamValue(before.key, nextValue, nextValueType)) {
        return yield* appError('INVALID_PARAM_VALUE', {
          key: before.key,
          valueType: nextValueType,
        })
      }

      if (before.isReadonly) {
        return yield* appError('IMMUTABLE_RESOURCE', {
          resource: `系统参数 ${before.key}`,
          operation: '修改',
        })
      }
      const afterDto = toParam(yield* updateParamRepo(input, user.id))
      yield* audit.record('param', {
        action: 'param:update',
        resourceId: afterDto.id,
        beforeSnapshot: sanitizeParamSnapshot(toParam(before)),
        afterSnapshot: sanitizeParamSnapshot(afterDto),
      })
      yield* db.onAfterCommit(invalidateParamCache(afterDto.key))
      return afterDto
    }),
  )
})

export const removeParam = Effect.fn('params.remove')(function* (id: string) {
  const db = yield* DbService
  const audit = yield* AuditService

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const result = yield* deleteParamRepo(id)
      const before = yield* match(result)
        .with({ status: 'deleted' }, ({ row }) => Effect.succeed(row))
        .with({ status: 'missing' }, () => appError('NOT_FOUND', { resource: '系统参数' }))
        .with({ status: 'immutable' }, ({ key }) =>
          appError('IMMUTABLE_RESOURCE', {
            resource: `系统参数 ${key}`,
            operation: '删除',
          }),
        )
        .exhaustive()
      yield* audit.record('param', {
        action: 'param:delete',
        resourceId: id,
        beforeSnapshot: sanitizeParamSnapshot(toParam(before)),
      })
      yield* db.onAfterCommit(invalidateParamCache(before.key))
      return { id, deleted: true as const }
    }),
  )
})
