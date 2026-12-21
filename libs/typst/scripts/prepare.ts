import { execFile } from 'node:child_process'
import { access, chmod, copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { parseArgs, promisify } from 'node:util'

import {
  font,
  fontDigest,
  releaseFor,
  resolveTypstAssets,
  target,
  verifyFile,
  version,
} from '../src/assets.ts'

const execute = promisify(execFile)
const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  )
const { values } = parseArgs({
  options: {
    target: { type: 'string', default: target },
    offline: { type: 'boolean' },
    check: { type: 'boolean' },
  },
})
const platform = values.target
const release = releaseFor(platform)
const root = resolve(import.meta.dirname, '..')
const destination = join(root, 'bin', platform)
const cache = resolve(
  process.env.TYPST_CACHE_DIR || join(homedir(), '.cache', 'verluma', 'typst', version),
)
const offline = join(root, 'offline', platform)
const local = values.offline || process.env.TYPST_OFFLINE === '1' || (await exists(offline))
const executable = platform.startsWith('win32-') ? 'typst.exe' : 'typst'

async function prepare(name: string, digest: string, url: string, override?: string) {
  const out = join(destination, name)
  if (override) {
    await verifyFile(override, digest)
    return
  }
  if (await exists(out)) {
    await verifyFile(out, digest)
    return
  }
  if (values.check) {
    throw new Error('缺少打印资源，请先运行 pnpm build:printing')
  }
  const cached = join(cache, platform, name)
  const source = local ? join(offline, name) : cached
  if (!local && !(await exists(cached))) {
    await mkdir(cache, { recursive: true })
    const stage = await mkdtemp(join(cache, 'download-'))
    try {
      const download = join(stage, 'download')
      await execute('curl', [
        '--proto',
        '=https',
        '--proto-redir',
        '=https',
        '-fsSL',
        '--retry',
        '2',
        '--max-time',
        '120',
        '--max-filesize',
        '33554432',
        '-o',
        download,
        url,
      ])
      let file = download
      if (name === executable) {
        await verifyFile(download, release.digest)
        await execute('tar', ['-xf', download, '-C', stage])
        file = join(stage, release.archive.split('.')[0]!, executable)
      }
      await verifyFile(file, digest)
      await mkdir(join(cache, platform, 'fonts'), { recursive: true })
      await rename(file, cached)
    } finally {
      await rm(stage, { force: true, recursive: true })
    }
  }
  await verifyFile(source, digest)
  await mkdir(join(destination, 'fonts'), { recursive: true })
  await copyFile(source, out)
  if (name === executable) {
    await chmod(out, 0o755)
  }
  await verifyFile(out, digest)
}

await prepare(
  executable,
  release.binary,
  `https://github.com/typst/typst/releases/download/v${version}/${release.archive}`,
  platform === target ? process.env.TYPST_BIN_PATH : undefined,
)
await prepare(
  join('fonts', font),
  fontDigest,
  `https://raw.githubusercontent.com/notofonts/noto-cjk/Sans2.004/Sans/OTF/SimplifiedChinese/${font}`,
  platform === target && process.env.TYPST_FONT_DIR
    ? join(process.env.TYPST_FONT_DIR, font)
    : undefined,
)
if (platform === target) {
  const { binary } = await resolveTypstAssets()
  if (
    (
      await execute(binary, ['--version'], { encoding: 'utf8', timeout: 5000, env: {} })
    ).stdout.trim() !== 'typst 0.15.1 (9dfd3a08)'
  ) {
    throw new Error('Typst 版本不匹配')
  }
}
process.stdout.write(`已校验 Typst ${version} 与简体中文字体（${platform}）\n`)
