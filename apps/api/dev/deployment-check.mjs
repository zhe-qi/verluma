import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createHistogram } from 'node:perf_hooks'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv } from 'node:util'

const { chromium } = createRequire(new URL('../../admin/package.json', import.meta.url))(
  '@playwright/test',
)
const report = (...items) => process.stdout.write(items.join(' ') + '\n')
const config = process.argv[2]
assert.ok(
  config && process.argv.includes('--isolated'),
  '仅限一次性测试环境，传入独立部署的 deploy.env 和 --isolated',
)
const env = parseEnv(await readFile(config, 'utf8'))
const origin = new URL(env.ADMIN_ORIGIN)
const storage = new URL(env.S3_ENDPOINT)
assert.ok(['localhost', '127.0.0.1'].includes(origin.hostname) && origin.protocol === 'https:')
assert.ok(['localhost', '127.0.0.1', 's3.vl.test'].includes(storage.hostname))
assert.ok(env.SEED_SUPER_ADMIN_PASSWORD)
const minutes = Number(process.env.VERLUMA_DEPLOYMENT_SOAK_MINUTES ?? 0)
assert.ok(Number.isSafeInteger(minutes) && minutes >= 0 && minutes <= 10080)
const browser = await chromium.launch({
  channel: 'chromium',
  args: ['--host-resolver-rules=MAP s3.vl.test 127.0.0.1', '--no-proxy-server'],
})
const external = new Set()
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
  await page.goto('/sign-in', { waitUntil: 'domcontentloaded' })
  await page.locator('[autocomplete=username]').fill('admin')
  await page.locator('[autocomplete=current-password]').fill(env.SEED_SUPER_ADMIN_PASSWORD)
  const sign = page.waitForResponse(
    (response) => response.url().endsWith('/api/auth/sign-in/username'),
    { timeout: 60000 },
  )
  await page.locator('form button[type=submit]').first().click()
  try {
    assert.equal((await sign).status(), 200)
    await page.waitForURL(origin.origin + '/', { timeout: 60000 })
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
    mimeType: 'text/csv',
    sizeBytes: Buffer.byteLength(body),
  })
  const result = await page.evaluate(
    async ({ signed, body }) => {
      const put = () =>
        fetch(signed.uploadUrl, { method: signed.method, headers: signed.headers, body })
      const response = await put()
      return {
        status: response.status,
        etag: response.headers.get('etag'),
        again: (await put()).status,
      }
    },
    { signed, body },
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
async function job(page, domain, input) {
  const { id } = await rpc(page, domain + '/create', input)
  const deadline = performance.now() + 120000
  async function wait() {
    const detail = await rpc(page, domain + '/getById', { id })
    if (['pending', 'running'].includes(detail.status) && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      return wait()
    }
    assert.equal(detail.status, 'succeeded', domain + ' ' + detail.status)
    return detail
  }
  const detail = await wait()
  await page.waitForFunction(
    ({ domain, id }) =>
      window.testEvents.some(
        ([name, data]) => name === domain.slice(0, -1) + '.completed' && data.includes(id),
      ),
    { domain, id },
    { timeout: 15000 },
  )
  report(domain, '任务成功且收到 SSE')
  return detail
}
async function approveExport(page) {
  const { user } = await rpc(page, 'auth/me')
  const step = (id, config, x) => ({ id, title: '部署验收', position: { x, y: 0 }, config })
  const draft = await rpc(page, 'approvals/saveDraft', {
    key: 'test.' + randomUUID(),
    name: '部署验收',
    businessType: 'export.users.full',
    expectedRevision: 0,
    graph: {
      version: 3,
      steps: [
        step('start', { kind: 'start' }, 0),
        step(
          'review',
          { kind: 'approval', role: '', assignment: { kind: 'people', ids: [user.id] }, quorum: 1 },
          250,
        ),
        step('yes', { kind: 'end', result: 'approved' }, 500),
        step('no', { kind: 'end', result: 'rejected' }, 750),
      ],
      transitions: [
        { source: 'start', target: 'review', outcome: 'next' },
        { source: 'review', target: 'yes', outcome: 'approve' },
        { source: 'review', target: 'no', outcome: 'reject' },
      ],
    },
  })
  await rpc(page, 'approvals/publish', { id: draft.id, expectedRevision: draft.revision })
  await rpc(page, 'approvals/setActive', {
    id: draft.id,
    expectedRevision: draft.revision + 1,
    active: true,
  })
  const { id } = await rpc(page, 'approvals/start', { definitionId: draft.id, businessId: user.id })
  const before = await rpc(page, 'approvals/detail', { id })
  assert.ok(before.canVote && before.currentNodeId)
  await rpc(page, 'approvals/vote', { id, nodeId: before.currentNodeId, decision: 'approve' })
  const deadline = performance.now() + 60000
  async function waitForExecution() {
    const result = await rpc(page, 'approvals/detail', { id })
    // 投票事务只落节点和 outbox，实例由 Worker 消费信号后推进。
    assert.ok(['pending', 'approved'].includes(result.status))
    assert.notEqual(result.executionStatus, 'failed')
    if (result.executionStatus === 'succeeded') {
      assert.equal(result.status, 'approved')
      assert.equal(result.events.filter((event) => event.kind === 'voted').length, 1)
      assert.equal(result.events.filter((event) => event.kind === 'executionSucceeded').length, 1)
      report('审批发布、投票及执行成功')
      return
    }
    assert.ok(performance.now() < deadline, '等待审批执行超时')
    await delay(1000)
    return waitForExecution()
  }
  await waitForExecution()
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
  const overview = await rpc(a, 'ops/cacheOverview')
  assert.equal(overview.mode, env.STATE_PROVIDER)
  const change = await rpc(a, 'ops/invalidateAuthzCache')
  assert.equal(change.previousVersion, overview.authzVersion)
  assert.equal(change.currentVersion, overview.authzVersion + 1)
  assert.equal((await rpc(a, 'ops/cacheOverview')).authzVersion, change.currentVersion)
  await rpc(a, 'auth/presignAvatarUpload', { mimeType: 'image/png', sizeBytes: 10 }, 422)
  await a.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const source = new EventSource('/api/events/stream')
        window.testEvents = []
        const timer = setTimeout(() => reject(new Error('SSE 未就绪')), 20000)
        source.addEventListener('connected', () => {
          clearTimeout(timer)
          resolve()
        })
        for (const name of ['export.completed', 'import.completed']) {
          source.addEventListener(name, (event) => window.testEvents.push([name, event.data]))
        }
      }),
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
  const exported = await job(a, 'exports', { jobType: 'dicts', format: 'csv' })
  const csv = await download(a, await rpc(a, 'exports/presignDownload', { id: exported.id }))
  assert.ok(csv.length)
  const depts = await rpc(a, 'departments/list', { status: 'active', limit: 1 })
  const dept =
    depts.items[0] ??
    (await rpc(a, 'departments/create', {
      code: 'ISOLATED',
      name: '验收测试',
      status: 'active',
      sortOrder: 0,
    }))
  const template = await rpc(a, 'imports/downloadTemplate', { jobType: 'users', format: 'csv' })
  const header = Buffer.from(template.contentBase64, 'base64').toString().split(/\r?\n/)[0]
  const user = 'trial' + randomUUID().slice(0, 8)
  const body =
    header +
    '\r\n' +
    [
      user,
      '验收测试',
      user + '@example.test',
      randomUUID() + 'aA1!',
      dept.code,
      '',
      'disabled',
    ].join(',') +
    '\r\n'
  const signed = await upload(
    a,
    'imports/presignUpload',
    { jobType: 'users', filename: 'users.csv' },
    body,
  )
  const input = {
    jobType: 'users',
    originalFilename: 'users.csv',
    sourceObjectKey: signed.objectKey,
  }
  const valid = await rpc(a, 'imports/validateSource', input)
  assert.equal(valid.validatedRows, 1, JSON.stringify(valid.issues.map((i) => i.field)))
  const imported = await job(a, 'imports', {
    ...input,
    validationId: valid.validationId,
    confirmedRows: 1,
  })
  assert.equal(imported.successRows, 1)
  await approveExport(a)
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
  report('无外部 HTTP 请求', overview.mode, env.STORAGE_PROVIDER, env.API_ROLE)
}
try {
  const histogram = createHistogram()
  const until = performance.now() + minutes * 60000
  async function run() {
    const started = performance.now()
    await scenario()
    histogram.record(Math.max(1, Math.round(performance.now() - started)))
    report(
      '完整业务链耗时（毫秒）',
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
