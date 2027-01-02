import { parseEnv } from '#infra/env'
import { CONTRACT_SCOPE_ENTRIES } from '@verluma/contract'

interface ContractLeaf {
  readonly path: string
  readonly contract: {
    readonly '~orpc': {
      readonly outputSchema?: unknown
      readonly outputSchemas?: unknown[]
      readonly meta?: Record<string, unknown>
    }
  }
}

function collectContractLeaves(node: unknown, prefix: string[] = []): ContractLeaf[] {
  if (!node || typeof node !== 'object') {
    return []
  }
  if ('~orpc' in node) {
    return [{ path: prefix.join('.'), contract: node as ContractLeaf['contract'] }]
  }
  const results: ContractLeaf[] = []
  for (const [key, value] of Object.entries(node)) {
    results.push(...collectContractLeaves(value, [...prefix, key]))
  }
  return results
}

/** 按契约作用域条目收集全部叶子过程（路径以 `<scope>.` 为前缀） */
export function collectScopeLeaves(entries: typeof CONTRACT_SCOPE_ENTRIES): ContractLeaf[] {
  return entries.flatMap((entry) => collectContractLeaves(entry.router, [entry.scope]))
}

/** 需要登录认证的契约作用域条目 */
export const AUTHENTICATED_ENTRIES = CONTRACT_SCOPE_ENTRIES.filter(
  (entry) => entry.auth === 'authenticated',
)

export const env = parseEnv({
  NODE_ENV: 'development',
  APP_ROLE: 'all',
  APP_PORT: '3000',
  APP_HOST: '127.0.0.1',
  APP_TRUST_PROXY: 'loopback',
  APP_PUBLIC_URL: 'http://localhost:3000',
  ADMIN_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: 'postgres://verluma_app:dev@localhost:5432/verluma',
  DATABASE_MIGRATE_URL: 'postgres://postgres:dev@localhost:5432/verluma',
  REDIS_URL: 'redis://localhost:6379/0',
  BETTER_AUTH_SECRET: 'test-only-secret-at-least-32-characters-long',
  BETTER_AUTH_URL: 'http://localhost:3000',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_REGION: 'us-east-1',
  S3_BUCKET: 'verluma-private',
  S3_ACCESS_KEY_ID: 'minioadmin',
  S3_SECRET_ACCESS_KEY: 'minioadmin',
  S3_FORCE_PATH_STYLE: 'true',
  CAPTCHA_PROVIDER: 'stub',
  HATCHET_PROVIDER: 'stub',
  HATCHET_CLIENT_TOKEN: '',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
  OTEL_SERVICE_NAME: 'verluma-api',
})
