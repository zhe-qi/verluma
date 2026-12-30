import type { ErrorMap, ProcedureContract, Schema } from '@orpc/server'
import { Effect } from 'effect'
import { z } from 'zod'

import {
  aiKeywordSchema,
  aiPaginationShape,
  defineReadTool,
  type AiCapabilityContribution,
  type AiPageCapability,
  type AiPageForm,
  type AiToolServices,
} from '#shared/ai/capability-types'
import { resolveDataScope, type DataScopePlan } from '#shared/data-scope/plan'
import { appError, type AppError } from '#shared/errors'
import { CurrentActor } from '#shared/request-context'
import {
  ACTIONS,
  AiFormFieldsSchema,
  getAccessMeta,
  getOpenAPIMeta,
  createOffsetPageSchema,
  type Permission,
} from '@verluma/contract'

type Endpoint<Input = unknown> = ProcedureContract<
  Schema<unknown, Input>,
  Schema<unknown>,
  ErrorMap
>
type Fields = readonly [string, ...string[]]
type Query = { readonly name: string; readonly contract: Endpoint; readonly description?: string }
type Receipt = Parameters<AiPageForm['verify']>[0]

interface CreatedRow {
  id: string
  createdAt: Temporal.Instant
  updatedAt: Temporal.Instant
  createdBy: string | null
  updatedBy: string | null
  deletedAt?: Temporal.Instant | null
  revision?: number
}

export interface CrudAiSpec {
  readonly pathname: string
  readonly title: string
  readonly permission: Permission
  readonly search?: AiPageCapability['search']
  readonly fields?: Fields
  readonly one?: Query & { readonly input: Fields }
  readonly list?: Query
  readonly form?: {
    readonly permission: Permission
    readonly contract: Endpoint
    readonly description?: string
    readonly input: Fields
    readonly identity: readonly string[]
  }
}

type Read<Input> = {
  contract: Endpoint<Input>
  execute: (input: Input) => Effect.Effect<unknown, AppError, AiToolServices>
}

type Form<Row extends CreatedRow> = NonNullable<CrudAiSpec['form']> & {
  read: (
    target: { id: string },
    scope: DataScopePlan,
  ) => Effect.Effect<Row | null, AppError, AiToolServices>
  check?: (row: Row, receipt: Receipt) => boolean
}

function endpoint(contract: Endpoint, permission: Permission, method: 'GET' | 'POST') {
  const access = getAccessMeta(contract)
  const route = getOpenAPIMeta(contract)
  const { inputSchemas, outputSchemas } = contract['~orpc']
  const input = inputSchemas?.[0]
  const output = outputSchemas?.[0]
  if (
    access?.auth !== 'authenticated' ||
    access.scope !== 'admin' ||
    access.stepUp ||
    access.permission !== permission ||
    ACTIONS[permission].mutating !== (method === 'POST') ||
    route?.method !== method ||
    inputSchemas?.length !== 1 ||
    outputSchemas?.length !== 1 ||
    !(input instanceof z.ZodObject) ||
    !output
  ) {
    throw new Error(`AI 声明与管理端契约、权限或身份复验要求不匹配：${permission}`)
  }
  return { input, output, description: route.summary }
}

function select(schema: unknown, keys: readonly string[]) {
  if (!(schema instanceof z.ZodObject) || new Set(keys).size !== keys.length) {
    throw new Error('标准 AI 声明需要对象契约和不重复的字段白名单')
  }
  return Object.fromEntries(
    keys.map((key) => {
      if (!Object.hasOwn(schema.shape, key)) {
        throw new Error(`AI 白名单字段不在契约内：${key}`)
      }
      return [key, schema.shape[key] as z.ZodType]
    }),
  )
}

