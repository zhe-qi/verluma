import assert from 'node:assert/strict'
import process from 'node:process'

import { Effect } from 'effect'

import { runScript, tryAsync, trySync } from '../effect-script.ts'
import { resolveDevApi } from './api-endpoint.ts'

interface ExportJob {
  id: string
  status: string
  rowCount: number
  resourceId?: string
}

interface ExportDownload {
  resourceId: string
  downloadUrl: string
}

const main = Effect.gen(function* () {
  const password = process.env.SMOKE_ADMIN_PASSWORD
  if (!password) {
    return yield* Effect.fail('请通过 SMOKE_ADMIN_PASSWORD 提供测试账号密码')
  }
  const publicUrl = yield* trySync(
    () => new URL(process.env.APP_PUBLIC_URL ?? 'http://localhost:3000'),
  )
  const target = ['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname)
    ? (yield* tryAsync(() => resolveDevApi(publicUrl.origin))).origin
    : publicUrl.origin
  const origin = process.env.ADMIN_ORIGIN ?? publicUrl.origin

  const login = yield* tryAsync((signal) =>
    fetch(target + '/api/auth/sign-in/username', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        'x-captcha-token': 'stub-captcha-token',
      },
      body: JSON.stringify({ username: process.env.SMOKE_ADMIN_USERNAME ?? 'admin', password }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }),
  )
  if (!login.ok) {
    return yield* Effect.fail(`测试账号登录失败（HTTP ${login.status}）`)
  }
  const cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
  if (!cookie) {
    return yield* Effect.fail('登录响应缺少会话 Cookie')
  }

  const rpc = <A>(method: string, input: object) =>
    tryAsync(async (signal) => {
      const res = await fetch(`${target}/api/rpc/admin/exports/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie },
        body: JSON.stringify({ json: input }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      })
      assert.ok(res.ok, `exports.${method} 调用失败（HTTP ${res.status}）`)
      const result: unknown = await res.json()
      assert.ok(
        result && typeof result === 'object' && 'json' in result,
        `exports.${method} 响应缺少 json 字段`,
      )
      return result.json as A
    })

  const { id } = yield* rpc<Pick<ExportJob, 'id'>>('create', { jobType: 'dicts', format: 'csv' })
  const getById = rpc<ExportJob>('getById', { id })
  const job = yield* Effect.gen(function* () {
    let current = yield* getById
    while (current.status === 'pending' || current.status === 'running') {
      yield* Effect.sleep(500)
      current = yield* getById
    }
    return current
  }).pipe(Effect.timeout(90_000))
  yield* trySync(() => {
    assert.equal(job.status, 'succeeded', `导出 ${id} 结束状态为 ${job.status}`)
    assert.ok(job.resourceId)
  })
  const download = yield* rpc<ExportDownload>('presignDownload', { id })
  const csv = yield* tryAsync(async (signal) => {
    assert.equal(download.resourceId, job.resourceId)
    const file = await fetch(download.downloadUrl, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    })
    assert.ok(file.ok, `下载导出文件失败（HTTP ${file.status}）`)
    return Buffer.from(await file.arrayBuffer())
  })
  yield* trySync(() => {
    assert.equal(csv.subarray(0, 3).toString('hex'), 'efbbbf')
    assert.match(csv.subarray(3).toString('utf8'), /^编码,名称,状态,排序号,创建时间/)
  })
  console.log(`✓ 字典导出 ${id} 已完成，成功下载 ${job.rowCount} 行、${csv.length} 字节的 CSV`)
})

await runScript(main)
