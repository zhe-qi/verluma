// 仅操作本进程创建的独立 Compose 项目和随机端口。任何失败均终止并回收临时资源。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { format, parseArgs, promisify } from 'node:util'
import { gunzip } from 'node:zlib'

import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetBucketPolicyCommand,
  GetObjectCommand,
  ListObjectVersionsCommand,
  PutBucketCorsCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { Effect, Layer, ManagedRuntime } from 'effect'
import postgres from 'postgres'

import { migratePostgres } from '@verluma/db/migrate'

import { initializeStorage } from '../../../scripts/deploy/storage/init.mjs'
import { inventory, migrateStorage } from '../../../scripts/deploy/storage/migrate.mjs'
import {
  removeResource,
  presignResourceUpload,
  confirmResourceUpload,
  presignResourceDownload,
} from '../src/features/resources/service.ts'
import { collectStaleStorageObjects } from '../src/features/resources/tasks.ts'
import { AuditService } from '../src/infra/audit.layer.ts'
import { DbService } from '../src/infra/db.layer.ts'
import { LogArchiveService } from '../src/infra/log-archive.layer.ts'
import { StorageService } from '../src/infra/storage.layer.ts'
import { currentInstant } from '../src/shared/current-instant.ts'
import { ModuleRegistry, createModuleRegistry } from '../src/shared/module-manifest.ts'
import { CurrentActor, CurrentRequestContext } from '../src/shared/request-context.ts'

const output = (...messages) => process.stdout.write(format(...messages) + '\n')
const { values } = parseArgs({
  options: {
    migration: { type: 'boolean' },
    'disk-only': { type: 'boolean' },
    full: { type: 'boolean' },
    browser: { type: 'boolean' },
    hours: { type: 'string' },
    prefill: { type: 'string' },
  },
})
const hours = Number(values.hours ?? 0)
const prefill = Number(values.prefill ?? 0)
assert.ok(Number.isFinite(hours) && hours >= 0 && Number.isSafeInteger(prefill) && prefill >= 0)
const dir = await mkdtemp(resolve(tmpdir(), 'verluma-storage-'))
const project = 'vl-' + randomUUID()
const api =
  process.env.VERLUMA_STORAGE_TEST_API_IMAGE ||
  'debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c'
const gateway =
  'ghcr.io/versity/versitygw:v1.12.0@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158'
const silo =
  'pgsty/silo:RELEASE.2026-11-12T00-00-00Z@sha256:c20d112390b9a9ce8c11b8af95ad35bcaa62f4759663c09c936cd8d2b511f329'
const Bucket = 'verluma-test'
const originServer = createServer((_req, res) => res.end('<html lang="zh"></html>'))
await new Promise((ready) => originServer.listen(0, '127.0.0.1', ready))
const origin = 'http://127.0.0.1:' + originServer.address().port
const env = {
  API_IMAGE: api,
  VGW_IMAGE: gateway,
  VGW_HOST_PORT: '0',
  VGW_VOLUME_ID: randomUUID(),
  VGW_ROOT_ACCESS_KEY: 'storage-root',
  VGW_ROOT_SECRET_KEY: randomUUID(),
  S3_ACCESS_KEY_ID: 'storage-app',
  S3_SECRET_ACCESS_KEY: randomUUID(),
  S3_BUCKET: Bucket,
  S3_REGION: 'us-east-1',
  S3_FORCE_PATH_STYLE: true,
  ADMIN_ORIGIN: origin,
}
const mb = 1024 * 1024
const mimeType = 'application/octet-stream'
const sha = (body) => createHash('sha256').update(body).digest('hex')
const overlay = resolve(dir, 'compose.yml')
const projectDir = resolve(import.meta.dirname, '../../../scripts/deploy')
const compose = (suffix, args) =>
  new Promise((done, reject) => {
    const child = spawn(
      'docker',
      [
        'compose',
        '--project-directory',
        projectDir,
        '--env-file',
        '/dev/null',
        '-p',
        project + suffix,
        '-f',
        resolve(projectDir, 'storage/compose.storage.yml'),
        '-f',
        overlay,
        ...args,
      ],
      { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] },
    )
    let data = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      data += chunk
    })
    child.on('error', reject)
    child.on('close', (code) =>
      code === 0
        ? done(data.trim())
        : reject(new Error('临时容器操作失败 ' + code + ' ' + args.join(' '))),
    )
  })
