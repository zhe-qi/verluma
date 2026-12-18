import { execFileSync } from 'node:child_process'
import process from 'node:process'

export interface DevApp {
  name: string
  packageName: string
}

interface TaskGraph {
  packages: Record<string, { name?: string }>
  tasks: Record<string, { package: string; name: string }>
}

// 以 vp 的工作区为准，避免递归启动根 dev，也不把库的 watch 任务当成应用。
export function devApps(graph: TaskGraph): DevApp[] {
  const apps: DevApp[] = []
  for (const task of Object.values(graph.tasks)) {
    if (task.name !== 'dev' || !/^apps\/[^/]+$/.test(task.package)) {
      continue
    }
    const name = task.package.slice(5)
    const packageName = graph.packages[task.package]?.name
    if (!packageName) {
      throw new Error(`${task.package} 缺少包名，无法启动 dev`)
    }
    apps.push({ name, packageName })
  }
  return apps
}

export function discoverApps(vp: string) {
  const json = execFileSync(process.execPath, [vp, 'run', '--json'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  return devApps(JSON.parse(json))
}
