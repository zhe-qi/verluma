import type { z } from 'zod'

import { defineReadTool } from '#shared/ai-capability-types'
import { ACTIONS, type Permission } from '@verluma/contract'

type Direction<S extends z.ZodRawShape> = Pick<
  Parameters<typeof defineReadTool<S>>[0],
  'name' | 'description' | 'shape' | 'execute' | 'currentTurnOnly'
> & { offsetFields: readonly [string, ...string[]] }

/** 仅装配显式提供的方向。反向筛选须由业务查询在范围内、分页前完成。 */
export function defineAiRelation<F extends z.ZodRawShape, R extends z.ZodRawShape>({
  from,
  to,
  forward,
  reverse,
}: {
  from: Permission
  to: Permission
  forward?: Direction<F>
  reverse?: Direction<R>
}) {
  const required = [from, to] as const
  if ((!forward && !reverse) || required.some((action) => ACTIONS[action].mutating !== false)) {
    throw new Error('关联查询必须声明两端读权限和至少一个查询方向')
  }
  return [
    ...(forward ? [defineReadTool({ ...forward, required })] : []),
    ...(reverse ? [defineReadTool({ ...reverse, required })] : []),
  ]
}