const run = (suffix, service) => compose(suffix, ['run', '--rm', '--no-deps', '-T', service])
const url = async (suffix, service, port = 7070) =>
  'http://' + (await compose(suffix, ['port', service, String(port)]))
const runtimes = []
function connection(endpoint) {
  const config = { ...env, S3_ENDPOINT: endpoint }
  const runtime = ManagedRuntime.make(StorageService.layerS3(config))
  const client = new S3Client({
    endpoint,
    forcePathStyle: true,
    region: config.S3_REGION,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    credentials: {
      accessKeyId: config.S3_ACCESS_KEY_ID,
      secretAccessKey: config.S3_SECRET_ACCESS_KEY,
    },
  })
  runtimes.push(async () => {
    client.destroy()
    await runtime.dispose()
  })
  return {
    client,
    endpoint,
    config,
    async getStorage() {
      const layer = await runtime.runPromise(StorageService)
      return Object.fromEntries(
        Object.entries(layer).map(([key, fn]) => [
          key,
          (...args) => runtime.runPromise(fn(...args)),
        ]),
      )
    },
  }
}
async function status(response) {
  await response.body?.cancel()
  return response.status
}
function upload(body) {
  return { sizeBytes: body.length, mimeType, checksumSha256: sha(body) }
}
async function put(signed, body) {
  return status(await fetch(signed.uploadUrl, { method: 'PUT', headers: signed.headers, body }))
}
async function browserCheck(storage) {
  const { chromium } = createRequire(new URL('../../admin/package.json', import.meta.url))(
    'playwright',
  )
  const browser = await chromium.launch({ channel: 'chromium' })
  try {
    const page = await browser.newPage()
    await page.goto(origin)
    const body = Buffer.from('Verluma')
    const signed = await storage.presignUpload(upload(body))
    const [code, etag] = await page.evaluate(async (signed) => {
      const res = await fetch(signed.uploadUrl, {
        method: 'PUT',
        headers: signed.headers,
        body: new File(['Verluma'], 'sample.bin'),
      })
      return [res.status, res.headers.get('ETag')]
    }, signed)
    assert.equal(code, 200)
    assert.ok(etag)
    const { downloadUrl } = await storage.presignDownload({ objectKey: signed.objectKey })
    assert.equal(
      await page.evaluate(async (address) => (await fetch(address)).text(), downloadUrl),
      'Verluma',
    )
    await storage.deleteObject(signed.objectKey, { purgeVersions: true })
    output('Chromium 跨源预签名上传、ETag 与下载通过')
  } finally {
    await browser.close()
  }
}
async function contract(connection, restricted) {
  const { client, endpoint } = connection
  const storage = await connection.getStorage()
  if (restricted) {
    for (const command of [
      new CreateBucketCommand({ Bucket: 'forbidden-bucket' }),
      new GetBucketPolicyCommand({ Bucket }),
      new PutObjectCommand({ Bucket, Key: 'private/forbidden', Body: 'deny' }),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- 逐项检查拒绝结果
      await assert.rejects(client.send(command), (err) => err.$metadata?.httpStatusCode === 403)
    }
  }
  const body = Buffer.from('hello')
  const signed = await storage.presignUpload(upload(body))
  const Key = signed.objectKey
  const preflight = await fetch(signed.uploadUrl, {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'PUT',
      'Access-Control-Request-Headers': 'content-type,if-none-match,x-amz-checksum-sha256',
    },
  })
  assert.ok(preflight.ok)
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin)
  if (restricted) {
    const denied = await fetch(signed.uploadUrl, {
      method: 'OPTIONS',
      headers: { Origin: 'https://other.invalid', 'Access-Control-Request-Method': 'PUT' },
    })
    assert.ok(!denied.headers.has('access-control-allow-origin'))
  }
  assert.equal(await put(signed, Buffer.from('wrong')), 400)
  assert.equal(await storage.headObject(Key), null)
  const results = await Promise.all(Array.from({ length: 6 }, () => put(signed, body)))
  assert.deepEqual(
    results.sort((a, b) => a - b),
    [200, 412, 412, 412, 412, 412],
  )
  assert.equal(await status(await fetch(endpoint + '/' + Bucket + '/' + Key)), 403)
  const first = await storage.headObject(Key)
  assert.equal(first.checksumSha256, sha(body))
  assert.equal(first.contentLength, body.length)
  assert.ok(first.versionId && first.etag)
  const { downloadUrl } = await storage.presignDownload({
    objectKey: Key,
    versionId: first.versionId,
  })
  const response = await fetch(downloadUrl)
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'hello')
  await storage.putObject({ objectKey: Key, body: Buffer.from('new'), mimeType })
  assert.equal(
    Buffer.from(
      await storage.getObject(Key, {
        expectedVersionId: first.versionId,
        expectedEtag: first.etag,
      }),
    ).toString(),
    'hello',
  )
  const expired = await storage.presignUpload({ ...upload(body), expiresInSeconds: 1 })
  await sleep(2200)
  assert.equal(await put(expired, body), 403)
  assert.equal(await storage.headObject(expired.objectKey), null)
  await storage.deleteObject(Key, { purgeVersions: true })
  const entries = await client.send(new ListObjectVersionsCommand({ Bucket, Prefix: Key }))
  assert.equal(entries.Versions?.length ?? 0, 0)
  assert.equal(entries.DeleteMarkers?.length ?? 0, 0)
  assert.equal(await status(await fetch(downloadUrl)), 404)
  output(restricted ? 'VersityGW 运行账号' : 'Silo 对照', '通过，条件写入', results)
  if (values.browser && restricted) {
    await browserCheck(storage)
  }
  return storage
}

