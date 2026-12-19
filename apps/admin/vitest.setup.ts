import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  interface ProvidedContext {
    lazyAdminMessagesTrial?: boolean
  }
}

// Node 单测不启动 Vite 的监听服务。仅专用试验入口在首次解析消息模块时生成。
export async function setup(project: TestProject) {
  if (project.getProvidedContext().lazyAdminMessagesTrial) {
    return
  }
  await prepareAdminMessages()
}

export async function prepareAdminMessages() {
  // CLI 会先比对磁盘上的生成物。重复运行单测时不重写相同文件，避免刷新正在开发的页面。
  await promisify(execFile)('pnpm', ['run', 'i18n:compile'], { cwd: import.meta.dirname })
}
