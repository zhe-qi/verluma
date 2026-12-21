// 仅面向 Verluma 专用桶。首次目标必须为空，保留旧桶用于冻结期间的回切。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, open, readFile, rmdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const requireApi = createRequire(new URL('../../../apps/api/package.json', import.meta.url))
const { default: postgres } = requireApi('postgres')
const {
  S3Client,
  GetObjectCommand,
  GetBucketVersioningCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} = requireApi('@aws-sdk/client-s3')
const hash = (body) => createHash('sha256').update(body).digest('hex')
const etag = (value) => value?.replace(/^"|"$/g, '') ?? null
const id = (key, version) => JSON.stringify([key, version])
const maxBytes = 256 * 1024 * 1024

function bucket(env, prefix) {
  const get = (name) => env[prefix + '_S3_' + name]
  const Bucket = get('BUCKET')
  const accessKeyId = get('ACCESS_KEY_ID')
  const secretAccessKey = get('SECRET_ACCESS_KEY')
  const endpoint = new URL(get('ENDPOINT'))
  assert.ok(Bucket && accessKeyId && secretAccessKey, '请提供独立迁移身份和桶名')
  assert.ok(!endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash)
  assert.ok(
    endpoint.protocol === 'https:' ||
      ['127.0.0.1', 'localhost', 'versitygw'].includes(endpoint.hostname),
    '请使用 HTTPS 端点',
  )
  const client = new S3Client({
    endpoint: endpoint.href,
    credentials: { accessKeyId, secretAccessKey },
    region: get('REGION') || 'us-east-1',
    forcePathStyle: get('FORCE_PATH_STYLE') !== 'false',
    requestChecksumCalculation: 'WHEN_REQUIRED',
    maxAttempts: 1,
  })
  return {
    identity: [endpoint.href, Bucket],
    send: (Command, input) => client.send(new Command({ Bucket, ...input })),
    close: () => client.destroy(),
  }
}

// SDK 将 Version 和 DeleteMarker 分成两个数组，同一时间戳下不能靠拼接推断交错顺序。
// 只对有歧义的键逐个版本回查。每一页只能有一个版本，缺游标或历史改变时拒绝迁移。
async function pagedHistory(store, versions) {
  const remaining = new Map(versions.map((row) => [row.version, row]))
  const key = versions[0].key
  const ordered = []
  let cursor = {}
  while (remaining.size) {
    // oxlint-disable-next-line no-await-in-loop -- 分页边界是同时间戳版本先后顺序的依据
    const page = await store.send(ListObjectVersionsCommand, { Prefix: key, MaxKeys: 1, ...cursor })
    const items = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]
    const item = items[0]
    const row = item && remaining.get(item.VersionId ?? 'null')
    assert.ok(
      items.length === 1 &&
        item.Key === key &&
        row &&
        row.marker === !!page.DeleteMarkers?.length &&
        row.latest === !!item.IsLatest &&
        row.latest === (ordered.length === 0) &&
        row.modified === item.LastModified?.getTime() &&
        (ordered.length === 0 || row.modified <= ordered.at(-1).modified),
      '无法判定同时间戳的对象版本和删除标记顺序，请核实版本分页支持与停写状态',
    )
    ordered.push(row)
    remaining.delete(row.version)
    if (remaining.size) {
      assert.ok(
        page.IsTruncated && page.NextKeyMarker === key && page.NextVersionIdMarker === row.version,
        '无法判定同时间戳的历史顺序，版本分页缺少有效游标',
      )
      cursor = { KeyMarker: key, VersionIdMarker: row.version }
    }
  }
  return ordered.reverse()
}

