import { createWebhookHatchetTasks } from '../infra/webhook.layer.ts'
import { createModuleTasks } from './modules.gen.ts'
import { createFeatureHatchetTasks } from './tasks.gen.ts'

/** 汇总所有注册到 Hatchet Worker 的 Effect 任务（基础设施任务 + 自动聚合的业务切片任务） */
export function createAppHatchetTasks() {
  const tasks = [
    ...createWebhookHatchetTasks(),
    ...createFeatureHatchetTasks(),
    ...createModuleTasks(),
  ] as const
  const names = new Set<string>()
  for (const task of tasks) {
    if (names.has(task.name)) {
      throw new Error(`Hatchet 任务重复注册：${task.name}`)
    }
    names.add(task.name)
  }
  return tasks
}
