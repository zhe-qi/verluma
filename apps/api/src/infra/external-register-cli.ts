import process from 'node:process'

import { Effect } from 'effect'

import { DbService } from './db.layer.ts'
import { parseExternalRegistrationConfig } from './external-config.ts'
import { registerExternalClients } from './external-register.ts'

// 仅接受本次运维命令显式指定的目标，不加载 .env，也不回退到应用或迁移账户。
const target = URL.parse(process.env.EXTERNAL_REGISTER_DATABASE_URL ?? '')
if (
  !target ||
  !['postgres:', 'postgresql:'].includes(target.protocol) ||
  !target.hostname ||
  !/^\/[^/]+$/.test(target.pathname) ||
  target.hash
) {
  throw new Error('请用 EXTERNAL_REGISTER_DATABASE_URL 指定应用账号的 PostgreSQL 数据库地址')
}

function readConfig() {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length === 1 && args[0] !== '--clear')) {
    throw new Error('预登记不带参数，清空请传 --clear 并显式设置 EXTERNAL_CLIENTS=[]')
  }
  const { NODE_ENV, APP_PUBLIC_URL, ADMIN_ORIGIN, BETTER_AUTH_URL, BETTER_AUTH_SECRET } =
    process.env
  if (
    (NODE_ENV !== 'development' && NODE_ENV !== 'test' && NODE_ENV !== 'production') ||
    !APP_PUBLIC_URL ||
    !ADMIN_ORIGIN ||
    !BETTER_AUTH_URL ||
    !BETTER_AUTH_SECRET ||
    BETTER_AUTH_SECRET.length < 32
  ) {
    throw new Error('缺少有效的应用环境、公开地址、管理台地址、认证地址或认证密钥')
  }
  try {
    return parseExternalRegistrationConfig(
      {
        NODE_ENV,
        APP_PUBLIC_URL,
        ADMIN_ORIGIN,
        BETTER_AUTH_URL,
        BETTER_AUTH_SECRET,
      },
      process.env,
      args.length === 1 ? 'clear' : 'register',
    )
  } catch {
    throw new Error('外部助手配置无效，请核对客户端、允许范围和应用地址。只有 --clear 接受空清单')
  }
}

const config = readConfig()
if (!config) {
  throw new Error('请显式设置 EXTERNAL_ENABLED=true 并配置 EXTERNAL_CLIENTS')
}
try {
  const result = await Effect.runPromise(
    DbService.pipe(
      Effect.flatMap((db) => registerExternalClients(db, config)),
      Effect.provide(DbService.layerPostgres(target.href, { max: 1 })),
    ),
  )
  process.stdout.write(JSON.stringify(result) + '\n')
} catch {
  process.stderr.write('登记失败，请检查数据库连接、迁移状态、资源状态和客户端归属。\n')
  process.exitCode = 1
}
