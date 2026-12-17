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
  const { compileAdminMessages } = await import('./project.inlang/paraglide.config.ts')
  await compileAdminMessages()
}
