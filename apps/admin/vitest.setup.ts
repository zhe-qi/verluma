import { execFile } from 'node:child_process'
import process from 'node:process'
import { promisify } from 'node:util'

export async function setup() {
  // CLI 会先比对磁盘上的生成物。重复运行单测时不重写相同文件，避免刷新正在开发的页面。
  // Stryker 沙箱与原仓库共用 node_modules，不能在沙箱里自动重装依赖。
  const env = process.env.STRYKER_MUTATOR_WORKER
    ? { ...process.env, pnpm_config_verify_deps_before_run: 'false' }
    : process.env
  await promisify(execFile)('pnpm', ['run', 'i18n:compile'], { cwd: import.meta.dirname, env })
}