export async function inventory(store) {
  const result = new Map()
  const history = new Map()
  let cursor = {}
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- 页游标同时包含对象键和版本
    const page = await store.send(ListObjectVersionsCommand, cursor)
    for (const [marker, entries] of [
      [false, page.Versions],
      [true, page.DeleteMarkers],
    ]) {
      for (const item of entries ?? []) {
        const key = item.Key
        assert.match(
          key,
          /^(?:(?:uploads|avatars|exports|imports|objects)\/[\w-]+(?:\/[\w-]+)*|archives\/[\w-]+(?:[/.][\w-]+)*)$/,
          '发现非 Verluma 对象，请使用独立专用桶',
        )
        const record = {
          key,
          version: item.VersionId ?? 'null',
          marker,
          size: item.Size ?? 0,
          etag: etag(item.ETag),
          latest: !!item.IsLatest,
          modified: item.LastModified?.getTime(),
        }
        const uid = id(key, record.version)
        assert.ok(!result.has(uid), '源或目标版本分页重复')
        assert.ok(record.size <= maxBytes, '存在超过 256 MiB 的对象，请另行迁移')
        assert.ok(Number.isFinite(record.modified), '无法判定历史顺序，缺少版本时间戳')
        result.set(uid, record)
        const versions = history.get(key) ?? []
        versions.push(record)
        history.set(key, versions)
      }
    }
    if (!page.IsTruncated) {
      break
    }
    assert.ok(page.NextKeyMarker, '版本分页缺少游标')
    cursor = { KeyMarker: page.NextKeyMarker, VersionIdMarker: page.NextVersionIdMarker }
  }
  result.clear()
  for (const versions of history.values()) {
    assert.equal(versions.filter((r) => r.latest).length, 1, '无法判定最新版本或删除标记')
    // 同类型保留服务返回的相对次序。只有最新一条与异类同时间时，IsLatest 已足够。
    versions
      .reverse()
      .sort((a, b) => Number(a.latest) - Number(b.latest) || a.modified - b.modified)
    const ambiguous = versions.some(
      (row, i) =>
        i > 0 &&
        !row.latest &&
        row.modified === versions[i - 1].modified &&
        row.marker !== versions[i - 1].marker,
    )
    // oxlint-disable-next-line no-await-in-loop -- 单键串行回查，避免向网关突发大量历史请求
    const ordered = ambiguous ? await pagedHistory(store, versions) : versions
    for (const row of ordered) {
      result.set(id(row.key, row.version), row)
    }
  }
  return result
}

async function download(store, row) {
  const result = await store.send(GetObjectCommand, {
    Key: row.key,
    VersionId: row.version,
    IfMatch: '"' + row.etag + '"',
  })
  const chunks = []
  let size = 0
  for await (const chunk of result.Body) {
    size += chunk.length
    assert.ok(size <= row.size, '回读超出清单大小')
    chunks.push(chunk)
  }
  assert.equal(size, row.size)
  const Body = Buffer.concat(chunks)
  return {
    Body,
    digest: hash(Body),
    metadata: {
      ContentType: result.ContentType,
      ContentEncoding: result.ContentEncoding,
      ContentDisposition: result.ContentDisposition,
      Metadata: result.Metadata,
      CacheControl: result.CacheControl,
    },
  }
}

async function append(file, value) {
  await file.appendFile(JSON.stringify(value) + '\n')
  await file.sync()
}

async function copy(source, target, journal, src, dst, known) {
  const seen = new Set()
  for (const row of src.values()) {
    const uid = id(row.key, row.version)
    if (known.has(uid)) {
      seen.add(row.key)
      continue
    }
    const Key = row.key
    let entry
    if (row.marker) {
      // oxlint-disable-next-line no-await-in-loop -- 删除标记与同一键的历史版本按顺序重建
      const mark = await target.send(DeleteObjectCommand, { Key })
      assert.ok(mark.DeleteMarker)
      entry = { source: row, targetVersion: mark.VersionId }
    } else {
      // oxlint-disable-next-line no-await-in-loop -- 串行复制以限制内存和保持版本顺序
      const { Body, digest, metadata } = await download(source, row)
      // oxlint-disable-next-line no-await-in-loop -- 目标桶必须事先冻结，首版本额外禁止覆盖
      const saved = await target.send(PutObjectCommand, {
        Key,
        Body,
        ...metadata,
        ChecksumSHA256: Buffer.from(digest, 'hex').toString('base64'),
        IfNoneMatch: seen.has(Key) ? undefined : '*',
      })
      entry = {
        source: row,
        targetVersion: saved.VersionId,
        targetEtag: etag(saved.ETag),
        sha256: digest,
      }
    }
    assert.ok(entry.targetVersion && entry.targetVersion !== 'null', '目标未返回版本号')
    const targetId = id(Key, entry.targetVersion)
    assert.ok(!dst.has(targetId), '目标版本号冲突')
    // oxlint-disable-next-line no-await-in-loop -- 每次已确认的写入都先持久化映射
    await append(journal, entry)
    known.set(uid, entry)
    seen.add(Key)
  }
}

