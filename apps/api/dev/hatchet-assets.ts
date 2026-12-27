import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, link, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

import { resolveWorkspacePath } from '../src/shared/workspace-path.ts'

// 引擎使用 GitHub 发布资产的 SHA-256。PG 校验 Maven 上校验过的 JAR 中实际执行的 txz。
// 版本必须与 sidecar 引用的 embedded-postgres Go 模块的 DefaultConfig 保持一致。
export const embeddedVersion = 'v0.123.4'
const postgresVersion = '18.3.0'
const checksums: Partial<Record<string, readonly [engine: string, archive: string, jar: string]>> =
  {
    darwin_arm64: [
      'ee375585981cea87a76a5ae6e8b092297f0f92f2685b6d7fd92eee4f1e7fe540',
      '61f9b7026404f15abd4ec7e5724f672795c08cecc58ece212f85da3bf4de2b91',
      'a18ec9ec6a905e04f5a08a8f7870bddadd635feb54dee332a3daf80fada3cb1a',
    ],
    darwin_amd64: [
      '845011032a3c4cfba300d6a13ff3f3b72a6144eed178f3c1cc8b7a5fb986c923',
      '2c5f22fa675ee78264a2ea8c7543310c32590465a4f72fb4287ca65ec484f7dd',
      'cb68c57232945f5e74db946e6077d70cec56bfed35959b21acc750cc80ca0977',
    ],
    linux_arm64: [
      'c27dab408e29847841ca88c640f849126b9232735f18ac8ec38bd90f308a5568',
      'f9695b61cff9e5c9b8e02a938158740a711c7a55304dd49ca634c8b947bf6b27',
      '1fb555a6602c13a113ab1f0cc9224d599948e85e51ac5f001393605505eaf78e',
    ],
    linux_amd64: [
      'e3261def143d49d5e12d3ef5ffa344f82c9d506fb5553bd801121c3652200d59',
      'e09b13df10e9df257275d498b19b8c214a3e86d7a5d8cd263b0860e308e8b0b6',
      '1974c3a59c3ae010e9818e81637e425aad94eaac26e4ef533b42e081fe7ca345',
    ],
  }

async function extractPostgres(jar: string) {
  const { stdout } = await promisify(execFile)('unzip', ['-p', jar, '*.txz'], {
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
  })
  return stdout
}

async function ensureAsset(
  file: string,
  url: string,
  digest: string,
  offline: boolean,
  jarHash?: string,
) {
  const verify = (bytes: Buffer, expected = digest) => {
    if (createHash('sha256').update(bytes).digest('hex') !== expected) {
      throw new Error(`Hatchet 开发文件校验失败，请核实来源并重新预置 ${file}`)
    }
  }
  try {
    verify(await readFile(file))
    if (!jarHash) {
      await access(file, constants.X_OK)
    }
    return
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error
    }
  }
  if (offline) {
    throw new Error(
      `缺少 Hatchet 离线文件 ${file}，请先运行 node apps/api/dev/hatchet-assets.ts 预置`,
    )
  }
  process.stderr.write(`[Hatchet] 首次下载 ${url}\n`)
  const tmp = `${file}.${randomUUID()}`
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  try {
    // 支持系统 HTTP / SOCKS 代理，忽略用户 curl 配置并只跟随 HTTPS 重定向。
    const { stdout } = await promisify(execFile)(
      'curl',
      [
        '--disable',
        '--fail',
        '--silent',
        '--show-error',
        '--location',
        '--proto',
        '=https',
        '--proto-redir',
        '=https',
        '--max-time',
        '240',
        url,
      ],
      { encoding: 'buffer', maxBuffer: 192 * 1024 * 1024 },
    )
    let bytes: Buffer = stdout
    if (jarHash) {
      verify(bytes, jarHash)
      await writeFile(tmp + '.jar', bytes, { flag: 'wx', mode: 0o600 })
      bytes = await extractPostgres(tmp + '.jar')
    }
    verify(bytes)
    await writeFile(tmp, bytes, { flag: 'wx', mode: jarHash ? 0o600 : 0o700 })
    try {
      // 并发启动时仅首次下载者写入，保留用户已有缓存。
      await link(tmp, file)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
        throw error
      }
      verify(await readFile(file))
    }
  } finally {
    await rm(tmp, { force: true })
    await rm(tmp + '.jar', { force: true })
  }
}

export function embeddedAssets(
  root: string,
  platform: string = process.platform,
  architecture: string = process.arch,
) {
  const arch = architecture === 'x64' ? 'amd64' : architecture
  const target = `${platform}_${arch}`
  const hashes = checksums[target]
  if (!hashes) {
    throw new Error(`Hatchet Embedded 不支持 ${target}，请使用 pnpm run setup --workflows`)
  }
  const sidecar = `hatchet-embedded-sidecar_${target}`
  const pg = `embedded-postgres-binaries-${platform}-${arch === 'arm64' ? 'arm64v8' : arch}`
  const home = resolve(root, embeddedVersion, target)
  const binaryPath = join(home, sidecar)
  const pgPath = join(home, '.embedded-postgres-go', `${pg}-${postgresVersion}.txz`)
  return {
    home,
    binaryPath,
    pgPath,
    checksum: hashes[0],
    async prepare(offline: boolean) {
      if (platform === 'linux') {
        const alpine = await lstat('/etc/alpine-release').catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') {
            throw error
          }
          return undefined
        })
        if (alpine) {
          throw new Error(
            'Alpine Linux 请使用 pnpm run setup --workflows，防止内置 PG 静默下载其他版本',
          )
        }
      }
      await Promise.all([
        ensureAsset(
          binaryPath,
          `https://github.com/hatchet-dev/hatchet-embedded/releases/download/${embeddedVersion}/${sidecar}`,
          hashes[0],
          offline,
        ),
        ensureAsset(
          pgPath,
          `https://repo1.maven.org/maven2/io/zonky/test/postgres/${pg}/${postgresVersion}/${pg}-${postgresVersion}.jar`,
          hashes[1],
          offline,
          hashes[2],
        ),
      ])
      // 引擎的 CLI 发现功能会写当前用户配置并打开系统钥匙串。该专用目录只读，
      // SDK 使用自己的临时握手文件即可，无需访问用户凭据或交互。
      const profile = join(home, '.hatchet')
      await mkdir(profile, { recursive: true, mode: 0o500 })
      const info = await lstat(profile)
      if (!info.isDirectory() || (info.mode & 0o222) !== 0) {
        throw new Error(`请为 Hatchet 使用只读的 CLI 配置目录 ${profile}`)
      }
    },
  }
}

export function devAssets() {
  const cache = process.env.VERLUMA_HATCHET_CACHE
  if (cache && !isAbsolute(cache)) {
    throw new Error('VERLUMA_HATCHET_CACHE 必须是绝对路径')
  }
  return embeddedAssets(cache || resolveWorkspacePath('.cache/hatchet-assets'))
}

if (import.meta.main) {
  const assets = devAssets()
  await assets.prepare(process.env.VERLUMA_HATCHET_OFFLINE === '1')
  process.stdout.write(`已验证 Hatchet Embedded 和 PostgreSQL 运行文件 ${assets.home}\n`)
}
