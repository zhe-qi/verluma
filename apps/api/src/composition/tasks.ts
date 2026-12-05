import { createWebhookHatchetTasks } from '../infra/webhook.layer.ts'
import { createFeatureHatchetTasks } from './tasks.gen.ts'

/** 汇总所有注册到 Hatchet Worker 的 Effect 任务（基础设施任务 + 自动聚合的业务切片任务） */
export function createAppHatchetTasks() {
  return [...createWebhookHatchetTasks(), ...createFeatureHatchetTasks()] as const
}
