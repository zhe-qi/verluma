import {
  type OpsCacheMode,
  type OpsCacheNamespace,
  type OpsHealthStatus,
  type OpsProbeStatus,
  type OpsPurgeablePrefix,
} from '@verluma/contract'

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline' | 'ghost' | 'link'

export interface StatusMeta {
  readonly label: string
  readonly variant: BadgeVariant
}

export const HEALTH_STATUS_META: Record<OpsHealthStatus, StatusMeta> = {
  ok: { label: '健康', variant: 'secondary' },
  degraded: { label: '降级', variant: 'destructive' },
  draining: { label: '摘流中', variant: 'outline' },
}

export const PROBE_STATUS_META: Record<OpsProbeStatus, StatusMeta> = {
  ok: { label: '健康', variant: 'secondary' },
  fail: { label: '异常', variant: 'destructive' },
  timeout: { label: '超时', variant: 'outline' },
}

export const CACHE_MODE_META: Record<OpsCacheMode, StatusMeta> = {
  redis: { label: '实时连接', variant: 'secondary' },
  stub: { label: '内存桩', variant: 'outline' },
}

export const CACHE_NAMESPACE_LABELS: Record<OpsCacheNamespace, string> = {
  'authz:': '权限缓存',
  'ratelimit:': '限流计数',
  'captcha:': '验证码',
  'cache:': '业务缓存',
}

export const CACHE_NAMESPACE_DESCRIPTIONS: Record<OpsCacheNamespace, string> = {
  'authz:': 'Cedar 鉴权决策与主体权限缓存，清理后需重新求值',
  'ratelimit:': '接口限流计数窗口，清理后短时间内会重新累计',
  'captcha:': '图形与短信验证码临时凭证，可安全清理',
  'cache:': '通用业务只读缓存，清理后按需回源重建',
}

export const PURGE_PREFIX_LABELS: Record<OpsPurgeablePrefix, string> = {
  'cache:': '业务缓存',
  'captcha:': '验证码',
  'ratelimit:': '限流计数',
}

export const PURGE_PREFIX_DESCRIPTIONS: Record<OpsPurgeablePrefix, string> = {
  'cache:': '清理通用业务缓存前缀',
  'captcha:': '清理验证码临时凭证前缀',
  'ratelimit:': '清理限流计数窗口前缀',
}

/** 单个缓存键可否直接删除：鉴权命名空间仅允许按前缀整体刷新，不支持单键删除。 */
export const NAMESPACE_PURGE_PREFIX: Record<OpsCacheNamespace, OpsPurgeablePrefix | null> = {
  'authz:': null,
  'ratelimit:': 'ratelimit:',
  'captcha:': 'captcha:',
  'cache:': 'cache:',
}
