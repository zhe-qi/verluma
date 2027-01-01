import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { parseEnv as parseDotEnv } from 'node:util'

import { Effect } from 'effect'

import { parseEnv } from '../../apps/api/src/infra/env.ts'
import { errorMessage, runScript, tryAsync, trySync } from '../effect-script.ts'

const rootDir = process.cwd()
const strictMode = process.argv.includes('--strict') || process.env.CI === 'true'
const apiRequire = createRequire(new URL('../../apps/api/package.json', import.meta.url))
const inspectDb = process.argv.includes('--db')
const json = inspectDb && process.argv.includes('--json')
const log = json ? console.error : console.log
let findings: { id: string; level: string; detail: string }[] | null = null
let failures = 0

function pass(label: string, detail = '') {
  log(`✓ ${label}${detail ? `：${detail}` : ''}`)
}

function warn(label: string, detail = '') {
  log(`! ${label}${detail ? `：${detail}` : ''}`)
}

function fail(label: string, detail = '') {
  failures += 1
  console.error(`✗ ${label}${detail ? `：${detail}` : ''}`)
}

async function importFromApi(specifier: string) {
  const resolvedPath = apiRequire.resolve(specifier)
  return import(pathToFileURL(resolvedPath).href)
}

const main = Effect.gen(function* () {
  log(
    `Verluma 运行环境体检（pnpm run doctor${inspectDb ? ' --db' : ''}${strictMode ? ' --strict' : ''}）\n`,
  )

  // 1. Node & pnpm 版本
  const nodeMajor = Number(process.versions.node.split('.')[0])
  if (nodeMajor >= 26) {
    pass('Node.js 版本', process.versions.node)
  } else {
    fail('Node.js 版本过低', `当前 ${process.versions.node}，要求 >= 26.0.0`)
  }

  const pnpmRes = yield* Effect.sync(() =>
    process.platform === 'win32'
      ? spawnSync('pnpm --version', { encoding: 'utf8', shell: true })
      : spawnSync('pnpm', ['--version'], { encoding: 'utf8' }),
  )
  if (pnpmRes.status === 0) {
    pass('pnpm 版本', pnpmRes.stdout.trim())
  } else {
    fail('未检测到 pnpm')
  }

  // 2. 按 API 与 Worker 的启动规则校验配置
  const envPath = resolve(rootDir, '.env')
  const fileEnv = yield* trySync(() =>
    existsSync(envPath) ? parseDotEnv(readFileSync(envPath, 'utf8')) : {},
  )
  const parsed = yield* Effect.result(trySync(() => parseEnv({ ...fileEnv, ...process.env })))
  if (parsed._tag === 'Failure') {
    fail('后端环境变量校验失败', errorMessage(parsed.failure))
    return 1
  }
  const envVars = parsed.success
  pass('后端环境变量校验')

  // 3. PostgreSQL 18 与非特权角色检查
  const databaseUrl = envVars.DATABASE_URL
  if (databaseUrl) {
    const loaded = yield* Effect.result(tryAsync(() => importFromApi('postgres')))
    if (loaded._tag === 'Failure') {
      fail('无法加载 postgres 驱动', errorMessage(loaded.failure))
    } else {
      const { default: postgres } = loaded.success
      const checked = yield* Effect.result(
        tryAsync(async () => {
          const sql = postgres(databaseUrl, { max: 1, connect_timeout: 3 })
          try {
            const versionRows = await sql`SELECT version() AS v, current_user AS u`
            const info = versionRows[0]
            pass(
              'PostgreSQL 连通性',
              `${info?.u ?? 'unknown'} (${String(info?.v ?? '')
                .split(' ')
                .slice(0, 2)
                .join(' ')})`,
            )

            if (!String(info?.v).startsWith('PostgreSQL 18.')) {
              ;(strictMode ? fail : warn)('数据库版本不符合 PostgreSQL 18 基线')
            }
            const requiredTables = ['session']
            if (envVars.STATE_PROVIDER === 'postgres') {
              requiredTables.push('state_entries', 'state_events', 'state_leases', 'state_usage')
            }
            const entries =
              await sql`select name from unnest(${sql.array(requiredTables)}::text[]) as tables(name)
                where not exists (select 1 from pg_class where oid=to_regclass('public.'||name)
                 and has_table_privilege(oid,'SELECT') and has_table_privilege(oid,'INSERT') and has_table_privilege(oid,'UPDATE') and has_table_privilege(oid,'DELETE'))`
            if (entries.length) {
              fail(
                '会话或共享状态表缺失或权限不足',
                entries.map((row: { name: string }) => row.name).join(', '),
              )
            } else {
              pass('PostgreSQL 会话、共享状态表和运行账号读写权限')
            }
            const roleRows = await sql`
            SELECT rolname, rolsuper, rolbypassrls, has_schema_privilege(current_user, 'public', 'CREATE') AS ddl
            FROM pg_roles
            WHERE rolname = current_user
          `
            const role = roleRows[0]
            if (
              role &&
              role.rolsuper === false &&
              role.rolbypassrls === false &&
              role.ddl === false
            ) {
              pass('非特权运行角色校验', `${role.rolname}（rolsuper=false, rolbypassrls=false）`)
            } else if (strictMode) {
              fail(
                '运行账号权限过高',
                `${role?.rolname ?? 'unknown'} 必须禁用 SUPERUSER、BYPASSRLS 与 public 建表权限`,
              )
            } else {
              warn(
                '运行账号权限过高',
                `${role?.rolname ?? 'unknown'} 建议禁用 SUPERUSER、BYPASSRLS 与 public 建表权限`,
              )
            }

            if (inspectDb) {
              // 仅读取随项目分发的固定 SQL，事务结束时还原超时和搜索路径。
              const rows = await sql.begin('read only', async (tx: typeof sql) => {
                await tx`SET LOCAL statement_timeout = '10s'`
                await tx`SET LOCAL search_path = pg_catalog`
                return await tx.file(resolve(import.meta.dirname, 'splinter.sql'))
              })
              findings = rows
              log(`Splinter 数据库诊断（9 条规则，${rows.length} 项待复核）`)
              for (const row of rows) {
                log(`  [${row.id} ${row.level}] ${row.detail}`)
              }
            }
          } finally {
            await sql.end()
          }
        }),
      )
      if (checked._tag === 'Failure') {
        const msg = errorMessage(checked.failure)
        if (inspectDb) {
          fail('PostgreSQL 连接或数据库诊断失败', msg)
        } else if (strictMode) {
          fail('PostgreSQL 未连接', msg)
        } else {
          warn('PostgreSQL 未连接', msg)
        }
      }
    }
  }

  // 4. Redis 连通性
  const url = envVars.REDIS_URL
  if (envVars.STATE_PROVIDER === 'postgres') {
    pass('已选择 PostgreSQL 共享状态', '跳过 Redis 连接')
  } else if (url) {
    const loaded = yield* Effect.result(tryAsync(() => importFromApi('ioredis')))
    if (loaded._tag === 'Failure') {
      fail('无法加载 ioredis 驱动', errorMessage(loaded.failure))
    } else {
      const { default: Redis } = loaded.success
      const checked = yield* Effect.result(
        tryAsync(async () => {
          const redis = new Redis(url, {
            connectTimeout: 2000,
            maxRetriesPerRequest: 1,
            lazyConnect: true,
          })
          redis.on('error', () => {})
          try {
            await redis.connect()
            const pong = await redis.ping()
            pass('Redis 连通性', pong)
          } finally {
            redis.disconnect()
          }
        }),
      )
      if (checked._tag === 'Failure') {
        const msg = errorMessage(checked.failure)
        if (strictMode) {
          fail('Redis 未连接', msg)
        } else {
          warn('Redis 未连接', msg)
        }
      }
    }
  }

  if (envVars.HATCHET_PROVIDER !== 'real') {
    if (['darwin', 'linux'].includes(process.platform) && ['arm64', 'x64'].includes(process.arch)) {
      pass('开发工作流', 'Embedded 首次运行需下载，可提前执行 pnpm hatchet:assets')
    } else {
      warn('请使用 Docker Lite 或外部工作流引擎')
    }
  }
  const probe = Effect.fnUntraced(function* (label: string, target: URL) {
    const response = yield* Effect.result(
      tryAsync(() => fetch(target, { signal: AbortSignal.timeout(3000), redirect: 'error' })),
    )
    if (response._tag === 'Success' && response.success.ok) {
      pass(label)
    } else {
      ;(strictMode ? fail : warn)(label, '端点未就绪或证书不受信任')
    }
  })
  const dashboard = process.env.HATCHET_DASHBOARD_URL ?? fileEnv.HATCHET_DASHBOARD_URL
  if (envVars.HATCHET_PROVIDER === 'real' && dashboard) {
    const url = URL.parse(dashboard)
    if (url && ['http:', 'https:'].includes(url.protocol)) {
      yield* probe('Hatchet 就绪检查', new URL('/api/ready', url))
    } else {
      fail('HATCHET_DASHBOARD_URL 需要有效的 HTTP 或 HTTPS 地址')
    }
  }
  if (envVars.S3_ACCESS_KEY_ID === 'verluma-dev') {
    yield* probe('VersityGW 就绪检查', new URL('/healthz', envVars.S3_ENDPOINT))
  }
  // 5. 安全扫描工具检查
  for (const tool of ['gitleaks', 'osv-scanner']) {
    const check = yield* Effect.sync(() => spawnSync(tool, ['--version'], { encoding: 'utf8' }))
    if (!check.error && check.status === 0) {
      pass(`安全工具 ${tool}`, check.stdout.trim().split('\n')[0] ?? '已安装')
    } else {
      warn(
        `未安装 ${tool}`,
        tool === 'gitleaks' ? '安装后可启用提交前密钥扫描' : '可安装后手动扫描依赖漏洞',
      )
    }
  }

  log('')
  if (failures > 0) {
    console.error(`体检未通过：共 ${failures} 项严重问题。`)
    return 1
  }
  log(findings?.length ? '✓ 环境体检通过，数据库诊断建议请单独复核。' : '✓ 环境体检通过。')
})

await runScript(main, (error) => {
  console.error(`✗ doctor 执行异常：${errorMessage(error)}`)
})

if (json) {
  console.log(JSON.stringify({ ok: !process.exitCode, findings }))
}
