import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'

export const version = '0.15.1'
export const font = 'NotoSansCJKsc-Regular.otf'
export const fontDigest = '2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b'
export const target = `${process.platform}-${process.arch}`

const releases = {
  'darwin-arm64': {
    archive: 'typst-aarch64-apple-darwin.tar.xz',
    digest: '48f62ed034aa3a7978309579ac6ca00045e2ef0da73114e8af27cfd8e74dc05a',
    binary: '7c4a136b377f3689400afe37b4f0fe3528d50faaa55cbb1106ac8a128f86ba1a',
  },
  'darwin-x64': {
    archive: 'typst-x86_64-apple-darwin.tar.xz',
    digest: '7f9fdd9584866245de9a79e0add8f9236fae6f40a8a45e2c4771ccc14db4e0fa',
    binary: 'a6fb5786e71f6f95d8323b326353770734c1e4624e7c108783ea578723916b46',
  },
  'linux-arm64': {
    archive: 'typst-aarch64-unknown-linux-musl.tar.xz',
    digest: '5aa8d74a3d906e60ea12a66ac2f37f8eef1b14cbad7182a745e393a10c23dcee',
    binary: '3088dd985a891d804a98c69db24dfca77a35878e45d40e38c79cf36d72bcd4c1',
  },
  'linux-x64': {
    archive: 'typst-x86_64-unknown-linux-musl.tar.xz',
    digest: 'a6d077d0a95eed5a2eba715b2dae06be954f624ccbf85758a03f389ded33118c',
    binary: '29273eaa04f6d00edd0c2bec578f565fc9c65be856bfbffc894567c68ed0b237',
  },
  'win32-arm64': {
    archive: 'typst-aarch64-pc-windows-msvc.zip',
    digest: '4ab28e1b71ec3184d38d580ab797f499b6770d952b6b19167be5cea5c2662e14',
    binary: '597aa7d38d47aba6c031939ad2b00cd83f3544029e7bbc2bb2270d560b6b4b6c',
  },
  'win32-x64': {
    archive: 'typst-x86_64-pc-windows-msvc.zip',
    digest: '19ce3551153c2fe7ee9fa2f95208310c8f4d3209fedb699e0333faf8913f6736',
    binary: '081217a463adb006f8894b44227fe4b9c9e91fc85f5463d5948e8370db9bb31e',
  },
}

export function releaseFor(platform: string) {
  if (!Object.hasOwn(releases, platform)) {
    throw new Error('不支持该 Typst 平台')
  }
  return releases[platform as keyof typeof releases]
}

// 同一进程仅在文件被替换或改写时重新计算摘要。生产资源由只读镜像提供。
const verified = new Map<string, string>()

export async function verifyFile(file: string, digest: string) {
  const info = await stat(file, { bigint: true })
  const stamp = [info.dev, info.ino, info.ctimeNs, info.size, digest].join(':')
  if (verified.get(file) === stamp) {
    return
  }
  if (!info.isFile() || info.size > 128n * 1024n * 1024n) {
    throw new Error('打印资源大小异常')
  }
  const sha = createHash('sha256')
  for await (const chunk of createReadStream(file)) {
    sha.update(chunk)
  }
  if (sha.digest('hex') !== digest) {
    throw new Error('打印资源校验失败')
  }
  verified.set(file, stamp)
}

export async function resolveTypstAssets() {
  const dir = resolve(import.meta.dirname, '../../../libs/typst/bin', target)
  const binary =
    process.env.TYPST_BIN_PATH ?? join(dir, process.platform === 'win32' ? 'typst.exe' : 'typst')
  const fontDir = process.env.TYPST_FONT_DIR ?? join(dir, 'fonts')
  if (!isAbsolute(binary) || !isAbsolute(fontDir)) {
    throw new Error('打印资源须使用绝对路径')
  }
  if (fontDir.includes(delimiter) || (await readdir(fontDir)).join() !== font) {
    throw new Error('打印字体目录不匹配')
  }
  await Promise.all([
    verifyFile(binary, releaseFor(target).binary),
    verifyFile(join(fontDir, font), fontDigest),
  ])
  return { binary, fontDir }
}
