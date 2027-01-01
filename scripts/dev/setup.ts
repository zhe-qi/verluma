import { execSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { parseArgs, parseEnv } from 'node:util'

import { Effect } from 'effect'

import { errorMessage, runScript, trySync } from '../effect-script.ts'

const rootDir = process.cwd()
const envPath = resolve(rootDir, '.env')
const envExamplePath = resolve(rootDir, '.env.example')
const usage = '用法：pnpm run setup [--no-docker | --workflows]'

const main = Effect.gen(function* () {
  const { values } = yield* trySync(() =>
    parseArgs({
      options: {
        'no-docker': { type: 'boolean' },
        workflows: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }),
  ).pipe(Effect.mapError(() => new Error(usage)))
  if (values.help) {
    console.log(usage)
    return
  }
  const { 'no-docker': skipDocker, workflows } = values
  if (workflows && skipDocker) {
    return yield* Effect.fail(new Error('--workflows 需要启动本地 Docker 引擎'))
  }
  console.log('==> [1/4] 检查并生成 .env 配置文件...')
  const existing = existsSync(envPath)
  const content = yield* trySync(() => readFileSync(existing ? envPath : envExamplePath, 'utf8'))
  const generated = existing
    ? content
    : content.replace(
        /^BETTER_AUTH_SECRET=.*$/m,
        () => 'BETTER_AUTH_SECRET=' + randomBytes(32).toString('hex'),
      )
  const fileEnv = yield* trySync(() => parseEnv(generated))
  const mode = process.env.NODE_ENV ?? fileEnv.NODE_ENV ?? 'development'
  if (fileEnv.NODE_ENV === 'production' || !['development', 'test'].includes(mode)) {
    return yield* Effect.fail(new Error('setup 仅用于开发和测试库。生产部署请单独运行迁移入口。'))
  }
  if (!existing) {
    yield* trySync(() => writeFileSync(envPath, generated, { flag: 'wx', mode: 0o600 }))
    console.log('✓ 已从 .env.example 生成 .env')
  } else {
    console.log('✓ 已存在 .env，跳过复制')
  }

  const mergedEnv = { ...fileEnv, ...process.env }

  const state = mergedEnv.STATE_PROVIDER ?? 'redis'
  if (
    !['redis', 'postgres'].includes(state) ||
    (state === 'redis' && !mergedEnv.REDIS_URL?.trim())
  ) {
    return yield* Effect.fail(new Error('请核对 STATE_PROVIDER 和 REDIS_URL'))
  }
  const endpoint = URL.parse(mergedEnv.S3_ENDPOINT ?? '')
  const local = endpoint && ['127.0.0.1', 'localhost'].includes(endpoint.hostname)
  const gateway = local && mergedEnv.S3_ACCESS_KEY_ID === 'verluma-dev'
  if (gateway && !skipDocker && endpoint.port !== (mergedEnv.VGW_DEV_PORT || '9000')) {
    return yield* Effect.fail(
      new Error('请将 S3_ENDPOINT 的端口与 VGW_DEV_PORT（默认 9000）保持一致'),
    )
  }
  if (!skipDocker) {
    const services = ['postgres']
    if (state === 'redis') {
      services.push('redis')
    }
    if (gateway) {
      services.push('versitygw')
    }
    if (workflows) {
      services.push('hatchet-lite')
    }
    console.log(`==> [2/4] 启动本地 Docker 服务（${services.join(' / ')}）...`)
    const res = yield* Effect.sync(() =>
      spawnSync('docker', ['compose', 'up', '-d', '--wait', ...services], {
        cwd: rootDir,
        stdio: 'inherit',
      }),
    )
    if (res.status !== 0) {
      return yield* Effect.fail(
        new Error(
          'Docker Compose 启动失败，请确认 Docker Desktop / Daemon 已运行（或使用 --no-docker 跳过）',
        ),
      )
    }
    if (gateway) {
      const user = yield* Effect.sync(() =>
        spawnSync('docker', ['compose', 'run', '--rm', '--no-deps', 'storage-user'], {
          env: mergedEnv,
          cwd: rootDir,
          stdio: 'inherit',
        }),
      )
      if (user.status !== 0) {
        return yield* Effect.fail(new Error('无法初始化网关应用账号'))
      }
    }
    if (workflows && !mergedEnv.HATCHET_CLIENT_TOKEN) {
      const result = yield* Effect.sync(() =>
        spawnSync(
          'docker',
          [
            'compose',
            'exec',
            '-T',
            'hatchet-lite',
            '/hatchet-admin',
            'token',
            'create',
            '--config',
            '/config',
            '--name',
            'verluma-local',
          ],
          { cwd: rootDir, encoding: 'utf8' },
        ),
      )
      const token = result.status === 0 ? result.stdout.trim() : ''
      if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
        return yield* Effect.fail(
          new Error('本地 Hatchet 未能签发 Worker 令牌，请检查 hatchet-lite 容器日志'),
        )
      }
      const settings = {
        HATCHET_PROVIDER: 'real',
        HATCHET_CLIENT_TOKEN: token,
        HATCHET_CLIENT_TLS_STRATEGY: 'none',
        HATCHET_DASHBOARD_URL: 'http://localhost:8888',
      }
      let localEnv = yield* trySync(() => readFileSync(envPath, 'utf8'))
      for (const [key, value] of Object.entries(settings)) {
        const line = new RegExp(`^${key}=.*$`, 'm')
        localEnv = line.test(localEnv)
          ? localEnv.replace(line, () => `${key}=${value}`)
          : `${localEnv.trimEnd()}\n${key}=${value}\n`
      }
      yield* trySync(() => writeFileSync(envPath, localEnv))
      console.log('✓ 已将本地 Hatchet 连接配置写入 .env')
    } else if (workflows && mergedEnv.HATCHET_PROVIDER !== 'real') {
      return yield* Effect.fail(
        new Error(
          '已配置 Hatchet 令牌，请在 .env 将 HATCHET_PROVIDER 设为 real 并核对该令牌的引擎地址',
        ),
      )
    }
  } else {
    console.log('==> [2/4] 已跳过 Docker 启动（--no-docker）')
  }

  console.log('==> [3/4] 执行数据库迁移与中文演示种子初始化...')
  yield* trySync(() =>
    execSync('pnpm --filter @verluma/db db:migrate', {
      cwd: rootDir,
      env: mergedEnv,
      stdio: 'inherit',
    }),
  )
  yield* trySync(() =>
    execSync('pnpm --filter @verluma/db db:seed', {
      cwd: rootDir,
      env: mergedEnv,
      stdio: 'inherit',
    }),
  )

  console.log('==> [4/4] 检查 S3 私有桶与直传 CORS...')
  if (gateway && !skipDocker) {
    const result = yield* Effect.sync(() =>
      spawnSync(process.execPath, ['scripts/deploy/storage/init.mjs'], {
        cwd: rootDir,
        stdio: 'inherit',
        env: {
          ...mergedEnv,
          VGW_ROOT_ACCESS_KEY: 'verluma-root',
          VGW_ROOT_SECRET_KEY: 'dev-only-root-storage-admin',
        },
      }),
    )
    if (result.status !== 0) {
      return yield* Effect.fail(new Error('VersityGW 私有桶初始化失败'))
    }
  } else {
    console.log('使用独立维护的存储，请核对服务状态、私有桶和 CORS。')
  }

  console.log('\n✓ 初始化完成！可运行 pnpm dev 启动前后端。')
})

await runScript(main, (error) => {
  console.error(`\n✗ setup 失败：${errorMessage(error)}`)
})
