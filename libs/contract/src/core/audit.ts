import { defineMeta, type AnyProcedureContract, type ProcedureContract } from '@orpc/contract'
import { getOpenAPIMeta, type OpenAPIMeta } from '@orpc/openapi'
import type { IsStringLiteral, IsUnion, KebabCase } from 'type-fest'

import type { AdminContract } from '../domains.gen.ts'
import { exportAuditEvents } from '../extensions/export-audit.gen.ts'
import { externalAuditEvents } from '../extensions/external-audit.gen.ts'
import { printingAuditEvents } from '../extensions/printing-audit.gen.ts'

const MAX_AUDIT_KEY_LENGTH = 100

export interface AuditOptions {
  readonly resource?: string
  /** 显式覆盖完整动作键，用于保留历史记录的筛选语义。 */
  readonly action?: string
}

type ValidateLiteralOption<T> = [T] extends [undefined]
  ? undefined
  : IsStringLiteral<T> extends true
    ? IsUnion<T> extends true
      ? never
      : T extends ''
        ? never
        : T
    : never

/** 仅接受单一对象且覆盖字段为精确非空字符串字面量，禁止宽 `string`、空串与联合选项。 */
type ValidatedAuditOptions<Opts extends AuditOptions> =
  IsUnion<Opts> extends true
    ? never
    : {
        readonly [K in keyof Opts]: K extends 'resource' | 'action'
          ? ValidateLiteralOption<Opts[K]>
          : never
      }

const [auditMeta, getAuditMeta] = defineMeta('verluma:audit', (incoming: AuditOptions) => incoming)
export { getAuditMeta }

declare const AUDIT_BRAND: unique symbol

type AuditedContract<P extends AnyProcedureContract, Opts extends AuditOptions> =
  P extends ProcedureContract<infer I, infer O, infer E>
    ? ProcedureContract<I, O, E> & { readonly [AUDIT_BRAND]: Opts }
    : never

type MarkableProcedure = AnyProcedureContract & {
  meta(plugin: ReturnType<typeof auditMeta>): AnyProcedureContract
}

function assertValidAuditKey(field: 'resource' | 'action', value: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed !== value || value.length > MAX_AUDIT_KEY_LENGTH) {
    throw new Error(
      `审计选项 "${field}" 必须为非空、无首尾空白且不超过 ${MAX_AUDIT_KEY_LENGTH} 字符的字符串`,
    )
  }
  return value
}

function freezeAuditOptions(options?: AuditOptions): AuditOptions {
  if (!options) {
    return Object.freeze({})
  }
  const normalized: { resource?: string; action?: string } = {}
  if (options.resource !== undefined) {
    normalized.resource = assertValidAuditKey('resource', options.resource)
  }
  if (options.action !== undefined) {
    normalized.action = assertValidAuditKey('action', options.action)
  }
  return Object.freeze(normalized)
}

/** 在完成输入、输出和错误声明后标记审计；返回类型封闭构造链。 */
export function audited<P extends MarkableProcedure>(
  procedure: P,
  options?: undefined,
): AuditedContract<P, Record<never, never>>
export function audited<P extends MarkableProcedure, const Opts extends AuditOptions>(
  procedure: P,
  options: Opts & ValidatedAuditOptions<Opts>,
): AuditedContract<P, Opts>
export function audited(
  procedure: MarkableProcedure,
  options?: AuditOptions,
): AnyProcedureContract {
  return procedure.meta(auditMeta(freezeAuditOptions(options)))
}

type Singular<Name extends string> = Name extends `${infer Base}s` ? Base : Name

type StoredOperation<Op extends string> = Op extends 'remove'
  ? 'delete'
  : Op extends `${infer Verb}Item`
    ? `item-${StoredOperation<Verb>}`
    : KebabCase<Op>

type OptionOrDefault<Opts, Key extends PropertyKey, Default> = Key extends keyof Opts
  ? Exclude<Opts[Key], undefined> | (undefined extends Opts[Key] ? Default : never)
  : Default

export type DeriveAuditedRouteEvent<Domain extends string, Op extends string, P> = P extends {
  readonly [AUDIT_BRAND]: infer Opts extends AuditOptions
}
  ? Opts extends AuditOptions
    ? {
        readonly route: `${Domain}.${Op}`
        readonly resourceType: OptionOrDefault<Opts, 'resource', Singular<Domain>>
        readonly action: OptionOrDefault<
          Opts,
          'action',
          `${Domain extends 'ops' ? Domain : Singular<Domain>}:${StoredOperation<Op>}`
        >
      }
    : never
  : never

type DomainEvents<Domain extends keyof AdminContract> = {
  [Op in keyof AdminContract[Domain] & string]: DeriveAuditedRouteEvent<
    Domain,
    Op,
    AdminContract[Domain][Op]
  >
}[keyof AdminContract[Domain] & string]

export type AuditedRouteEvent = {
  [Domain in keyof AdminContract]: DomainEvents<Domain>
}[keyof AdminContract]

/** 清理任务和通行密钥钩子独立于管理端契约。 */
export const NON_ROUTE_AUDIT_EVENTS = [
  { resourceType: 'audit_log', action: 'audit:cleanup' },
  ...exportAuditEvents,
  ...externalAuditEvents,
  ...printingAuditEvents,
  { resourceType: 'passkey', action: 'passkey:register' },
  { resourceType: 'passkey', action: 'passkey:update' },
  { resourceType: 'passkey', action: 'passkey:delete' },
] as const

/** 业务写入只消费资源与动作，按路由分发以保留两者的配对。 */
type EventPair<Event extends AuditedRouteEvent> = Event extends AuditedRouteEvent
  ? Pick<Event, 'resourceType' | 'action'>
  : never

export type AllAuditEvents = EventPair<AuditedRouteEvent> | (typeof NON_ROUTE_AUDIT_EVENTS)[number]
export type AuditActionsByResource = {
  [R in AllAuditEvents['resourceType']]: Extract<AllAuditEvents, { resourceType: R }>['action']
}

function storedOperation(operation: string): string {
  if (operation === 'remove') {
    return 'delete'
  }
  if (operation.endsWith('Item')) {
    return `item-${storedOperation(operation.slice(0, -4))}`
  }
  return operation
    .replaceAll(/[_\s]+/g, '-')
    .replaceAll(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g, '-')
    .replaceAll(/-+/g, '-')
    .replaceAll(/^-|-$/g, '')
    .toLowerCase()
}

interface CollectedAuditRoute {
  readonly route: string
  readonly resourceType: string
  readonly action: string
  readonly method: OpenAPIMeta['method']
}

/** 按管理端的域和操作两层结构还原审计键，供迁移与快照校验。 */
export function collectAuditedRoutes(
  contract: Readonly<Record<string, Readonly<Record<string, AnyProcedureContract>>>>,
): CollectedAuditRoute[] {
  const routes: CollectedAuditRoute[] = []
  for (const [domain, procedures] of Object.entries(contract)) {
    const singular = domain.replace(/s$/, '')
    for (const [operation, procedure] of Object.entries(procedures)) {
      const options = getAuditMeta(procedure)
      if (!options) {
        continue
      }
      routes.push({
        route: `${domain}.${operation}`,
        resourceType: options.resource ?? singular,
        action:
          options.action ?? `${domain === 'ops' ? domain : singular}:${storedOperation(operation)}`,
        method: getOpenAPIMeta(procedure)?.method,
      })
    }
  }
  return routes
}
