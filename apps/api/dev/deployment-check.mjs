import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createHistogram } from 'node:perf_hooks'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv } from 'node:util'

import { base32 } from '@better-auth/utils/base32'
import { createOTP } from '@better-auth/utils/otp'

const { chromium } = createRequire(new URL('../../admin/package.json', import.meta.url))(
  '@playwright/test',
)
const report = (...items) => process.stdout.write(items.join(' ') + '\n')
// 由模板按模块裁剪导入。保留的验收缺文件或依赖时必须失败。
const checks = new Map()
// module:ops
checks.set('ops', (await import('./deployment-check/ops.mjs')).checkOps)
// endmodule
// module:departments
checks.set('departments', (await import('./deployment-check/departments.mjs')).checkDepartments)
// endmodule
// module:approvals
checks.set('approvals', (await import('./deployment-check/approvals.mjs')).checkApprovals)
// endmodule
// module:exports
checks.set('transfers', (await import('./deployment-check/transfers.mjs')).checkTransfers)
// endmodule
for (const check of checks.values()) {
  assert.equal(typeof check, 'function')
}
if (process.argv[2] === '--plan') {
  report('core', ...checks.keys())
  process.exit(0)
}
const config = process.argv[2]
assert.ok(
  config && process.argv.includes('--isolated'),
  '仅限一次性测试环境，传入独立部署的 deploy.env 和 --isolated',
)
const env = parseEnv(await readFile(config, 'utf8'))
const origin = new URL(env.ADMIN_ORIGIN)
const storage = new URL(env.S3_ENDPOINT)
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname) && origin.protocol === 'https:')
assert.ok(
  ['localhost', '127.0.0.1', 's3.vl.test'].includes(storage.hostname) &&
    storage.protocol === 'https:',
)
assert.ok(env.SEED_SUPER_ADMIN_PASSWORD)
const minutes = Number(process.env.VERLUMA_DEPLOYMENT_SOAK_MINUTES ?? 0)
assert.ok(Number.isSafeInteger(minutes) && minutes >= 0 && minutes <= 10080)
const browser = await chromium.launch({
  channel: 'chromium',
  args: ['--host-resolver-rules=MAP s3.vl.test 127.0.0.1', '--no-proxy-server'],
})
const external = new Set()
// 一次性隔离部署仅在本进程内保留新凭据，后续上下文继续走真实两步验证。
const replacement = randomUUID()
let authenticator
async function verifyTotp(page, root) {
  await root.locator('[autocomplete=one-time-code]').fill(await authenticator.totp())
  const [verified] = await Promise.all([
    page.waitForResponse('**/api/auth/two-factor/verify-totp'),
    root.locator('form button[type=submit]').first().click(),
  ])
  assert.equal(verified.status(), 200)
}
async function enroll(page) {
  const change = page.getByRole('dialog', { name: '请先修改密码' })
  await change.getByLabel('当前密码', { exact: true }).fill(env.SEED_SUPER_ADMIN_PASSWORD)
  await change.getByLabel('新密码', { exact: true }).fill(replacement)
  await change.getByLabel('确认新密码', { exact: true }).fill(replacement)
  await change.getByRole('button', { name: '确认修改' }).click()
  const setup = page.getByRole('dialog', { name: '请先开启两步验证' })
  await setup.locator('[autocomplete=current-password]').fill(replacement)
  const [enabled] = await Promise.all([
    page.waitForResponse('**/api/auth/two-factor/enable'),
    setup.locator('form button[type=submit]').click(),
  ])
  assert.equal(enabled.status(), 200)
  const secret = new URL((await enabled.json()).totpURI).searchParams.get('secret')
  assert.ok(secret)
  authenticator = createOTP(base32.decode(secret))
  await verifyTotp(page, setup)
  await setup.waitFor({ state: 'hidden' })
}
async function login() {
  const context = await browser.newContext({
    baseURL: origin.origin,
    ignoreHTTPSErrors: true,
    locale: 'zh-CN',
    serviceWorkers: 'block',
  })
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (
      ![origin.origin, storage.origin].includes(url.origin) &&
      ['http:', 'https:'].includes(url.protocol)
    ) {
      external.add(url.origin)
      return route.abort()
    }
    return route.continue()
  })
  const page = await context.newPage()
  const failures = []
  page.on('response', (response) => {
    const url = new URL(response.url())
    if (response.status() >= 400) {
      failures.push([url.pathname, response.status()])
    }
  })
  page.on('requestfailed', (request) => {
    failures.push([new URL(request.url()).pathname, request.failure()?.errorText])
  })
  page.on('pageerror', (error) => failures.push(['脚本异常', error.name]))
  const username = page.locator('[autocomplete=username]')
  async function openSignIn() {
    const response = await page.goto('/sign-in', { waitUntil: 'domcontentloaded' })
    assert.ok(response?.ok(), '登录页响应异常 ' + response?.status())
    await username.waitFor({ state: 'visible' })
  }
  try {
    // 冷恢复后仅重试一次页面加载，避免重复提交登录请求。
    try {
      await openSignIn()
    } catch (error) {
      report('首次加载登录页失败，准备重试', error.name, JSON.stringify(failures))
      await delay(1000)
      await openSignIn()
    }
    await username.fill('admin')
    await page
      .locator('[autocomplete=current-password]')
      .fill(authenticator ? replacement : env.SEED_SUPER_ADMIN_PASSWORD)
    const [sign] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/auth/sign-in/username'), {
        timeout: 60000,
      }),
      page.locator('form button[type=submit]').first().click(),
    ])
    assert.equal(sign.status(), 200)
    if (authenticator) {
      assert.equal((await sign.json()).twoFactorRedirect, true)
      await verifyTotp(page, page)
    }
    await page.waitForURL(
      (url) =>
        url.origin === origin.origin && ['/', '/dashboard', '/ai-agent'].includes(url.pathname),
      { timeout: 60000 },
    )
    if (!authenticator) {
      await enroll(page)
    }
  } catch (error) {
    process.stderr.write(
      '登录失败 ' + JSON.stringify({ failures, external: Array.from(external) }) + '\n',
    )
    throw error
  }
  return page
}
async function rpc(page, method, input, status = 200) {
  const result = await page.evaluate(
    async ({ method, input }) => {
      const response = await fetch('/api/rpc/admin/' + method, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: input }),
      })
      const body = await response.json()
      return { status: response.status, data: body.json }
    },
    { method, input },
  )
  assert.equal(
    result.status,
    status,
    method + ' HTTP ' + result.status + ' ' + (result.data?.code ?? ''),
  )
  return result.data
}
async function upload(page, method, input, body) {
  const signed = await rpc(page, method, {
    ...input,
    mimeType: input.mimeType ?? 'text/csv',
    sizeBytes: Buffer.byteLength(body),
  })
  const result = await page.evaluate(
    async ({ signed, encoded }) => {
      const body = Uint8Array.fromBase64(encoded)
      const put = () =>
        fetch(signed.uploadUrl, { method: signed.method, headers: signed.headers, body })
      const response = await put()
      return {
        status: response.status,
        etag: response.headers.get('etag'),
        again: (await put()).status,
      }
    },
    { signed, encoded: Buffer.from(body).toString('base64') },
  )
  assert.equal(result.status, 200)
  assert.ok(result.etag)
  assert.equal(result.again, 412)
  return signed
}
async function download(page, signed) {
  const result = await page.evaluate(async (url) => {
    const response = await fetch(url)
    return { status: response.status, text: await response.text() }
  }, signed.downloadUrl)
  assert.equal(result.status, 200)
  return result.text
}
async function scenario() {
  const a = await login()
  const b = await login()
  const { items } = await rpc(a, 'auth/listSessions')
  assert.ok(items.some((session) => session.isCurrent))
  const current = (await rpc(b, 'auth/listSessions')).items.find((session) => session.isCurrent)
  assert.ok(items.some((session) => session.id === current.id && !session.isCurrent))
  await rpc(a, 'auth/revokeSession', { id: current.id })
  await rpc(b, 'auth/me', undefined, 401)
  await b.context().close()
  report('两次登录和跨会话吊销通过')
  await rpc(a, 'auth/presignAvatarUpload', { mimeType: 'image/png', sizeBytes: 10 }, 422)
  await a.evaluate(
    (events) =>
      new Promise((resolve, reject) => {
        const source = new EventSource('/api/events/stream')
        window.testEvents = []
        const timer = setTimeout(() => reject(new Error('SSE 未就绪')), 20000)
        source.addEventListener('connected', () => {
          clearTimeout(timer)
          resolve()
        })
        for (const name of events) {
          source.addEventListener(name, (event) => window.testEvents.push([name, event.data]))
        }
      }),
    checks.has('transfers') ? ['export.completed', 'import.completed'] : [],
  )
  const text = 'key,value\ncheck,' + randomUUID() + '\n'
  const file = await upload(
    a,
    'resources/presignUpload',
    {
      originalName: 'check.csv',
      visibility: 'private',
      checksumSha256: createHash('sha256').update(text).digest('hex'),
    },
    text,
  )
  await rpc(a, 'resources/confirmUpload', { id: file.resourceId })
  assert.equal(
    await download(a, await rpc(a, 'resources/presignDownload', { id: file.resourceId })),
    text,
  )
  report('预签名直传、拒绝覆盖、确认、私有下载通过')
  const helpers = { rpc, report, upload, download }
  await checks.get('ops')?.(a, helpers, env.STATE_PROVIDER)
  const departmentCode = await checks.get('departments')?.(a, helpers)
  await checks.get('approvals')?.(a, helpers, departmentCode, checks.has('transfers'))
  await checks.get('transfers')?.(a, helpers, departmentCode)
  const logout = await a.evaluate(
    async () =>
      (
        await fetch('/api/auth/sign-out', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
  )
  assert.equal(logout, 200)
  await rpc(a, 'auth/me', undefined, 401)
  await a.context().close()
  assert.deepEqual([...external], [])
  report('无外部 HTTP 请求', env.STATE_PROVIDER, env.STORAGE_PROVIDER, env.API_ROLE)
}
try {
  const histogram = createHistogram()
  const until = performance.now() + minutes * 60000
  async function run() {
    const started = performance.now()
    await scenario()
    histogram.record(Math.max(1, Math.round(performance.now() - started)))
    report(
      '本轮部署验收耗时（毫秒）',
      JSON.stringify({
        completed: histogram.count,
        p50: histogram.percentile(50),
        p95: histogram.percentile(95),
        p99: histogram.percentile(99),
        max: histogram.max,
      }),
    )
    // 每分钟最多启动一轮，防止合成登录耗尽单来源窗口。首个异常保留现场日志并立即失败。
    if (performance.now() < until) {
      await delay(
        Math.min(Math.max(0, started + 60000 - performance.now()), until - performance.now()),
      )
      if (performance.now() < until) {
        await run()
      }
    }
  }
  await run()
} finally {
  await browser.close()
}
