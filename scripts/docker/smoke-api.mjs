import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import process from 'node:process'

const image = process.argv[2]
if (!image) {
  throw new Error('用法：node scripts/docker/smoke-api.mjs <最终 API 镜像>')
}

const suffix = randomUUID().slice(0, 12)
const network = `verluma-smoke-${suffix}`
const postgres = `verluma-smoke-pg-${suffix}`
const redis = `verluma-smoke-redis-${suffix}`
const api = `verluma-smoke-api-${suffix}`
const containers = [api, redis, postgres]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function docker(args, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout.on('data', (data) => {
      stdout += data
    })
    child.stderr.on('data', (data) => {
      stderr += data
    })
    child.on('error', reject)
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
  })
}

async function until(label, timeoutMs, check) {
  const deadline = performance.now() + timeoutMs
  let lastError
  while (performance.now() < deadline) {
    try {
      // 轮询必须等待前一次探测结束，避免积压健康检查请求。
      // oxlint-disable-next-line no-await-in-loop
      const result = await check()
      if (result) {
        return result
      }
    } catch (error) {
      lastError = error
    }
    // oxlint-disable-next-line no-await-in-loop
    await sleep(150)
  }
  throw new Error(`${label} 超时（${timeoutMs}ms）${lastError ? `：${lastError.message}` : ''}`)
}

async function inspect(name, format) {
  return docker(['inspect', '--format', format, name], 5_000)
}

async function waitHealthy(name) {
  await until(`${name} 健康检查`, 45_000, async () => {
    const status = await inspect(name, '{{.State.Health.Status}}')
    if (status === 'unhealthy') {
      throw new Error(`${name} 健康检查失败`)
    }
    return status === 'healthy'
  })
}

async function readReady() {
  const output = await docker(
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
  return JSON.parse(output)
}

async function main() {
  await docker(['network', 'create', network])
  await docker(
    [
      'run',
      '-d',
      '--name',
      postgres,
      '--network',
      network,
      '--health-cmd',
      'pg_isready -U postgres -d verluma',
      '--health-interval',
      '1s',
      '--health-timeout',
      '2s',
      '--health-retries',
      '20',
      '-e',
      'POSTGRES_PASSWORD=postgres',
      '-e',
      'POSTGRES_DB=verluma',
      'postgres:18-alpine',
    ],
    180_000,
  )
  await docker(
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
  await Promise.all([waitHealthy(postgres), waitHealthy(redis)])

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
  await docker(
    [
      'run',
      '-d',
      '--name',
      api,
      '--network',
      network,
      '-e',
      'APP_ROLE=api',
      '-e',
      'APP_PUBLIC_URL=http://localhost:3000',
      '-e',
      'ADMIN_ORIGIN=http://localhost:5173',
      '-e',
      `DATABASE_URL=postgres://postgres:postgres@${postgres}:5432/verluma`,
      '-e',
      `DATABASE_MIGRATE_URL=postgres://postgres:postgres@${postgres}:5432/verluma`,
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
      image,
    ],
    60_000,
  )
  await until('API /readyz=200', 60_000, async () => {
    if ((await inspect(api, '{{.State.Running}}')) !== 'true') {
      throw new Error('API 容器在就绪前退出')
    }
    const ready = await readReady()
    return ready.code === 200 && ready.body.status === 'ok'
  })
  process.stdout.write('✓ 最终 API 镜像已启动，/readyz=200\n')

  // Docker CLI 可能等容器停完才返回，信号发送与摘流探测须并行。
  const termination = docker(['kill', '--signal=TERM', api], 30_000).then(
    () => undefined,
    (error) => error,
  )
  await until('摘流窗口 /readyz=503 draining', 4_000, async () => {
    const ready = await readReady()
    return ready.code === 503 && ready.body.status === 'draining'
  })
  const terminationError = await termination
  if (terminationError) {
    throw terminationError
  }
  process.stdout.write('✓ SIGTERM 后摘流窗口 /readyz=503 draining\n')

  await until('API 正常退出', 30_000, async () => {
    const state = await inspect(api, '{{.State.Status}} {{.State.ExitCode}}')
    if (state.startsWith('exited ')) {
      if (state !== 'exited 0') {
        throw new Error(`API 退出状态异常：${state}`)
      }
      return true
    }
    return false
  })
  process.stdout.write('✓ API 正常退出，exitCode=0\n')
}

try {
  await main()
} catch (error) {
  process.stderr.write(`✗ API 镜像冒烟检查失败：${error.message}\n`)
  try {
    process.stderr.write(
      `API 容器状态：${await inspect(api, '{{.State.Status}} {{.State.ExitCode}}')}\n`,
    )
  } catch (inspectError) {
    process.stderr.write(`无法读取 API 容器状态：${inspectError.message}\n`)
  }
  const logs = await Promise.allSettled(
    containers.map((name) => docker(['logs', '--tail', '100', name], 5_000)),
  )
  logs.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      process.stderr.write(`--- ${containers[index]} ---\n${result.value}\n`)
    }
  })
  process.exitCode = 1
} finally {
  const removed = await Promise.allSettled(
    containers.map((name) => docker(['rm', '-fv', name], 10_000)),
  )
  removed.forEach((result, index) => {
    if (result.status === 'rejected' && !/No such container/i.test(result.reason.message)) {
      process.stderr.write(`✗ 清理容器 ${containers[index]} 失败：${result.reason.message}\n`)
      process.exitCode = 1
    }
  })
  try {
    await docker(['network', 'rm', network], 10_000)
  } catch (error) {
    if (!/No such network|not found/i.test(error.message)) {
      process.stderr.write(`✗ 清理网络 ${network} 失败：${error.message}\n`)
      process.exitCode = 1
    }
  }
}