const password = randomUUID()
await writeFile(
  overlay,
  `services:
  postgres:
    image: postgres:18-alpine@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71
    ports: ['127.0.0.1::5432']
    environment:
      POSTGRES_PASSWORD: ${password}
    healthcheck:
      test: [CMD,pg_isready,-h,127.0.0.1,-U,postgres]
      interval: 1s
      timeout: 2s
      retries: 60
  silo:
    image: ${silo}
    ports: ['127.0.0.1::9000']
    command: server /data
    environment:
      MINIO_ROOT_USER: storage-app
      MINIO_ROOT_PASSWORD: ${env.S3_SECRET_ACCESS_KEY}
    healthcheck:
      test: [CMD,silo,healthcheck,ready]
      interval: 1s
      timeout: 3s
      retries: 30
  versitygw:
    restart: 'no'
    cpus: 1
    mem_limit: 512m
    healthcheck:
      interval: 1s
`,
  { mode: 0o600 },
)

async function verify() {
  output({ project, gateway, silo, api, arch: process.arch, node: process.version })
  await compose('', ['up', '-d', '--wait', 'silo'])
  const source = connection(await url('', 'silo', 9000))
  await source.client.send(new CreateBucketCommand({ Bucket }))
  await source.client.send(
    new PutBucketVersioningCommand({ Bucket, VersioningConfiguration: { Status: 'Enabled' } }),
  )
  try {
    await source.client.send(
      new PutBucketCorsCommand({
        Bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: [origin],
              AllowedMethods: ['PUT', 'GET', 'HEAD'],
              AllowedHeaders: ['*'],
              ExposeHeaders: ['ETag'],
            },
          ],
        },
      }),
    )
  } catch (error) {
    if (error.$metadata?.httpStatusCode !== 501) {
      throw error
    }
  }
  await contract(source, false)
  await run('', 'storage-provision')
  await compose('', ['up', '-d', '--wait', 'versitygw'])
  await run('', 'storage-user')
  const target = connection(await url('', 'versitygw'))
  await initializeStorage(target.config)
  await initializeStorage(target.config)
  const storage = await contract(target, true)
  return { source, target, storage }
}
async function parallel(count, concurrency, operation) {
  let next = 0
  async function worker() {
    while (next < count) {
      // oxlint-disable-next-line no-await-in-loop -- 每个并发槽串行执行，避免一次排队百万个请求
      await operation(next++)
    }
  }
  await Promise.all(Array.from({ length: Math.min(count, concurrency) }, worker))
}
async function read(storage, { key, etag, versionId, digest }) {
  const body = await storage.getObject(key, { expectedVersionId: versionId, expectedEtag: etag })
  assert.ok(body)
  assert.equal(sha(body), digest)
}
async function round(storage, bytes, count, concurrency, records) {
  const latency = []
  await parallel(count, concurrency, async () => {
    const start = performance.now()
    const body = randomBytes(bytes)
    const req = upload(body)
    const signed = await storage.presignUpload(req)
    assert.equal(await put(signed, body), 200)
    const key = signed.objectKey
    const head = await storage.headObject(key)
    assert.ok(head.versionId && head.etag)
    assert.equal(head.contentLength, bytes)
    assert.equal(head.checksumSha256, req.checksumSha256)
    const record = { key, versionId: head.versionId, etag: head.etag, digest: req.checksumSha256 }
    await read(storage, record)
    latency.push(performance.now() - start)
    if (records) {
      records.push(record)
    } else {
      await storage.deleteObject(key, { purgeVersions: true })
    }
  })
  latency.sort((a, b) => a - b)
  const p = (fraction) => Math.round(latency[Math.ceil(fraction * count) - 1])
  output(
    JSON.stringify({
      bytes,
      count,
      concurrency,
      p50: p(0.5),
      p95: p(0.95),
      p99: p(0.99),
      max: p(1),
      errors: 0,
    }),
  )
}
async function interrupt(storage, kill) {
  const signed = await storage.presignUpload({ sizeBytes: 20 * mb, mimeType })
  const req = request(signed.uploadUrl, { method: 'PUT', headers: signed.headers })
  const closed = new Promise((done) => req.once('close', done))
  req.on('error', () => {})
  await new Promise((done, reject) =>
    req.write(randomBytes(mb), (error) => (error ? reject(error) : done())),
  )
  await sleep(150)
  if (kill) {
    await compose('', ['kill', '-s', 'KILL', 'versitygw'])
  } else {
    req.destroy()
  }
  await closed
  return signed.objectKey
}
async function recover(storage, records) {
  const key = records[0].key
  const body = Buffer.from('latest')
  const latest = await storage.putObject({ objectKey: key, mimeType, body })
  const partial = await interrupt(storage, false)
  assert.equal(await storage.headObject(partial), null)
  const killed = await interrupt(storage, true)
  const verifyObjects = async (suffix) => {
    const restored = await connection(await url(suffix, 'versitygw')).getStorage()
    assert.equal(await restored.headObject(partial), null)
    assert.equal(await restored.headObject(killed), null)
    assert.equal((await restored.headObject(key)).versionId, latest.versionId)
    assert.equal(Buffer.from(await restored.getObject(key)).toString(), 'latest')
    await parallel(records.length, 10, (index) => read(restored, records[index]))
    output(suffix ? '新卷恢复' : '进程重启', '复核历史版本', records.length)
  }
  await compose('', ['up', '-d', '--wait', 'versitygw'])
  await verifyObjects('')
  await compose('', ['stop', 'versitygw'])
  // 数据流留在容器内，避免 Compose 日志通道转发大文件。
  const archive = (suffix, task, redirect) =>
    compose(suffix, [
      'run',
      '--rm',
      '--no-deps',
      '-T',
      '-v',
      dir + ':/snapshot',
      '--entrypoint',
      'sh',
      'storage-' + task,
      '-ec',
      'umask 077; exec sh /volume.sh ' + task + ' ' + redirect + ' /snapshot/storage.tar',
    ])
  await archive('', 'backup', '>')
  await archive('-restored', 'restore', '<')
  await compose('-restored', ['up', '-d', '--wait', 'versitygw'])
  await verifyObjects('-restored')
}
async function fault() {
  // 使用独立 tmpfs 限制容量，绝不填满开发卷或宿主文件系统。
  const config = resolve(dir, 'limit.yml')
  await writeFile(
    config,
    `services:
  versitygw:
    depends_on: !reset {}
    volumes: !override
      - type: tmpfs
        target: /store
        tmpfs: {size: 33554432, mode: 0777}
      - type: tmpfs
        target: /iam
        tmpfs: {size: 1048576, mode: 0777}
    entrypoint: [sh, -ec]
    command:
      - |
        mkdir -p /store/objects /store/versions /iam/accounts
        exec versitygw posix --fsync --versioning-dir /store/versions /store/objects
`,
  )
  await compose('-full', ['-f', config, 'up', '-d', '--wait', 'versitygw'])
  await run('-full', 'storage-user')
  const test = connection(await url('-full', 'versitygw'))
  await initializeStorage(test.config)
  const storage = await test.getStorage()
  const body = randomBytes(20 * mb)
  const first = await storage.presignUpload(upload(body))
  const next = await storage.presignUpload(upload(body))
  assert.equal(await put(first, body), 200)
  assert.equal(await put(next, body), 507)
  assert.equal(await storage.headObject(next.objectKey), null)
  assert.equal(sha(await storage.getObject(first.objectKey)), sha(body))
  output('确认 507、失败对象不可读和原文件完好')
  await storage.deleteObject(first.objectKey, { purgeVersions: true })
  assert.equal(await storage.headObject(first.objectKey), null)
  assert.equal(await put(next, body), 200)
  assert.equal(sha(await storage.getObject(next.objectKey)), sha(body))
  output('32 MiB tmpfs 写满 507、空间回收和再次上传通过')
}
async function load(storage) {
  const records = []
  if (prefill) {
    await round(storage, 1024, prefill, 10, records)
  }
  if (values.full) {
    await round(storage, mb, 200, 10, records)
    await round(storage, mb, 120, 30, records)
    await round(storage, 20 * mb, 20, 10, records)
  }
  if (hours) {
    const end = performance.now() + hours * 3600000
    while (performance.now() < end) {
      // oxlint-disable-next-line no-await-in-loop -- 每一轮都清理临时写入以控制空间增长
      await round(storage, mb, 30, 10)
    }
  }
  if (records.length) {
    await recover(storage, records)
  }
  if (values.full) {
    await fault()
  }
}

