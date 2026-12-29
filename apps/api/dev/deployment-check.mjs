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
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'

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
    await page.waitForURL(origin.origin + '/', { timeout: 60000 })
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
const acceptedMethods = new Set([
  'exports/create',
  'exports/createUsers',
  'imports/preflight',
  'imports/confirm',
])
async function rpc(page, method, input, status = acceptedMethods.has(method) ? 202 : 200) {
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
async function workbook(page, signed) {
  const encoded = await page.evaluate(async (url) => {
    const response = await fetch(url)
    if (!response.ok) {
      throw new Error('工作簿下载失败 ' + response.status)
    }
    return new Uint8Array(await response.arrayBuffer()).toBase64()
  }, signed.downloadUrl)
  const parts = unzipSync(Buffer.from(encoded, 'base64'))
  assert.ok(parts['xl/workbook.xml'])
  return parts
}
async function waitForStage(page, domain, id, stage) {
  const deadline = performance.now() + 120000
  async function wait() {
    const detail = await rpc(page, domain + '/getById', { id })
    if (detail.stage === stage) {
      return detail
    }
    assert.ok(
      ['pending', 'running'].includes(detail.status) && performance.now() < deadline,
      domain + ' ' + detail.stage + ' ' + detail.status + ' ' + (detail.errorCode ?? ''),
    )
    await delay(500)
    return wait()
  }
  return wait()
}
async function completedJob(page, domain, id, status = 'succeeded') {
  const detail = await waitForStage(page, domain, id, 'done')
  assert.equal(detail.status, status)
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
  const exportJob = await rpc(page, 'exports/create', { jobType: 'users', format: 'xlsx' })
  const frozen = await waitForStage(page, 'exports', exportJob.id, 'approval')
  assert.equal(frozen.status, 'pending')
  assert.equal(frozen.resourceId, null)
  assert.ok(frozen.rowCount > 0)
  const { id } = await rpc(page, 'approvals/start', {
    businessType: 'export.users.full',
    businessId: exportJob.id,
  })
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
  const done = await completedJob(page, 'exports', exportJob.id)
  assert.equal(done.rowCount, frozen.rowCount)
  const files = await workbook(page, await rpc(page, 'exports/presignDownload', { id: done.id }))
  assert.ok(files['xl/worksheets/sheet1.xml'])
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
  const pending = await rpc(a, 'exports/create', { jobType: 'dicts', format: 'csv' })
  const exported = await completedJob(a, 'exports', pending.id)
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
  const newUser = () => [
    'trial' + randomUUID().slice(0, 8),
    '验收测试',
    '',
    randomUUID() + 'aA1!',
    dept.code,
    '',
    'disabled',
  ]
  const preview = async (format, body, mimeType) => {
    const filename = 'users.' + format
    const signed = await upload(
      a,
      'imports/presignUpload',
      { jobType: 'users', filename, mimeType },
      body,
    )
    const accepted = await rpc(a, 'imports/preflight', {
      jobType: 'users',
      originalFilename: filename,
      sourceObjectKey: signed.objectKey,
    })
    assert.equal(accepted.stage, 'preflight')
    const valid = await waitForStage(a, 'imports', accepted.id, 'confirmation')
    assert.equal(valid.validatedRows, 1)
    assert.ok(valid.validationId)
    return valid
  }
  async function confirm(valid, status) {
    const { id } = await rpc(a, 'imports/confirm', {
      id: valid.id,
      validationId: valid.validationId,
      confirmedRows: valid.validatedRows,
    })
    assert.equal(id, valid.id)
    const result = await completedJob(a, 'imports', id, status)
    assert.equal(result.successRows, 1)
    assert.equal(result.checkpoint, valid.totalRows)
    return result
  }

  const template = await rpc(a, 'imports/downloadTemplate', { jobType: 'users', format: 'csv' })
  const header = Buffer.from(template.contentBase64, 'base64').toString().split(/\r?\n/)[0]
  const rejected = newUser()
  rejected[2] = 'invalid-email'
  const csvPreview = await preview(
    'csv',
    [header, newUser().join(','), rejected.join(','), ''].join('\r\n'),
    'text/csv',
  )
  const issues = await rpc(a, 'imports/issues', { id: csvPreview.id, page: 1, pageSize: 10 })
  assert.deepEqual(
    issues.items.map((row) => [row.rowNumber, row.field]),
    [[3, 'email']],
  )
  const imported = await confirm(csvPreview, 'partial_failed')
  assert.equal(imported.reportStatus, 'succeeded')
  const files = await workbook(
    a,
    await rpc(a, 'imports/presignErrorReportDownload', { id: imported.id }),
  )
  assert.ok(files['xl/worksheets/sheet2.xml'])
  const reportText = Object.entries(files)
    .filter(([name]) => name.endsWith('.xml'))
    .map(([, bytes]) => strFromU8(bytes))
    .join('')
  assert.ok(reportText.includes(rejected[0]) && !reportText.includes(rejected[3]))

  // 只修改本次下载的空白模板，在第一张表补一行合成数据。
  const xlsx = await rpc(a, 'imports/downloadTemplate', { jobType: 'users', format: 'xlsx' })
  const parts = unzipSync(Buffer.from(xlsx.contentBase64, 'base64'))
  const sheet = 'xl/worksheets/sheet1.xml'
  const row = newUser()
    .map((value, index) => {
      const escaped = value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
      return (
        '<c r="' +
        String.fromCharCode(65 + index) +
        '2" t="inlineStr"><is><t>' +
        escaped +
        '</t></is></c>'
      )
    })
    .join('')
  const xml = strFromU8(parts[sheet])
  assert.ok(xml.includes('</sheetData>'))
  parts[sheet] = strToU8(xml.replace('</sheetData>', '<row r="2">' + row + '</row></sheetData>'))
  const ready = await preview('xlsx', zipSync(parts), xlsx.mimeType)
  await confirm(ready, 'succeeded')
  const cancel = await preview('csv', [header, newUser().join(',')].join('\r\n'), 'text/csv')
  const cancelled = await rpc(a, 'imports/cancel', { id: cancel.id })
  assert.equal(cancelled.stage, 'cancelled')
  assert.equal(cancelled.successRows, 0)
  report('CSV 和 XLSX 预检、确认、失败报告和取消通过')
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