function reconcile(src, dst, known, complete) {
  assert.equal(dst.size, known.size, '目标存在未登记的版本或删除，请检查清单并使用干净的目标桶')
  if (complete) {
    assert.equal(src.size, known.size, '源端有未同步的改动，请重新复制')
  }
  const positions = new Map([...dst.keys()].map((uid, i) => [uid, i]))
  const previous = new Map()
  for (const [uid, row] of src) {
    const link = known.get(uid)
    // 续传只能在已同步历史的末尾追加。已有版本即使校验值相同也不得颠倒顺序。
    if (!link) {
      previous.set(row.key, Infinity)
      continue
    }
    const position = positions.get(id(row.key, link.targetVersion))
    assert.ok(position > (previous.get(row.key) ?? -1), '对象历史或删除标记顺序不一致')
    previous.set(row.key, position)
  }
  for (const [uid, item] of known) {
    const row = src.get(uid)
    assert.ok(row, '源版本已清理，请冻结后重新复制到空桶')
    assert.equal(row.etag, item.source.etag)
    assert.equal(row.size, item.source.size)
    assert.equal(row.marker, item.source.marker)
    const saved = dst.get(id(row.key, item.targetVersion))
    assert.ok(saved, '目标版本缺失')
    assert.equal(saved.etag, item.targetEtag ?? null)
    assert.equal(saved.marker, row.marker)
    assert.equal(saved.size, row.size)
    if (complete) {
      assert.equal(saved.latest, row.latest, '最新版本或删除标记不一致')
    }
  }
}

async function verify(source, target, known, src, dst) {
  reconcile(src, dst, known, true)
  for (const [uid, entry] of known) {
    if (entry.source.marker) {
      continue
    }
    const row = src.get(uid)
    const saved = dst.get(id(row.key, entry.targetVersion))
    // oxlint-disable-next-line no-await-in-loop -- 避免同时缓冲整桶对象
    assert.equal((await download(source, row)).digest, entry.sha256)
    // oxlint-disable-next-line no-await-in-loop -- 独立回读目标并比较完整内容
    assert.equal((await download(target, saved)).digest, entry.sha256)
  }
}

async function refs(tx, hasImports) {
  const resources = await tx`select id, object_key as key, etag, version_id as version,
    checksum_sha256 as checksum, size_bytes::text as size from resources
    where deleted_at is null and status='uploaded' order by id`
  const imports = hasImports
    ? await tx`select id,source_object_key as key,source_etag as etag,
    source_version_id as version,status from import_jobs order by id`
    : []
  const queue = await tx`select object_key as key from storage_delete_queue order by object_key`
  return { resources, imports, queue }
}