async function business(database, sql, target) {
  const [actor] =
    await sql`insert into "user"(name,username) values ('附件测试','storage_owner') returning id,name`
  const user = {
    ...actor,
    email: null,
    departmentId: null,
    isSuperAdmin: false,
    isDisabled: false,
    dataScope: 'SELF_ONLY',
    visibleDepartmentIds: [],
    roles: [],
  }
  const db = DbService.layerPostgres(database)
  const storage = StorageService.layerS3(target.config)
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      db,
      storage,
      AuditService.layerLive.pipe(Layer.provide(db)),
      LogArchiveService.layerS3.pipe(Layer.provide(storage)),
      Layer.succeed(ModuleRegistry, createModuleRegistry([], ['resources'])),
      Layer.succeed(CurrentActor, user),
    ),
  )
  const execute = (effect) =>
    runtime.runPromise(
      effect.pipe(
        Effect.provideService(CurrentRequestContext, {
          user,
          traceId: 'storage-check',
          sessionId: null,
          ipAddress: null,
          userAgent: 'storage-check',
          authMode: 'cookie',
        }),
      ),
    )
  try {
    const body = Buffer.from('resource')
    const signed = await execute(
      presignResourceUpload({ ...upload(body), visibility: 'private', originalName: '测试.bin' }),
    )
    const id = signed.resourceId
    const confirm = confirmResourceUpload({ id }, 'client')
    assert.equal((await execute(Effect.flip(confirm))).status, 422)
    assert.equal(await put(signed, body), 200)
    assert.equal((await execute(confirm)).status, 'uploaded')
    assert.equal((await execute(Effect.flip(confirm))).status, 409)
    const download = presignResourceDownload({ id, disposition: 'attachment' }, 'client')
    assert.equal(
      (
        await execute(
          Effect.flip(
            download.pipe(Effect.provideService(CurrentActor, { ...user, id: randomUUID() })),
          ),
        )
      ).status,
      403,
    )
    const { downloadUrl } = await execute(download)
    assert.ok(new URL(downloadUrl).searchParams.get('versionId'))
    assert.equal(await (await fetch(downloadUrl)).text(), 'resource')
    await execute(removeResource(id))
    assert.equal(await status(await fetch(downloadUrl)), 404)
    assert.equal(
      (await sql`select id from audit_logs where resource_id=${id} and action='resource:delete'`)
        .length,
      1,
    )
    // 与 claimDueStorageDeletesRepo 使用同一时钟，避免 Docker 客机的 now() 快于宿主。
    const due = await execute(currentInstant)
    const pending =
      await sql`update storage_delete_queue set next_retry_at=${due.toString()} where resource_id=${id} returning id`
    assert.equal(pending.length, 1)
    assert.equal(await put(signed, body), 200)
    assert.ok((await execute(collectStaleStorageObjects())).processed > 0)
    const remaining =
      await sql`select attempts,last_error from storage_delete_queue where resource_id=${id}`
    assert.equal(remaining.length, 0, JSON.stringify(remaining))
    const entries = await target.client.send(
      new ListObjectVersionsCommand({ Bucket, Prefix: signed.objectKey }),
    )
    assert.equal(entries.Versions?.length ?? 0, 0)
    assert.equal(entries.DeleteMarkers?.length ?? 0, 0)
    const archival = await execute(LogArchiveService)
    const origin = { eventId: randomUUID() }
    const receipt = await execute(
      archival.archiveBatch({
        category: 'audit-logs',
        records: [origin],
        archivedAt: Temporal.Instant.fromEpochMilliseconds(0),
      }),
    )
    const gateway = await target.getStorage()
    const stored = await gateway.getObject(receipt.location)
    assert.deepEqual(JSON.parse((await promisify(gunzip)(stored)).toString()), origin)
    output('真实资源确认重试、非本人拒绝、版本下载、删除审计、迟到上传清理、归档回读通过')
  } finally {
    await runtime.dispose()
  }
}

