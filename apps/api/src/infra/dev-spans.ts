import { SpanKind } from '@opentelemetry/api'
import type { ReadableSpan } from '@opentelemetry/sdk-trace'

import { CONTRACT_SCOPE_ENTRIES } from '@verluma/contract'

import { projectSpan } from './otel-redaction.ts'

// 服务 Span 优先采用已安装契约中的静态域名和操作名。未知动态名称仍保留节点和耗时。
const serviceNames = new Set([
  'access.guard',
  'rpc.middleware',
  'rpc.handler',
  'outbox.record',
  'outbox.deliver',
  'sql.transaction',
  'authz.authorize',
  'authz.loadPrincipal',
  'authz.loadActiveActionPrincipals',
  'authz.reauthorizeLockedActor',
  'dicts.getPublicByCode',
  'params.getClientByKey',
  'params.getPublicStartup',
  'params.listPublic',
  'ai.generate',
  'ai.step',
  'ai.tool',
])
for (const { router } of CONTRACT_SCOPE_ENTRIES) {
  for (const [domain, procedures] of Object.entries(router)) {
    for (const operation of Object.keys(procedures)) {
      serviceNames.add(`${domain}.${operation}`)
    }
  }
}

const tables = new Set([
  'user',
  'roles',
  'user_roles',
  'params',
  'dict_types',
  'dict_items',
  'departments',
  'resources',
  'notices',
  'outbox_events',
  'export_jobs',
  'import_jobs',
  'audit_logs',
  'login_logs',
])
const controls = new Set([
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE SAVEPOINT',
  'ROLLBACK TO SAVEPOINT',
  'BATCH',
])

function sqlName(query: string) {
  // 只识别有限前缀的常见语句，复杂表达式宁可省略表名。绝不透传片段、标识符或绑定值。
  const prefix = query.slice(0, 2048)
  const operation = /^\s*(SELECT|UPDATE|INSERT|DELETE|WITH|SET|SAVEPOINT|RELEASE|ROLLBACK)\b/i
    .exec(prefix)?.[1]
    ?.toUpperCase()
  if (!operation) {
    return 'SQL'
  }
  const target =
    operation === 'UPDATE'
      ? /^\s*UPDATE\s+"?([a-z_]+)"?(?=[\s(]|$)/i
      : /\s(?:FROM|INTO)\s+"?([a-z_]+)"?(?=[\s(]|$)/i
  const table = target.exec(prefix)?.[1]
  return table && tables.has(table) ? `SQL ${operation} ${table}` : `SQL ${operation}`
}

function devSpanName(span: ReadableSpan) {
  if (span.kind === SpanKind.SERVER && span.attributes['verluma.request_id']) {
    // HTTP 入口已按方法和路由模板命名，绝不取 url.path。
    return span.name
  }
  const query = span.attributes['db.query.text']
  if (typeof query === 'string') {
    return sqlName(query)
  }
  const operation = span.attributes['db.operation.name']
  if (typeof operation === 'string' && controls.has(operation)) {
    return `SQL ${operation}`
  }
  return serviceNames.has(span.name) ? span.name : '未命名调用'
}

/** 开发通道不导出任意属性或日志事件。已过滤的异常位置仅用于定位错误。 */
export function projectDevSpan(span: ReadableSpan): ReadableSpan {
  const safe = projectSpan(span)
  return {
    ...safe,
    name: devSpanName(span),
    attributes: {},
    links: [],
    events: safe.events.filter((event) => event.name === 'exception'),
  }
}
