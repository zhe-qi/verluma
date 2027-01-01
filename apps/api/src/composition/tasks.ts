import type { AppEnv } from '#infra/env'

import { createOutboxDispatchTask } from '../infra/outbox.ts'
import { createWebhookHatchetTasks, WEBHOOK_PROCESS_TASK } from '../infra/webhook.layer.ts'
import { createModuleTasks } from './modules.gen.ts'
import { createFeatureHatchetTasks } from './tasks.gen.ts'

/** 汇总所有注册到 Hatchet Worker 的 Effect 任务（基础设施任务 + 自动聚合的业务切片任务） */
export function createAppHatchetTasks(webhookProcessingEnabled = false, env?: AppEnv) {
  const candidates = [
    ...createWebhookHatchetTasks(),
    ...createFeatureHatchetTasks(),
    ...createModuleTasks(),
  ] as const
  // 关闭的任务既不注册消费者，也不领取待补投记录。静态清单检查仍能枚举全部任务。
  const tasks = candidates.filter((task) => !env || !task.enabled || task.enabled(env))
  const dispatch = createOutboxDispatchTask(
    tasks.filter(
      (task) => task.outbox && (task.name !== WEBHOOK_PROCESS_TASK || webhookProcessingEnabled),
    ),
  )
  const registered = [...tasks, dispatch] as const
  const names = new Set<string>()
  for (const task of registered) {
    if (names.has(task.name)) {
      throw new Error(`Hatchet 任务重复注册：${task.name}`)
    }
    names.add(task.name)
  }
  return registered
}