async function sameTimestampHistory() {
  const Key = 'avatars/deleted'
  const row = (VersionId, IsLatest) => ({
    Key,
    VersionId,
    IsLatest,
    LastModified: { getTime: () => 1000 },
  })
  const a = row('a', false)
  const mark = row('delete', false)
  const b = row('b', true)
  const combined = { Versions: [b, a], DeleteMarkers: [mark] }
  const order = async (send) =>
    [...(await inventory({ send })).values()].map((entry) => entry.version)
  const pages = [
    { Versions: [b], IsTruncated: true, NextKeyMarker: Key, NextVersionIdMarker: 'b' },
    { DeleteMarkers: [mark], IsTruncated: true, NextKeyMarker: Key, NextVersionIdMarker: 'delete' },
    { Versions: [a] },
  ]
  let i = 0
  assert.deepEqual(
    await order((_, input) => {
      if (!input.MaxKeys) {
        return combined
      }
      assert.equal(input.MaxKeys, 1)
      assert.equal(input.Prefix, Key)
      assert.equal(input.VersionIdMarker, pages[i - 1]?.NextVersionIdMarker)
      return pages[i++]
    }),
    ['a', 'delete', 'b'],
  )
  assert.equal(i, 3)
  await assert.rejects(
    order(() => combined),
    /无法判定同时间戳/,
  )
  await assert.rejects(
    order((_, input) => (input.MaxKeys ? { Versions: [b] } : combined)),
    /缺少有效游标/,
  )
  assert.deepEqual(
    await order((_, input) => {
      assert.equal(input.MaxKeys, undefined)
      return { Versions: [a], DeleteMarkers: [row('delete', true)] }
    }),
    ['a', 'delete'],
  )
  assert.deepEqual(
    await order((_, input) => {
      assert.equal(input.MaxKeys, undefined)
      return { Versions: [b], DeleteMarkers: [mark] }
    }),
    ['delete', 'b'],
  )
}

