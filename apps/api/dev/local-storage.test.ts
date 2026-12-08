import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Effect } from 'effect'
import Fastify from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

import { createLocalDevStorage } from './local-storage.ts'

const SIGNING_SECRET = 'dev-only-local-storage-test-secret-32'

describe('createLocalDevStorage（本地磁盘对象存储与预签名路由）', () => {
  const tempDirs: string[] = []

  const makeTempDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'verluma-local-storage-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('支持预签名 PUT 直传（含 SHA-256 校验和与原子防覆盖）、HEAD、预签名 GET 下载及删除', async () => {
    const rootDir = await makeTempDir()
    const storage = createLocalDevStorage({
      rootDir,
      getPublicUrl: () => 'http://localhost:3000',
      signingSecret: SIGNING_SECRET,
    })

    const app = Fastify()
    await storage.registerRoutes(app)
    await app.ready()

    try {
      const payload = Buffer.from('{"hello":"verluma-lite"}', 'utf8')
      const checksumHex = createHash('sha256').update(payload).digest('hex')

      const presigned = await Effect.runPromise(
        storage.service.presignUpload({
          mimeType: 'application/json',
          sizeBytes: payload.byteLength,
          checksumSha256: checksumHex,
          prefix: 'uploads',
        }),
      )
      const uploadPath = new URL(presigned.uploadUrl)

      // 错误的校验和必须被拒绝
      const badChecksumRes = await app.inject({
        method: 'PUT',
        url: `${uploadPath.pathname}${uploadPath.search}`,
        headers: {
          ...presigned.headers,
          'x-amz-checksum-sha256': 'invalid-checksum',
        },
        payload,
      })
      expect(badChecksumRes.statusCode).toBe(400)

      // 正确签名直传成功（即便 Content-Type 为 application/json 也能原样落盘）
      const putRes = await app.inject({
        method: 'PUT',
        url: `${uploadPath.pathname}${uploadPath.search}`,
        headers: presigned.headers,
        payload,
      })
      expect(putRes.statusCode).toBe(200)
      expect(putRes.headers.etag).toBeDefined()

      // 同一预签名 URL 重复 PUT 触发原子防覆盖 412
      const dupRes = await app.inject({
        method: 'PUT',
        url: `${uploadPath.pathname}${uploadPath.search}`,
        headers: presigned.headers,
        payload,
      })
      expect(dupRes.statusCode).toBe(412)

      // headObject 返回完整元数据与 SHA-256
      const head = await Effect.runPromise(storage.service.headObject(presigned.objectKey))
      expect(head).toMatchObject({
        contentLength: payload.byteLength,
        contentType: 'application/json',
        checksumSha256: checksumHex,
      })
      expect(head?.etag).toBeTruthy()
      expect(head?.versionId).toBeTruthy()

      // 预签名下载携带安全 Content-Disposition 与跨源资源策略头
      const download = await Effect.runPromise(
        storage.service.presignDownload({
          objectKey: presigned.objectKey,
          filename: '导出报表.json',
          disposition: 'attachment',
          versionId: head?.versionId ?? undefined,
        }),
      )
      const downloadPath = new URL(download.downloadUrl)
      const getRes = await app.inject({
        method: 'GET',
        url: `${downloadPath.pathname}${downloadPath.search}`,
      })
      expect(getRes.statusCode).toBe(200)
      expect(getRes.rawPayload.equals(payload)).toBe(true)
      expect(getRes.headers['content-disposition']).toContain('attachment')
      expect(getRes.headers['cross-origin-resource-policy']).toBe('cross-origin')

      // getObject 版本冲突检测与 maxBytes 限制
      const conflict = await Effect.runPromise(
        Effect.flip(storage.service.getObject(presigned.objectKey, { expectedEtag: 'wrong-etag' })),
      )
      expect(conflict.code).toBe('STATE_TRANSITION_CONFLICT')

      const tooLarge = await Effect.runPromise(
        Effect.flip(storage.service.getObject(presigned.objectKey, { maxBytes: 4 })),
      )
      expect(tooLarge.code).toBe('UNPROCESSABLE_ENTITY')

      // 删除幂等且删除后下载返回 404
      await Effect.runPromise(storage.service.deleteObject(presigned.objectKey))
      await Effect.runPromise(storage.service.deleteObject(presigned.objectKey))
      expect(await Effect.runPromise(storage.service.headObject(presigned.objectKey))).toBeNull()

      const missingRes = await app.inject({
        method: 'GET',
        url: `${downloadPath.pathname}${downloadPath.search}`,
      })
      expect(missingRes.statusCode).toBe(404)

      // 伪造令牌直接拒绝 403
      const forgedRes = await app.inject({
        method: 'GET',
        url: '/_dev/storage/download?token=forged.jwt.token',
      })
      expect(forgedRes.statusCode).toBe(403)
    } finally {
      await app.close()
    }
  })

  it('支持服务端 putObject 与 getObject 读写', async () => {
    const rootDir = await makeTempDir()
    const storage = createLocalDevStorage({
      rootDir,
      getPublicUrl: () => 'http://localhost:3000',
      signingSecret: SIGNING_SECRET,
    })

    const body = new TextEncoder().encode('id,name\n1,Alice\n')
    const written = await Effect.runPromise(
      storage.service.putObject({
        prefix: 'exports',
        mimeType: 'text/csv',
        body,
      }),
    )
    expect(written.sizeBytes).toBe(body.byteLength)

    const loaded = await Effect.runPromise(
      storage.service.getObject(written.objectKey, {
        expectedEtag: written.etag ?? undefined,
        expectedVersionId: written.versionId ?? undefined,
      }),
    )
    expect(loaded).not.toBeNull()
    expect(new TextDecoder().decode(loaded ?? undefined)).toBe('id,name\n1,Alice\n')
  })
})
