import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { parseEnv } from 'node:util'

// Vitest 加载、任务缓存失效和跳过提示必须覆盖同一批可选测试。
export const testEnvPrefixes = [
  'VERLUMA_TEST_',
  'VERLUMA_AUTH_TEST_',
  'VERLUMA_AI_TEST_',
  'VERLUMA_PROPOSAL_TEST_',
  'VERLUMA_PILOT_LOAD',
]

function readEnv(root: string, file: string) {
  const path = join(root, file)
  return existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {}
}

// 不用 Vite 的分层加载或变量展开，避免从开发配置继承测试开关和连接串。
export function readTestEnv(root: string) {
  const source = { ...readEnv(root, '.env.test.local'), ...process.env }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && testEnvPrefixes.some((prefix) => key.startsWith(prefix))) {
      env[key] = value
    }
  }
  return env
}

function destination(key: string, value: string, redis: boolean) {
  const invalid = new Error(`${key} 无法确定唯一的服务和库，请使用明确的单主机连接地址`)
  const url = URL.parse(value)
  if (
    !url?.hostname ||
    !(redis ? ['redis:', 'rediss:'] : ['postgres:', 'postgresql:']).includes(url.protocol) ||
    url.hostname.includes(',') ||
    url.hash ||
    [...url.searchParams.keys()].some((name) =>
      /^(host|hostname|hostaddr|port|dbname|database|db|path|service|connectionString)$/i.test(
        name,
      ),
    )
  ) {
    throw invalid
  }

  // 用标准主机解析统一 IPv4 简写和 IPv6，账号、密码、TLS 选项不改变目标库。
  const host = URL.parse('http://' + url.hostname)?.hostname.replace(/\.$/, '')
  const port = Number(url.port || (redis ? 6379 : process.env.PGPORT || 5432))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalid
  }
  const local =
    /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|\[::ffff:7f[\da-f]{2}:[\da-f]+\])$/.test(
      host,
    )
  let database = url.pathname.slice(1)
  if (redis) {
    if (!/^\d*$/.test(database)) {
      throw invalid
    }
    database = String(Number(database))
  } else {
    try {
      database = decodeURIComponent(database)
    } catch {
      throw invalid
    }
    if (!database || database.includes('/') || database.includes('\0')) {
      throw invalid
    }
  }
  return `${local ? 'localhost' : host}:${port}/${database}`
}

// 在收集测试文件前拒绝冲突。逐个比较各来源，进程覆盖不能隐藏磁盘上的开发库。
export function validatedTestEnv(root: string) {
  const env = readTestEnv(root)
  const targets = Object.entries(env).filter(
    ([key, value]) => value && /_(POSTGRES|DATABASE|REDIS)_URL$/.test(key),
  )
  if (!targets.length) {
    return env
  }
  const sources: NodeJS.ProcessEnv[] = [
    process.env,
    ...['.env', '.env.local', '.env.development', '.env.development.local'].map((file) =>
      readEnv(root, file),
    ),
  ]
  for (const [key, value] of targets) {
    const redis = key.endsWith('_REDIS_URL')
    const target = destination(key, value, redis)
    const keys = redis
      ? ['REDIS_URL']
      : ['DATABASE_URL', 'DATABASE_MIGRATE_URL', 'DATABASE_PUSH_URL']
    for (const source of sources) {
      for (const name of keys) {
        const address = source[name]
        if (address && target === destination(name, address, redis)) {
          throw new Error(`${key} 与 ${name} 指向同一开发库，已阻止测试。请指定隔离的测试库。`)
        }
      }
    }
  }
  return env
}
