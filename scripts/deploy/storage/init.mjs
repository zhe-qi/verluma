import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const requireApi = createRequire(new URL('../../../apps/api/package.json', import.meta.url))
const {
  // module:exports
  CreateMultipartUploadCommand,
  AbortMultipartUploadCommand,
  // endmodule
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketCorsCommand,
  PutBucketPolicyCommand,
  PutBucketVersioningCommand,
  GetBucketVersioningCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  HeadObjectCommand,
  GetObjectCommand,
  DeleteObjectsCommand,
  S3Client,
} = requireApi('@aws-sdk/client-s3')

export async function initializeStorage(env) {
  const Bucket = env.S3_BUCKET
  const Principal = env.S3_ACCESS_KEY_ID
  const origin = new URL(env.ADMIN_ORIGIN).origin
  assert.equal(origin, env.ADMIN_ORIGIN, 'ADMIN_ORIGIN 必须是单一来源')
  assert.match(Principal, /^[a-zA-Z0-9_-]{3,128}$/)
  assert.match(Bucket, /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
  assert.ok(env.VGW_ROOT_ACCESS_KEY && env.VGW_ROOT_SECRET_KEY && env.S3_SECRET_ACCESS_KEY)
  assert.notEqual(Principal, env.VGW_ROOT_ACCESS_KEY)
  assert.ok(env.S3_SECRET_ACCESS_KEY !== env.VGW_ROOT_SECRET_KEY, '禁止复用管理密钥')
  const endpoint = new URL(env.S3_ENDPOINT)
  assert.ok(
    ['localhost', '127.0.0.1', 'versitygw'].includes(endpoint.hostname) &&
      endpoint.pathname === '/' &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.search &&
      !endpoint.hash,
    '仅允许初始化本地网关',
  )
  const client = (accessKeyId, secretAccessKey) =>
    new S3Client({
      endpoint: endpoint.origin,
      region: env.S3_REGION || 'us-east-1',
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId, secretAccessKey },
    })
  const root = client(env.VGW_ROOT_ACCESS_KEY, env.VGW_ROOT_SECRET_KEY)
  const app = client(Principal, env.S3_SECRET_ACCESS_KEY)
  try {
    try {
      await root.send(new HeadBucketCommand({ Bucket }))
    } catch (error) {
      if (error.$metadata?.httpStatusCode !== 404) {
        throw error
      }
      await root.send(new CreateBucketCommand({ Bucket }))
    }
    await root.send(
      new PutBucketVersioningCommand({ Bucket, VersioningConfiguration: { Status: 'Enabled' } }),
    )
    assert.equal((await root.send(new GetBucketVersioningCommand({ Bucket }))).Status, 'Enabled')
    await root.send(
      new PutBucketCorsCommand({
        Bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: [origin],
              AllowedMethods: ['GET', 'PUT', 'HEAD'],
              AllowedHeaders: ['Content-Type', 'If-None-Match', 'x-amz-checksum-sha256'],
              ExposeHeaders: ['ETag', 'x-amz-version-id', 'x-amz-checksum-sha256'],
              MaxAgeSeconds: 300,
            },
          ],
        },
      }),
    )
    const arn = 'arn:aws:s3:::' + Bucket
    const prefixes = ['uploads', 'objects', 'avatars', 'exports', 'imports', 'archives']
    const Policy = JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Principal, Action: ['s3:ListBucketVersions'], Resource: arn },
        // module:exports
        {
          Effect: 'Allow',
          Principal,
          Action: ['s3:AbortMultipartUpload'],
          Resource: ['imports', 'exports'].map((prefix) => arn + '/' + prefix + '/*'),
        },
        // endmodule
        {
          Effect: 'Allow',
          Principal,
          Action: [
            's3:GetObject',
            's3:GetObjectVersion',
            's3:PutObject',
            's3:DeleteObject',
            's3:DeleteObjectVersion',
          ],
          Resource: prefixes.map((prefix) => arn + '/' + prefix + '/*'),
        },
      ],
    })
    await root.send(new PutBucketPolicyCommand({ Bucket, Policy }))

    // module:exports
    // 确认中断路径有权释放本次分段。失败时仅由初始化身份补偿该次上传。
    const destination = { Bucket, Key: 'exports/' + randomUUID() }
    const { UploadId } = await app.send(new CreateMultipartUploadCommand(destination))
    assert.ok(UploadId, '缺少分段上传标识')
    const abort = new AbortMultipartUploadCommand({ ...destination, UploadId })
    try {
      await app.send(abort)
    } catch (error) {
      await root.send(abort)
      throw error
    }
    // endmodule
    // 用运行账号读写临时版本，同时验证扩展属性、版本列举及批量回收。
    const Key = 'objects/' + randomUUID()
    const Body = Buffer.from(randomUUID())
    const ChecksumSHA256 = createHash('sha256').update(Body).digest('base64')
    const { VersionId } = await app.send(
      new PutObjectCommand({ Bucket, Key, Body, ChecksumSHA256, IfNoneMatch: '*' }),
    )
    assert.ok(VersionId && VersionId !== 'null', '版本标识缺失')
    try {
      const head = await app.send(new HeadObjectCommand({ Bucket, Key, ChecksumMode: 'ENABLED' }))
      assert.equal(head.VersionId, VersionId)
      assert.equal(head.ChecksumSHA256, ChecksumSHA256)
      const response = await app.send(new GetObjectCommand({ Bucket, Key, VersionId }))
      assert.ok(Body.equals(await response.Body.transformToByteArray()))
      const page = await app.send(new ListObjectVersionsCommand({ Bucket, Prefix: Key }))
      assert.ok(page.Versions?.some((entry) => entry.Key === Key && entry.VersionId === VersionId))
      const anonymous = await fetch(endpoint.origin + '/' + Bucket + '/' + Key, {
        method: 'HEAD',
        redirect: 'error',
      })
      assert.equal(anonymous.status, 403, '匿名访问未被拒绝')
    } finally {
      const result = await app.send(
        new DeleteObjectsCommand({ Bucket, Delete: { Objects: [{ Key, VersionId }] } }),
      )
      assert.ok(!result.Errors?.length, '回收测试版本失败')
    }
    process.stdout.write('已验证私有桶、版本管理、应用读写和版本回收\n')
  } finally {
    app.destroy()
    root.destroy()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await initializeStorage(process.env)
}
