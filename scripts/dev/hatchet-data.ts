import { lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'

/**
 * 上游 embedded-postgres 会在启动时重建 runtime，PG_VERSION 缺失或不匹配时
 * 也会清空 data。仅允许它接触本项目认领的目录，并与 --reset 互斥。
 */
export function acquireHatchetDirectory(directory: string, reset = false) {
  const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
  const marker = join(directory, '.verluma-hatchet')
  const lock = directory + '.running'
  mkdirSync(dirname(directory), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  } catch (cause) {
    throw new Error(`无法独占 Hatchet 目录，请检查是否已有进程运行和锁文件 ${lock}`, { cause })
  }
  const release = () => unlinkSync(lock)
  try {
    if (!reset) {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
    }
    if (!stat(directory) && reset) {
      return release
    }
    const data = join(directory, 'data')
    for (const path of [directory, data, join(directory, 'runtime')]) {
      const info = stat(path)
      if (info && !info.isDirectory()) {
        throw new Error(`拒绝使用符号链接或非目录：${path}`)
      }
    }
    if (!reset && readdirSync(directory).length === 0) {
      writeFileSync(marker, '', { flag: 'wx', mode: 0o600 })
    }
    if (!stat(marker)?.isFile() || stat(join(data, 'postmaster.pid'))) {
      throw new Error(`拒绝使用未标记或 PostgreSQL 可能仍在运行的 Hatchet 目录：${directory}`)
    }
    if (!reset && stat(data)) {
      const version = join(data, 'PG_VERSION')
      if (!stat(version)?.isFile() || !/^18\n?$/.test(readFileSync(version, 'utf8'))) {
        throw new Error(`Hatchet 数据库版本缺失或不兼容，请先备份并检查 ${version}`)
      }
    }
    return release
  } catch (error) {
    release()
    throw error
  }
}
