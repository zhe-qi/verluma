import { type JsonObject } from '@hatchet-dev/typescript-sdk/v1'
import { middlewareGen, type MiddlewareGenOptions } from '@orpc/effect'
import { Context, Effect, Option } from 'effect'

import { DbService } from '#infra/db.layer'
import {
  defineEffectTask,
  type EffectTaskDefinition,
  type RegisteredEffectTask,
} from '#infra/hatchet.layer'
import { UuidSchema } from '@verluma/contract/primitives'
import { CurrentWideEvent } from '@verluma/runtime'

import { appError, type AppError } from './errors.ts'
import { type OrpcHandlerContext } from './orpc.ts'

/** 经请求或任务入口确认的租户身份。 */
export interface TenantContext {
  readonly tenantId: string
}

/** 租户服务无默认值，调用方必须在入口显式提供租户上下文。 */
export class CurrentTenant extends Context.Service<CurrentTenant, TenantContext>()(
  '@verluma/api/CurrentTenant',
) {}

function normalizeTenantId(tenantId: string): string | AppError {
  const parsed = UuidSchema.safeParse(tenantId)
  return parsed.success
    ? parsed.data
    : appError('VALIDATION_ERROR', undefined, { why: '租户标识必须为合法 UUID' })
}

/** 请求与任务共用入口校验，仅将已确认的租户标识写入宽事件。 */
const resolveTenantContext = Effect.fnUntraced(function* (rawTenantId: string) {
  const tenantId = normalizeTenantId(rawTenantId)
  if (typeof tenantId !== 'string') {
    return yield* tenantId
  }
  const wideEvent = yield* CurrentWideEvent
  wideEvent?.addField('tenantId', tenantId)
  return { tenantId }
})

/** 在数据库的当前租户事务中执行操作。 */
export const withCurrentTenant = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | AppError, R | CurrentTenant | DbService> {
  const { tenantId } = yield* CurrentTenant
  const db = yield* DbService
  return yield* db.withTenant(tenantId, effect)
})

/** 由调用方解析并核验租户归属，向下游过程提供已校验的租户上下文。 */
export function createTenantMiddleware<TServices = never>(
  resolveTenant: (
    options: Omit<MiddlewareGenOptions<OrpcHandlerContext<TServices>, unknown, {}>, 'next'>,
  ) => Effect.Effect<TenantContext, AppError, TServices>,
) {
  type Upstream = OrpcHandlerContext<TServices>
  type Downstream = OrpcHandlerContext<TServices | CurrentTenant>
  return middlewareGen<Upstream, Downstream, unknown, unknown>(function* (options) {
    const services = options.context['effect/context']
    if (Option.isSome(Context.getOption(services, CurrentTenant))) {
      // 上游已提供租户服务，保留同一上下文引用可跳过服务映射的复制。
      return yield* options.next({ context: options.context as Downstream })
    }
    const resolved = yield* resolveTenant(options)
    const tenant = yield* resolveTenantContext(resolved.tenantId)
    return yield* options.next({
      context: {
        ...options.context,
        'effect/context': Context.add(services, CurrentTenant, tenant),
      },
    })
  })
}

function keyTenantId(tenantId: string): string {
  const normalized = normalizeTenantId(tenantId)
  if (typeof normalized !== 'string') {
    throw new TypeError(normalized.why)
  }
  return normalized
}

/** 为缓存、锁和限流键划出租户命名空间，拒绝分隔符与通配符。 */
export function tenantScopedKey(tenantId: string, ...segments: readonly string[]): string {
  const id = keyTenantId(tenantId)
  if (
    !segments.length ||
    segments.some(
      (part) => typeof part !== 'string' || part.length === 0 || /[\s\p{Cc}*?[\]:]/u.test(part),
    )
  ) {
    throw new TypeError('租户键至少需要一段，每段必须非空且不能包含空白、控制字符、通配符或冒号')
  }
  return `t:${id}:${segments.join(':')}`
}

/** 为对象存储生成租户路径，拒绝相对目录、路径分隔符与首尾空白。 */
export function tenantObjectKey(tenantId: string, ...segments: readonly string[]): string {
  const id = keyTenantId(tenantId)
  if (
    !segments.length ||
    segments.some(
      (part) =>
        typeof part !== 'string' ||
        part.length === 0 ||
        part === '.' ||
        part === '..' ||
        part.trim() !== part ||
        /[/\\\p{Cc}]/u.test(part),
    )
  ) {
    throw new TypeError(
      '租户对象路径至少需要一段，每段必须非空且不能包含相对目录、分隔符、首尾空白或控制字符',
    )
  }
  return `tenants/${id}/${segments.join('/')}`
}

/** 从已校验的任务载荷注入租户上下文，保留其他依赖交由工作进程提供。 */
export function defineTenantEffectTask<
  TInput extends JsonObject & { readonly tenantId: string },
  TOutput extends Record<string, unknown>,
  E = unknown,
  R = never,
>(
  definition: EffectTaskDefinition<TInput, TOutput, E, R | CurrentTenant>,
): RegisteredEffectTask<Exclude<R, CurrentTenant>, TInput> {
  return defineEffectTask({
    ...definition,
    run: (input, ctx) =>
      Effect.gen(function* () {
        const tenant = yield* resolveTenantContext(input.tenantId)
        return yield* Effect.provideService(definition.run(input, ctx), CurrentTenant, tenant)
      }),
  })
}
