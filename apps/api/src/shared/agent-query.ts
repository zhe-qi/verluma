import { Effect } from 'effect'
import { z } from 'zod'

import type { AppError } from '#shared/errors'
import type { CoreRouterServices } from '#shared/module-manifest'
import type { CurrentActor } from '#shared/request-context'
import { createOffsetPageSchema, MAX_PAGE, type Permission } from '@verluma/contract'

/** 两个入口和标准 CRUD 共用分页上限，不能由业务筛选项覆盖。 */
const aiPaginationShape = {
  page: z.int().min(1).max(MAX_PAGE).default(1).describe('页码，默认 1'),
  pageSize: z.int().min(1).max(50).default(20).describe('分页条数，默认 20，最多 50'),
}

type Services = CoreRouterServices | CurrentActor
type Required = Permission | readonly [Permission, Permission]
type Query<S extends z.ZodRawShape, R extends Services> = (
  input: z.output<z.ZodObject<S>>,
) => Effect.Effect<unknown, AppError, R>

type PublishQuery = <S extends z.ZodObject>(
  name: string,
  description: string,
  input: S,
  execute: (input: z.output<S>) => Effect.Effect<unknown, AppError, Services>,
  output: z.ZodObject | undefined,
) => void

type Policy<P extends Required, A extends string, Scope extends string = never> = {
  name: string
  description: string
  required: P
  currentTurnOnly?: true
} & (
  | { external?: false; resource?: never; externalAdapter?: never; externalScope?: never }
  | { external: true; resource: A; externalAdapter?: string; externalScope?: Scope }
)

function publisher<S extends z.ZodRawShape>(
  policy: Policy<Required, string, string>,
  shape: S,
  execute: Query<S, Services>,
  output: z.ZodObject | undefined,
) {
  const permissions = typeof policy.required === 'string' ? [policy.required] : policy.required
  return (publish: PublishQuery, granted: ReadonlySet<string>) => {
    if (policy.external && permissions.every((permission) => granted.has(permission))) {
      publish(policy.name, policy.description, z.strictObject(shape), execute, output)
    }
  }
}

function fieldNames(shape: z.ZodRawShape) {
  const fields = Object.keys(shape)
  if (!fields.length || fields.includes('items')) {
    throw new Error('共享查询必须逐项声明非空的对象或分页行字段')
  }
  return fields as [string, ...string[]]
}

export function defineAgentQuery<
  S extends z.ZodRawShape,
  O extends z.ZodRawShape,
  R extends Services,
  const P extends Required,
  const A extends string = never,
>(
  config: Policy<P, A> & {
    shape: S
    nullable?: true
    output: O
    execute: Query<S, R>
  },
) {
  const fields = z.object(config.output)
  const output = config.nullable ? fields.nullable() : fields
  const execute = (input: z.output<z.ZodObject<S>>) =>
    Effect.map(config.execute(input), (value) => output.parse(value))
  return {
    ...config,
    objectFields: fieldNames(config.output),
    execute,
    publishIfAllowed: publisher(
      config,
      config.shape,
      execute,
      config.nullable ? undefined : fields,
    ),
  }
}

type PageInput<S extends z.ZodRawShape> = S & typeof aiPaginationShape

/** 服务在权限范围内计算列表和总数，按入口逐行投影后才允许留存或交付。 */
export function defineAgentList<
  S extends z.ZodRawShape,
  O extends z.ZodRawShape,
  R extends Services,
  const P extends Required,
  const A extends string = never,
  const Scope extends string = never,
  E extends z.ZodRawShape = Record<never, never>,
>(
  config: Policy<P, A, Scope> & {
    shape: S
    output: O
    embeddedOnly?: E
    execute: Query<PageInput<S>, R>
  },
) {
  const shape = { ...config.shape, ...aiPaginationShape }
  const fields = { ...config.output, ...config.embeddedOnly } as O & E
  const embedded = createOffsetPageSchema(z.object(fields))
  const external = createOffsetPageSchema(z.object(config.output))
  const offsetFields = fieldNames(config.output)
  if (config.embeddedOnly) {
    offsetFields.push(...fieldNames(config.embeddedOnly))
  }
  return {
    ...config,
    shape,
    offsetFields,
    execute: (input: z.output<z.ZodObject<PageInput<S>>>) =>
      Effect.map(config.execute(input), (value) => embedded.parse(value)),
    publishIfAllowed: publisher(
      config,
      shape,
      (input) => Effect.map(config.execute(input), (value) => external.parse(value)),
      external,
    ),
  }
}
// module:ai
export { aiPaginationShape }
// endmodule
// module:external
export type { PublishQuery }
// endmodule
