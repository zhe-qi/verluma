import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const rootDir = process.cwd()
const strictMode = process.argv.includes('--strict') || process.env.CI === 'true'
const apiRequire = createRequire(new URL('../apps/api/package.json', import.meta.url))
let failures = 0

function pass(label, detail = '') {
  console.log(`✓ ${label}${detail ? `：${detail}` : ''}`)
}

function warn(label, detail = '') {
  console.log(`! ${label}${detail ? `：${detail}` : ''}`)
}

function fail(label, detail = '') {
  failures += 1
  console.error(`✗ ${label}${detail ? `：${detail}` : ''}`)
}

function parseDotEnv(content) {
  const result = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) {
      continue
    }
    const idx = line.indexOf('=')
    if (idx > 0) {
      result[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
    }
  }
  return result
}

async function importFromApi(specifier) {
  const resolvedPath = apiRequire.resolve(specifier)
  return import(pathToFileURL(resolvedPath).href)
}

async function main() {
  console.log(`Verluma 运行环境体检（pnpm doctor${strictMode ? ' --strict' : ''}）\n`)

  // 1. Node & pnpm 版本
  const nodeMajor = Number(process.versions.node.split('.')[0])
  if (nodeMajor >= 26) {
    pass('Node.js 版本', process.versions.node)
  } else {
    fail('Node.js 版本过低', `当前 ${process.versions.node}，要求 >= 26.0.0`)
  }

  const pnpmRes =
    process.platform === 'win32'
      ? spawnSync('pnpm --version', { encoding: 'utf8', shell: true })
      : spawnSync('pnpm', ['--version'], { encoding: 'utf8' })
  if (pnpmRes.status === 0) {
    pass('pnpm 版本', pnpmRes.stdout.trim())
  } else {
    fail('未检测到 pnpm')
  }

  // 2. .env 与 .env.example 一致性
  const envPath = resolve(rootDir, '.env')
  const examplePath = resolve(rootDir, '.env.example')
  if (!existsSync(envPath)) {
    fail('缺少 .env 文件', '请先运行 pnpm setup 或复制 .env.example')
    process.exitCode = 1
    return
  }

  const exampleVars = parseDotEnv(readFileSync(examplePath, 'utf8'))
  const envVars = { ...parseDotEnv(readFileSync(envPath, 'utf8')), ...process.env }
  const missingKeys = Object.keys(exampleVars).filter((k) => !(k in envVars))
  if (missingKeys.length === 0) {
    pass('.env 配置完整性', `已覆盖全部 ${Object.keys(exampleVars).length} 项键`)
  } else {
    fail('.env 缺少配置项', missingKeys.join(', '))
  }

  // 3. PostgreSQL 18 与非特权角色检查
  if (envVars.DATABASE_URL) {
    let postgres
    try {
      const mod = await importFromApi('postgres')
      postgres = mod.default
    } catch (error) {
      fail('无法加载 postgres 驱动', error instanceof Error ? error.message : String(error))
    }

    if (postgres) {
      try {
        const sql = postgres(envVars.DATABASE_URL, { max: 1, connect_timeout: 3 })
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

          const roleRows = await sql`
            SELECT rolname, rolsuper, rolbypassrls
            FROM pg_roles
            WHERE rolname = current_user
          `
          const role = roleRows[0]
          if (role && role.rolsuper === false && role.rolbypassrls === false) {
            pass('非特权运行角色校验', `${role.rolname}（rolsuper=false, rolbypassrls=false）`)
          } else if (strictMode) {
            fail(
              '运行账号权限过高',
              `${role?.rolname ?? 'unknown'} 必须禁用 SUPERUSER 与 BYPASSRLS`,
            )
          } else {
            warn(
              '运行账号权限过高',
              `${role?.rolname ?? 'unknown'} 建议禁用 SUPERUSER 与 BYPASSRLS`,
            )
          }
        } finally {
          await sql.end()
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (strictMode) {
          fail('PostgreSQL 未连接', msg)
        } else {
          warn('PostgreSQL 未连接', msg)
        }
      }
    }
  }

  // 4. Redis 连通性
  if (envVars.REDIS_URL) {
    let Redis
    try {
      const mod = await importFromApi('ioredis')
      Redis = mod.default
    } catch (error) {
      fail('无法加载 ioredis 驱动', error instanceof Error ? error.message : String(error))
    }

    if (Redis) {
      try {
        const redis = new Redis(envVars.REDIS_URL, {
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
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (strictMode) {
          fail('Redis 未连接', msg)
        } else {
          warn('Redis 未连接', msg)
        }
      }
    }
  }

  // 5. 安全扫描工具检查
  for (const tool of ['gitleaks', 'osv-scanner']) {
    const check = spawnSync(tool, ['--version'], { encoding: 'utf8' })
    if (!check.error && check.status === 0) {
      pass(`安全工具 ${tool}`, check.stdout.trim().split('\n')[0] ?? '已安装')
    } else {
      warn(
        `未安装 ${tool}`,
        tool === 'gitleaks' ? '安装后可启用提交前密钥扫描' : '可安装后手动扫描依赖漏洞',
      )
    }
  }

  console.log('')
  if (failures > 0) {
    console.error(`体检未通过：共 ${failures} 项严重问题。`)
    process.exitCode = 1
  } else {
    console.log('✓ 环境体检通过。')
  }
}

main().catch((error) => {
  console.error(`✗ doctor 执行异常：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