async function migration(source, target) {
  await sameTimestampHistory()
  await compose('', ['up', '-d', '--wait', 'postgres'])
  const endpoint = await compose('', ['port', 'postgres', '5432'])
  const database = 'postgres://postgres:' + password + '@' + endpoint + '/postgres'
  await migratePostgres(database, resolve(projectDir, '../../libs/db/migrations'))
  const sql = postgres(database, { max: 1 })
  const credentials = (prefix, service, Bucket, access, secret) => ({
    [prefix + '_S3_ENDPOINT']: service.endpoint,
    [prefix + '_S3_BUCKET']: Bucket,
    [prefix + '_S3_ACCESS_KEY_ID']: access,
    [prefix + '_S3_SECRET_ACCESS_KEY']: secret,
  })
  const siloConfig = (prefix, bucket = Bucket) =>
    credentials(prefix, source, bucket, env.S3_ACCESS_KEY_ID, env.S3_SECRET_ACCESS_KEY)
  const gatewayConfig = (prefix) =>
    credentials(prefix, target, Bucket, env.VGW_ROOT_ACCESS_KEY, env.VGW_ROOT_SECRET_KEY)
  const options = {
    ...siloConfig('SOURCE'),
    ...gatewayConfig('TARGET'),
    DATABASE_MIGRATE_URL: database,
  }
  const file = resolve(dir, 'migration.jsonl')
  const run = (action) => migrateStorage(options, action, file, true)
  try {
    const storage = await source.getStorage()
    const body = Buffer.from('first')
    const first = await storage.putObject({ objectKey: 'imports/sources/first', mimeType, body })
    const key = first.objectKey
    await storage.putObject({ objectKey: key, mimeType, body: Buffer.from('second') })
    await storage.putObject({ objectKey: 'archives/audit-logs/sample.jsonl.gz', mimeType, body })
    await storage.putObject({ objectKey: 'avatars/deleted', mimeType, body })
    await storage.deleteObject('avatars/deleted')
    await sql`insert into resources(object_key,original_name,mime_type,size_bytes,status,etag,version_id,checksum_sha256)
      values(${key},'test',${mimeType},${body.length},'uploaded',${first.etag},${first.versionId},${sha(body)})`
    await sql`insert into storage_delete_queue(object_key,reason) values ('avatars/deleted','test')`
    const [{ imports }] = await sql`select to_regclass('import_jobs') is not null as imports`
    if (imports) {
      const [{ id }] =
        await sql`insert into "user"(name,username) values ('测试账号','storage_test') returning id`
      await sql`insert into import_jobs(owner_id,job_type,original_filename,source_object_key,source_etag,source_version_id)
        values(${id},'users','sample.csv',${key},${first.etag},${first.versionId})`
    }
    assert.equal((await run('copy')).versions, 5)
    await storage.putObject({ objectKey: 'exports/scoped/report', mimeType, body })
    assert.equal((await run('copy')).versions, 6)
    assert.equal((await run('copy')).versions, 6)
    assert.equal((await run('verify')).versions, 6)
    await assert.rejects(migrateStorage(options, 'apply', file), /停写/)
    await sql`update resources set checksum_sha256='invalid'`
    await assert.rejects(run('apply'), /摘要不一致/)
    await sql`update resources set checksum_sha256=${sha(body)}`
    const expected = { versions: 6, resources: 1, imports: imports ? 1 : 0, queued: 1 }
    assert.deepEqual(await run('apply'), expected)
    const [mapped] = await sql`select version_id,etag from resources`
    assert.notEqual(mapped.version_id, first.versionId)
    const dest = await target.getStorage()
    assert.equal(
      sha(
        await dest.getObject(key, {
          expectedVersionId: mapped.version_id,
          expectedEtag: mapped.etag,
        }),
      ),
      sha(body),
    )
    if (imports) {
      assert.equal(
        (await sql`select source_version_id from import_jobs`)[0].source_version_id,
        mapped.version_id,
      )
    }
    assert.equal(await dest.headObject('avatars/deleted'), null)
    assert.deepEqual(await run('rollback'), expected)
    assert.equal((await sql`select version_id from resources`)[0].version_id, first.versionId)
    if (imports) {
      assert.equal(
        (await sql`select source_version_id from import_jobs`)[0].source_version_id,
        first.versionId,
      )
    }
    const fresh = 'verluma-reverse'
    await source.client.send(new CreateBucketCommand({ Bucket: fresh }))
    await source.client.send(
      new PutBucketVersioningCommand({
        Bucket: fresh,
        VersioningConfiguration: { Status: 'Enabled' },
      }),
    )
    const reverse = { ...gatewayConfig('SOURCE'), ...siloConfig('TARGET', fresh) }
    assert.equal((await migrateStorage(reverse, 'copy', file + '.reverse')).versions, 6)
    const Key = 'avatars/deleted'
    await dest.putObject({ objectKey: Key, mimeType, body: Buffer.from('latest') })
    assert.equal((await migrateStorage(reverse, 'copy', file + '.reverse')).versions, 7)
    assert.equal((await migrateStorage(reverse, 'verify', file + '.reverse')).versions, 7)
    const records = (await readFile(file + '.reverse', 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const [a, marker] = records.filter((row) => row.source?.key === Key)
    assert.equal(a.source.marker, false)
    assert.equal(marker.source.marker, true)
    const old = a.targetVersion
    a.targetVersion = marker.targetVersion
    marker.targetVersion = old
    await writeFile(file + '.swapped', records.map((row) => JSON.stringify(row)).join('\n'), {
      mode: 0o600,
    })
    await assert.rejects(migrateStorage(reverse, 'verify', file + '.swapped'), /顺序不一致/)
    const list = () =>
      source.client.send(new ListObjectVersionsCommand({ Bucket: fresh, Prefix: Key }))
    const before = await list()
    assert.equal(before.Versions.length, 2)
    assert.equal(before.DeleteMarkers.length, 1)
    const latest = before.Versions.find((v) => v.IsLatest)
    const original = before.Versions.find((v) => !v.IsLatest)
    const get = (VersionId) =>
      source.client.send(new GetObjectCommand({ Bucket: fresh, Key, VersionId }))
    assert.equal(await (await get()).Body.transformToString(), 'latest')
    await source.client.send(
      new DeleteObjectCommand({ Bucket: fresh, Key, VersionId: latest.VersionId }),
    )
    await assert.rejects(get(), (e) => e.$metadata?.httpStatusCode === 404)
    const after = await list()
    assert.equal(after.DeleteMarkers[0].IsLatest, true)
    assert.equal(await (await get(original.VersionId)).Body.transformToString(), body.toString())
    await business(database, sql, target)
    output('Silo ⇄ VersityGW 双向复制、增量续传、删除标记、PG 18 引用切换与回滚通过', expected)
  } finally {
    await sql.end()
  }
}

try {
  if (values['disk-only']) {
    await fault()
  } else {
    const { storage, source, target } = await verify()
    if (values.migration) {
      await migration(source, target)
    }
    await load(storage)
  }
} finally {
  originServer.close()
  await Promise.all(runtimes.map((dispose) => dispose()))
  await Promise.all(
    ['', '-restored', '-full'].map((suffix) => compose(suffix, ['down', '-v', '-t', '2'])),
  )
  await rm(dir, { recursive: true, force: true })
}
