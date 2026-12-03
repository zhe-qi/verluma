import assert from 'node:assert/strict'
import { setInterval } from 'node:timers/promises'

import { resolveDevApi } from './api-endpoint.ts'

const password = process.env.SMOKE_ADMIN_PASSWORD
assert.ok(password, '请通过 SMOKE_ADMIN_PASSWORD 提供测试账号密码')
const publicUrl = new URL(process.env.APP_PUBLIC_URL ?? 'http://localhost:3000')
const target = ['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname)
  ? (await resolveDevApi(publicUrl.origin)).origin
  : publicUrl.origin
const origin = process.env.ADMIN_ORIGIN ?? publicUrl.origin

const login = await fetch(target + '/api/auth/sign-in/username', {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin, 'x-captcha-token': 'stub-captcha-token' },
  body: JSON.stringify({ username: process.env.SMOKE_ADMIN_USERNAME ?? 'admin', password }),
  signal: AbortSignal.timeout(10_000),
})
assert.ok(login.ok, `测试账号登录失败（HTTP ${login.status}）`)
const cookie = login.headers
  .getSetCookie()
  .map((value) => value.split(';')[0])
  .join('; ')
assert.ok(cookie, '登录响应缺少会话 Cookie')

async function rpc(method, input) {
  const res = await fetch(`${target}/api/rpc/admin/exports/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, cookie },
    body: JSON.stringify({ json: input }),
    signal: AbortSignal.timeout(10_000),
  })
  assert.ok(res.ok, `exports.${method} 调用失败（HTTP ${res.status}）`)
  return (await res.json()).json
}

const { id } = await rpc('create', { jobType: 'dicts', format: 'csv' })
let job = await rpc('getById', { id })
for await (const input of setInterval(500, { id }, { signal: AbortSignal.timeout(90_000) })) {
  if (!['pending', 'running'].includes(job.status)) {
    break
  }
  job = await rpc('getById', input)
}
assert.equal(job.status, 'succeeded', `导出 ${id} 结束状态为 ${job.status}`)
assert.ok(job.resourceId)
const download = await rpc('presignDownload', { id })
assert.equal(download.resourceId, job.resourceId)
const file = await fetch(download.downloadUrl, { signal: AbortSignal.timeout(15_000) })
assert.ok(file.ok, `下载导出文件失败（HTTP ${file.status}）`)
const csv = Buffer.from(await file.arrayBuffer())
assert.equal(csv.subarray(0, 3).toString('hex'), 'efbbbf')
assert.match(csv.subarray(3).toString('utf8'), /^编码,名称,状态,排序号,创建时间/)
console.log(`✓ 字典导出 ${id} 已完成，成功下载 ${job.rowCount} 行、${csv.length} 字节的 CSV`)