/** 只接受普通对象或标准偏移分页。只读服务仍负责按当前主体限制数据范围。 */
function readTool<Input>(
  query: Query & Read<Input>,
  permission: Permission,
  fields: Fields | undefined,
  keys: readonly string[],
  paged: boolean,
) {
  const { input, output, description } = endpoint(query.contract, permission, 'GET')
  if (!fields?.length || fields.includes('items') || (!paged && !keys.length)) {
    throw new Error('AI 查询必须声明输入和逐行出站白名单')
  }
  const shape = select(input, keys)
  for (const field of Object.values(shape)) {
    const value = field instanceof z.ZodOptional ? field.unwrap() : field
    if (
      !(value instanceof z.ZodType) ||
      !['string', 'number', 'enum', 'boolean'].includes(value.type)
    ) {
      throw new Error('标准 AI 查询只允许标量参数，嵌套条件须单独适配')
    }
  }
  const nullable = output instanceof z.ZodNullable
  let row: unknown = nullable ? output.unwrap() : output
  if (paged) {
    const { items, pagination } = select(output, ['items', 'pagination'])
    if (!(items instanceof z.ZodArray) || !(pagination instanceof z.ZodObject)) {
      throw new Error('列表查询须使用标准偏移分页契约')
    }
    row = items.element
    select(input, ['page', 'pageSize'])
    Object.assign(shape, aiPaginationShape)
    if (keys.includes('keyword')) {
      shape.keyword = aiKeywordSchema
    }
  }
  const projection = select(row, fields)
  for (const field of Object.values(projection)) {
    const value = field instanceof z.ZodNullable ? field.unwrap() : field
    if (
      !(value instanceof z.ZodType) ||
      !['string', 'number', 'enum', 'boolean'].includes(value.type)
    ) {
      throw new Error('标准 AI 查询只允许标量字段，嵌套结果须单独投影')
    }
  }
  const projected = z.object(projection)
  const result = paged
    ? createOffsetPageSchema(projected)
    : nullable
      ? projected.nullable()
      : projected
  return defineReadTool({
    name: query.name,
    description: query.description ?? description ?? query.name,
    required: permission,
    shape,
    ...(paged ? { offsetFields: fields } : { objectFields: fields }),
    execute(args) {
      // 严格工具参数之外，仍需应用完整契约中的排序默认值和跨字段规则。
      const parsed = input.safeParse(args)
      if (!parsed.success) {
        return Effect.fail(appError('VALIDATION_ERROR'))
      }
      return Effect.map(query.execute(parsed.data as Input), (value) => result.parse(value))
    },
  })
}

/** 独立分页工具，可在包含其他定制能力的业务切片中复用。 */
export function defineCrudList<Input>(
  spec: Query & Read<Input> & { permission: Permission; fields: Fields; input: readonly string[] },
) {
  return readTool(spec, spec.permission, spec.fields, spec.input, true)
}

function createForm<Row extends CreatedRow>(
  form: Form<Row>,
  title: string,
  read: Permission,
): AiPageForm {
  const { input, output } = endpoint(form.contract, form.permission, 'POST')
  if (!form.input.length || form.identity.some((key) => !form.input.includes(key))) {
    throw new Error('表单必须声明允许预填的字段，且定位字段不得超出该范围')
  }
  select(output, ['id', 'updatedAt', ...form.input])
  const shape = select(input, form.input)
  if (Object.values(shape).some((field) => field.type !== 'string')) {
    throw new Error('标准表单仅支持必填字符串字段，其他类型请显式适配')
  }
  const schema = z.strictObject(shape).refine((fields) => input.safeParse(fields).success)
  const prepared = schema.pipe(AiFormFieldsSchema)
  return {
    permission: form.permission,
    description: form.description ?? `在${title}预填新增表单，交给用户决定是否保存。`,
    schema,
    prepare(raw) {
      const parsed = prepared.safeParse(raw)
      return parsed.success
        ? Effect.succeed(parsed.data)
        : Effect.fail(appError('VALIDATION_ERROR'))
    },
    verify: Effect.fnUntraced(function* (receipt: Receipt) {
      const { fields, id, startedAt, updatedAt, values } = receipt
      const submitted = schema.safeParse(values)
      if (!submitted.success || form.identity.some((key) => fields[key] !== submitted.data[key])) {
        return false
      }
      const actor = yield* CurrentActor
      const row = yield* form.read({ id }, resolveDataScope(actor, [read, form.permission]))
      return (
        row !== null &&
        row.id === id &&
        row.createdBy === actor.id &&
        row.updatedBy === actor.id &&
        row.deletedAt == null &&
        (!('revision' in row) || row.revision === 1) &&
        Temporal.Instant.compare(row.createdAt, startedAt) >= 0 &&
        row.createdAt.equals(row.updatedAt) &&
        row.updatedAt.equals(updatedAt) &&
        form.input.every(
          (key) => Object.hasOwn(row, key) && Reflect.get(row, key) === submitted.data[key],
        ) &&
        (!form.check || form.check(row, receipt))
      )
    }),
  }
}

/** 显式选择加入内置助手。仅派生查询、导航和人工表单交接，没有写工具或外部入口。 */
export function defineCrudAi<One, List, Row extends CreatedRow>(
  spec: CrudAiSpec & { one?: Read<One>; list?: Read<List>; form?: Form<Row> },
) {
  const { pathname, title, permission, fields, search, one, list, form } = spec
  if (
    ACTIONS[permission].mutating !== false ||
    (form && permission.split(':')[0] !== form.permission.split(':')[0])
  ) {
    throw new Error('AI 表单必须声明同一资源的读写权限')
  }
  const page: AiPageCapability = {
    pathname,
    title,
    permission,
    search,
    form: form && createForm(form, title, permission),
  }
  const readTools = [
    ...(one ? [readTool(one, permission, fields, one.input, false)] : []),
    ...(list ? [readTool(list, permission, fields, search ?? [], true)] : []),
  ]
  return Object.assign((): AiCapabilityContribution => ({ pages: [page], readTools }), {
    spec: spec as CrudAiSpec,
  })
}
