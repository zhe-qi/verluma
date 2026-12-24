import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import process from 'node:process'

import { Effect, Fiber } from 'effect'

import { errorMessage, runScript, tryAsync, trySync } from '../effect-script.ts'

const arg = process.argv[2]
if (!arg) {
  throw new Error('用法：node scripts/docker/smoke-api.ts <最终 API 镜像>')
}

const image = arg
const suffix = randomUUID().slice(0, 12)
const network = `verluma-smoke-${suffix}`
const postgres = `verluma-smoke-pg-${suffix}`
const redis = `verluma-smoke-redis-${suffix}`
const api = `verluma-smoke-api-${suffix}`
const containers = [api, redis, postgres]

const docker = (args: string[], timeoutMs = 30_000) =>
  tryAsync(
    (signal) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn('docker', args, { signal, stdio: ['ignore', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        const timer = setTimeout(() => child.kill(), timeoutMs)
        child.stdout.on('data', (data) => {
          stdout += data
        })
        child.stderr.on('data', (data) => {
          stderr += data
        })
        child.on('error', (error) => {
          clearTimeout(timer)
          reject(error)
        })
        child.on('close', (code, signal) => {
          clearTimeout(timer)
          if (code !== 0) {
            reject(
              new Error(
                `docker ${args[0]} 失败（${signal ?? code}）：${stderr.trim() || stdout.trim()}`,
              ),
            )
            return
          }
          resolve((args[0] === 'logs' ? stdout + stderr : stdout).trim())
        })
      }),
  )

const until = Effect.fnUntraced(function* (
  label: string,
  timeoutMs: number,
  check: Effect.Effect<boolean, unknown>,
) {
  const deadline = performance.now() + timeoutMs
  let lastError: unknown
  while (performance.now() < deadline) {
    // 轮询等待前一次探测结束，避免积压健康检查请求。
    const result = yield* Effect.result(check)
    if (result._tag === 'Failure') {
      lastError = result.failure
    } else if (result.success) {
      return
    }
    yield* Effect.sleep(150)
  }
  return yield* Effect.fail(
    new Error(`${label} 超时（${timeoutMs}ms）${lastError ? `：${errorMessage(lastError)}` : ''}`),
  )
})

function inspect(name: string, format: string) {
  return docker(['inspect', '--format', format, name], 5_000)
}

function waitHealthy(name: string) {
  return until(
    `${name} 健康检查`,
    45_000,
    Effect.gen(function* () {
      const status = yield* inspect(name, '{{.State.Health.Status}}')
      if (status === 'unhealthy') {
        return yield* Effect.fail(new Error(`${name} 健康检查失败`))
      }
      return status === 'healthy'
    }),
  )
}

const readReady = Effect.gen(function* () {
  const output = yield* docker(
    [
      'exec',
      api,
      'node',
      '--input-type=module',
      '-e',
      "const response = await fetch('http://127.0.0.1:3000/readyz', { signal: AbortSignal.timeout(1500) }); console.log(JSON.stringify({ code: response.status, body: await response.json() }))",
    ],
    3_000,
  )
  return yield* trySync((): { code: number; body: { status: string } } => JSON.parse(output))
})

const main = Effect.gen(function* () {
  yield* docker(['network', 'create', network])
  yield* docker(
    [
      'run',
      '-d',
      '--name',
      postgres,
      '--network',
      network,
      '--health-cmd',
      'pg_isready -h 127.0.0.1 -U postgres',
      '--health-interval',
      '1s',
      '--health-timeout',
      '2s',
      '--health-retries',
      '20',
      '-e',
      'POSTGRES_PASSWORD=postgres',
      '-e',
      'APP_DB_PASSWORD=smoke_app',
      '-e',
      'OWNER_DB_PASSWORD=smoke_owner',
      '-e',
      'HATCHET_DB_PASSWORD=',
      '-v',
      `${join(import.meta.dirname, '../deploy/compose/init.sql')}:/docker-entrypoint-initdb.d/01-init.sql:ro`,
      'postgres:18-alpine',
    ],
    180_000,
  )
  yield* docker(
    [
      'run',
      '-d',
      '--name',
      redis,
      '--network',
      network,
      '--health-cmd',
      'valkey-cli ping',
      '--health-interval',
      '1s',
      '--health-timeout',
      '2s',
      '--health-retries',
      '20',
      'valkey/valkey:8.1-alpine',
    ],
    180_000,
  )
  yield* Effect.all([waitHealthy(postgres), waitHealthy(redis)], { concurrency: 2 })

  // API 角色不启动 Worker；token 仅供生产配置和 Hatchet 客户端初始化解析。
  const token = [
    Buffer.from('{}').toString('base64url'),
    Buffer.from(
      JSON.stringify({
        sub: randomUUID(),
        server_url: 'http://127.0.0.1:8888',
        grpc_broadcast_address: '127.0.0.1:7077',
      }),
    ).toString('base64url'),
    Buffer.from('smoke').toString('base64url'),
  ].join('.')
  const runtime = [
    '--network',
    network,
    // module:ai
    // 生产模式拒绝默认 Stub。仅满足启动期模型校验，冒烟测试不连接外部模型。
    '-e',
    'AI_PROVIDER=openai-compatible',
    '-e',
    'AI_BASE_URL=http://127.0.0.1:9999/v1',
    '-e',
    'AI_MODEL=smoke',
    '-e',
    'AI_MODEL_CONTEXT_TOKENS=8192',
    '-e',
    'AI_MODEL_MAX_OUTPUT_TOKENS=512',
    '-e',
    `AI_API_KEY=${randomUUID()}`,
    // endmodule
    '-e',
    'APP_PUBLIC_URL=http://localhost:3000',
    '-e',
    'ADMIN_ORIGIN=http://localhost:5173',
    '-e',
    `DATABASE_URL=postgres://verluma_app:smoke_app@${postgres}:5432/verluma`,
    '-e',
    `REDIS_URL=redis://${redis}:6379/0`,
    '-e',
    `BETTER_AUTH_SECRET=${randomBytes(32).toString('hex')}`,
    '-e',
    'BETTER_AUTH_URL=http://localhost:3000',
    '-e',
    'S3_ENDPOINT=http://127.0.0.1:9000',
    '-e',
    'S3_BUCKET=smoke',
    '-e',
    'S3_ACCESS_KEY_ID=smoke',
    '-e',
    'S3_SECRET_ACCESS_KEY=smoke',
    '-e',
    'CAPTCHA_PROVIDER=cap',
    '-e',
    'HATCHET_PROVIDER=real',
    '-e',
    `HATCHET_CLIENT_TOKEN=${token}`,
    '-e',
    'OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318',
  ]
  // 同一份空库先验证两个真实入口都拒绝启动，避免无关的配置错误造成假通过。
  for (const role of ['api', 'worker']) {
    const result = yield* Effect.result(
      docker([
        'run',
        '--rm',
        '--name',
        api,
        ...runtime,
        '-e',
        `APP_ROLE=${role}`,
        image,
        'node',
        role === 'api' ? 'apps/api/dist/server.js' : 'apps/api/dist/worker.js',
      ]),
    )
    if (result._tag !== 'Failure' || !errorMessage(result.failure).includes('未找到迁移记录表')) {
      return yield* Effect.fail(
        new Error(
          `${role} 未按预期拒绝空库：${result._tag === 'Failure' ? errorMessage(result.failure) : '意外成功'}`,
        ),
      )
    }
  }
  yield* docker(
    [
      'run',
      '--rm',
      '--network',
      network,
      '-e',
      `DATABASE_MIGRATE_URL=postgres://verluma_owner:smoke_owner@${postgres}:5432/verluma`,
      '-e',
      'DATABASE_APP_ROLE=verluma_app',
      image,
      'node',
      'apps/api/dist/migrate.js',
    ],
    60_000,
  )
  yield* docker(['run', '-d', '--name', api, ...runtime, '-e', 'APP_ROLE=api', image], 60_000)
  yield* until(
    'API /readyz=200',
    60_000,
    Effect.gen(function* () {
      if ((yield* inspect(api, '{{.State.Running}}')) !== 'true') {
        return yield* Effect.fail(new Error('API 容器在就绪前退出'))
      }
      const ready = yield* readReady
      return ready.code === 200 && ready.body.status === 'ok'
    }),
  )
  process.stdout.write('✓ 最终 API 镜像已启动，/readyz=200\n')
  // module:printing
  // 独立编译自检覆盖资源，这里确认生产服务已挂载路由且要求登录。
  const status = yield* docker([
    'exec',
    api,
    'node',
    '--input-type=module',
    '-e',
    `const response = await fetch('http://127.0.0.1:3000/api/admin/printing/dict-items/pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
      body: '{}',
      signal: AbortSignal.timeout(3000),
    })
    console.log(response.status)`,
  ])
  if (status !== '401') {
    return yield* Effect.fail(new Error(`未登录访问打印路由应返回 401，实际为 ${status}`))
  }
  process.stdout.write('✓ 打印路由已挂载，拒绝未登录请求\n')
  // endmodule

  // Docker CLI 可能等容器停完才返回，信号发送与摘流探测须并行。
  const termination = yield* Effect.forkScoped(docker(['kill', '--signal=TERM', api], 30_000))
  yield* until(
    '摘流窗口 /readyz=503 draining',
    4_000,
    Effect.gen(function* () {
      const ready = yield* readReady
      return ready.code === 503 && ready.body.status === 'draining'
    }),
  )
  yield* Fiber.join(termination)
  process.stdout.write('✓ SIGTERM 后摘流窗口 /readyz=503 draining\n')

  yield* until(
    'API 正常退出',
    30_000,
    Effect.gen(function* () {
      const state = yield* inspect(api, '{{.State.Status}} {{.State.ExitCode}}')
      if (state.startsWith('exited ')) {
        if (state !== 'exited 0') {
          return yield* Effect.fail(new Error(`API 退出状态异常：${state}`))
        }
        return true
      }
      return false
    }),
  )
  process.stdout.write('✓ API 正常退出，exitCode=0\n')
})

const diagnose = Effect.fnUntraced(function* (error: unknown) {
  process.stderr.write(`✗ API 镜像冒烟检查失败：${errorMessage(error)}\n`)
  const state = yield* Effect.result(inspect(api, '{{.State.Status}} {{.State.ExitCode}}'))
  if (state._tag === 'Success') {
    process.stderr.write(`API 容器状态：${state.success}\n`)
  } else {
    process.stderr.write(`无法读取 API 容器状态：${errorMessage(state.failure)}\n`)
  }
  yield* Effect.forEach(
    containers,
    (name) =>
      docker(['logs', '--tail', '100', name], 5_000).pipe(
        Effect.match({
          onSuccess: (output) => process.stderr.write(`--- ${name} ---\n${output}\n`),
          // 镜像启动前失败时容器可能尚不存在。
          onFailure: () => undefined,
        }),
      ),
    { concurrency: 3, discard: true },
  )
})

const cleanup = Effect.gen(function* () {
  yield* Effect.forEach(
    containers,
    (name) =>
      docker(['rm', '-fv', name], 10_000).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            const message = errorMessage(error)
            if (!/No such container/i.test(message)) {
              process.stderr.write(`✗ 清理容器 ${name} 失败：${message}\n`)
              process.exitCode = 1
            }
          }),
        ),
      ),
    { concurrency: 3, discard: true },
  )
  yield* docker(['network', 'rm', network], 10_000).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        const message = errorMessage(error)
        if (!/No such network|not found/i.test(message)) {
          process.stderr.write(`✗ 清理网络 ${network} 失败：${message}\n`)
          process.exitCode = 1
        }
      }),
    ),
  )
})

await runScript(
  Effect.scoped(main).pipe(
    Effect.catch((error) => Effect.as(diagnose(error), 1)),
    Effect.ensuring(cleanup),
  ),
)
