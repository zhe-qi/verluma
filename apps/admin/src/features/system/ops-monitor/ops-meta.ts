import { m } from '@/paraglide/messages.js'

import {
  type OpsCacheMode,
  type OpsCacheNamespace,
  type OpsHealthStatus,
  type OpsProbeStatus,
  type OpsPurgeablePrefix,
} from '@verluma/contract'

type BadgeVariant = 'default' | 'secondary' | 'destructive' | 'outline' | 'ghost' | 'link'

export interface StatusMeta {
  readonly label: () => string
  readonly variant: BadgeVariant
}

export const HEALTH_STATUS_META: Record<OpsHealthStatus, StatusMeta> = {
  ok: { label: m.ops_health_ok, variant: 'secondary' },
  degraded: { label: m.ops_health_degraded, variant: 'destructive' },
  draining: { label: m.ops_health_draining, variant: 'outline' },
}

export const PROBE_STATUS_META: Record<OpsProbeStatus, StatusMeta> = {
  ok: { label: m.ops_probe_ok, variant: 'secondary' },
  fail: { label: m.ops_probe_fail, variant: 'destructive' },
  timeout: { label: m.ops_probe_timeout, variant: 'outline' },
}

export const CACHE_MODE_META: Record<OpsCacheMode, StatusMeta> = {
  redis: { label: m.ops_cache_mode_redis, variant: 'secondary' },
  stub: { label: m.ops_cache_mode_stub, variant: 'outline' },
}

export const CACHE_NAMESPACE_LABELS: Record<OpsCacheNamespace, () => string> = {
  'authz:': m.ops_cache_ns_authz,
  'ratelimit:': m.ops_cache_ns_ratelimit,
  'captcha:': m.ops_cache_ns_captcha,
  'cache:': m.ops_cache_ns_cache,
}

export const CACHE_NAMESPACE_DESCRIPTIONS: Record<OpsCacheNamespace, () => string> = {
  'authz:': m.ops_cache_ns_authz_desc,
  'ratelimit:': m.ops_cache_ns_ratelimit_desc,
  'captcha:': m.ops_cache_ns_captcha_desc,
  'cache:': m.ops_cache_ns_cache_desc,
}

export const PURGE_PREFIX_LABELS: Record<OpsPurgeablePrefix, () => string> = {
  'cache:': m.ops_purge_prefix_business,
  'captcha:': m.ops_purge_prefix_captcha,
  'ratelimit:': m.ops_purge_prefix_ratelimit,
}

export const PURGE_PREFIX_DESCRIPTIONS: Record<OpsPurgeablePrefix, () => string> = {
  'cache:': m.ops_purge_prefix_business_desc,
  'captcha:': m.ops_purge_prefix_captcha_desc,
  'ratelimit:': m.ops_purge_prefix_ratelimit_desc,
}

/** 单个缓存键可否直接删除：鉴权命名空间仅允许按前缀整体刷新，不支持单键删除。 */
export const NAMESPACE_PURGE_PREFIX: Record<OpsCacheNamespace, OpsPurgeablePrefix | null> = {
  'authz:': null,
  'ratelimit:': 'ratelimit:',
  'captcha:': 'captcha:',
  'cache:': 'cache:',
}