async function rebind(url, path, src, known, rollback) {
  assert.ok(url, '需要独立的来源库 Owner 连接 DATABASE_MIGRATE_URL')
  const db = postgres(url, { max: 1, prepare: false })
  const latest = new Map(
    [...src.values()].filter((r) => r.latest && !r.marker).map((r) => [r.key, r]),
  )
  try {
    return await db.begin(async (tx) => {
      await tx`set local lock_timeout = '5s'`
      await tx`set local row_security = off`
      await tx`lock table resources,storage_delete_queue in share row exclusive mode`
      const [{ exists }] = await tx`select to_regclass('import_jobs') is not null as exists`
      if (exists) {
        await tx`lock table import_jobs in share row exclusive mode`
        // 确认摘要包含源和私有快照的版本。换桶会改变版本，不能改写进行中的任务。
        const active =
          await tx`select id from import_jobs where status in ('pending','running') limit 1`
        assert.equal(active.length, 0, '仍有在途导入任务，须核对并结束后再切换对象存储')
      }
      const current = await refs(tx, exists)
      const rows = rollback ? JSON.parse(await readFile(path, 'utf8')) : current
      const remap = (row, required) => {
        const source = row.version ? src.get(id(row.key, row.version)) : latest.get(row.key)
        if (!source && !required) {
          return row
        }
        assert.ok(source && !source.marker, '数据库仍引用缺失版本')
        const link = known.get(id(row.key, source.version))
        if (row.etag) {
          assert.equal(source.etag, etag(row.etag), '数据库 ETag 不一致')
        }
        if (row.checksum) {
          assert.equal(row.checksum.toLowerCase(), link.sha256, '资源摘要不一致')
        }
        if (row.size) {
          assert.equal(Number(row.size), source.size, '资源长度不一致')
        }
        return { ...row, version: link.targetVersion, etag: link.targetEtag }
      }
      const migrated = {
        resources: rows.resources.map((row) => remap(row, true)),
        imports: rows.imports.map((row) => remap(row, ['pending', 'running'].includes(row.status))),
        queue: rows.queue,
      }
      // JSON 转换移除 postgres.js 查询结果附加属性，逐行核验冻结期间没有新写入。
      if (rollback) {
        assert.deepEqual(
          JSON.parse(JSON.stringify(current)),
          migrated,
          '切换后存在新写入，禁止直接回滚',
        )
      } else {
        const snapshot = await open(path, 'wx', 0o600)
        try {
          await append(snapshot, rows)
        } finally {
          await snapshot.close()
        }
      }
      const next = rollback ? rows : migrated
      const result = await tx`update resources r set version_id=m.version,etag=m.etag
        from jsonb_to_recordset(${tx.json(next.resources)}::jsonb) as m(id uuid,version text,etag text)
        where r.id=m.id`
      assert.equal(result.count, next.resources.length)
      if (exists) {
        const jobs =
          await tx`update import_jobs j set source_version_id=m.version,source_etag=m.etag
          from jsonb_to_recordset(${tx.json(next.imports)}::jsonb) as m(id uuid,version text,etag text)
          where j.id=m.id`
        assert.equal(jobs.count, next.imports.length)
      }
      return {
        resources: next.resources.length,
        imports: next.imports.length,
        queued: next.queue.length,
      }
    })
  } finally {
    await db.end()
  }
}

export async function migrateStorage(env, action, path, frozen = false) {
  assert.ok(
    ['copy', 'verify', 'apply', 'rollback'].includes(action),
    '命令为 copy、verify、apply 或 rollback',
  )
  assert.ok(path, '请指定 --manifest 清单路径')
  const changesDb = action === 'apply' || action === 'rollback'
  assert.ok(!changesDb || frozen, '停写并备份后才可指定 --frozen')
  const source = bucket(env, 'SOURCE')
  const target = bucket(env, 'TARGET')
  assert.notDeepEqual(source.identity, target.identity, '源与目标不得为同一个桶')
  const lock = path + '.lock'
  await mkdir(lock, { mode: 0o700 })
  try {
    const header = { format: 1, source: source.identity, target: target.identity }
    const [src, dst] = await Promise.all([inventory(source), inventory(target)])
    const versioning = await target.send(GetBucketVersioningCommand, {})
    assert.equal(versioning.Status, 'Enabled', '目标桶必须启用版本管理')
    let content = ''
    try {
      content = await readFile(path, 'utf8')
    } catch (error) {
      if (error.code !== 'ENOENT' || action !== 'copy') {
        throw error
      }
    }
    const [record, ...records] = content.trim().split('\n')
    if (record) {
      assert.deepEqual(JSON.parse(record), header)
    }
    const known = new Map(
      records.map((line) => {
        const entry = JSON.parse(line)
        return [id(entry.source.key, entry.source.version), entry]
      }),
    )
    if (action === 'copy') {
      reconcile(src, dst, known, false)
      const journal = await open(path, record ? 'a' : 'wx', 0o600)
      try {
        if (!record) {
          await append(journal, header)
        }
        await copy(source, target, journal, src, dst, known)
      } finally {
        await journal.close()
      }
    }
    const [frozenSource, frozenTarget] = await Promise.all([inventory(source), inventory(target)])
    await verify(source, target, known, frozenSource, frozenTarget)
    const counts = changesDb
      ? await rebind(
          env.DATABASE_MIGRATE_URL,
          path + '.refs',
          frozenSource,
          known,
          action === 'rollback',
        )
      : {}
    return { versions: known.size, ...counts }
  } finally {
    source.close()
    target.close()
    await rmdir(lock)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { manifest: { type: 'string' }, frozen: { type: 'boolean' } },
  })
  const result = await migrateStorage(process.env, positionals[0], values.manifest, values.frozen)
  process.stdout.write(JSON.stringify(result) + '\n')
}
