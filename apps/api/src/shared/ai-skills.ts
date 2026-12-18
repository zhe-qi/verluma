import { Effect } from 'effect'
import { z } from 'zod'

import {
  defineReadTool,
  type AiBusinessSkill,
  type AiJson,
  type AiReadToolCapability,
} from '#shared/ai-capability-types'
import type { Permission } from '@verluma/contract'

export const AI_SKILL_READ_TOOL = 'readBusinessSkill'

interface AvailableSkill {
  readonly skill: AiBusinessSkill
  readonly required: readonly [Permission, ...Permission[]]
}

export function createAiSkillCatalog(
  skills: readonly AiBusinessSkill[],
  tools: ReadonlyMap<string, AiReadToolCapability>,
) {
  const catalog = new Map<string, AvailableSkill>()
  for (const skill of skills) {
    const permissions = skill.requiredTools.map((name) => tools.get(name)?.fixedReadPermissions)
    // 缺模块、工具已移除或需要根据运行参数判定权限时，不发布该技能。
    if (!permissions.length || !permissions.every((permission) => permission !== undefined)) {
      continue
    }
    if (catalog.has(skill.name)) {
      throw new Error(`业务技能重复注册：${skill.name}`)
    }
    catalog.set(skill.name, { skill, required: ['ai:use', ...new Set(permissions.flat())] })
  }

  function canRead(entry: AvailableSkill, allowed: ReadonlySet<Permission>) {
    return entry.required.every((permission) => allowed.has(permission))
  }

  const tool = catalog.size
    ? defineReadTool({
        name: AI_SKILL_READ_TOOL,
        description: '按需读取相关业务指引。指引不授予权限，结论须用当前业务数据核实。',
        shape: { name: z.enum([...catalog.keys()]) },
        inputSchema(allowed, schema) {
          const visible = [...catalog.values()].filter((entry) => canRead(entry, allowed))
          if (!visible.length) {
            return null
          }
          const name = z
            .enum(visible.map(({ skill }) => skill.name))
            .describe(visible.map(({ skill }) => `${skill.name} ${skill.description}`).join('\n'))
          return z.toJSONSchema(schema.extend({ name }), { io: 'input' })
        },
        required: ({ name }) => catalog.get(name)!.required,
        modelFields: ['name', 'version', 'body'],
        execute: ({ name }) => {
          const { version, body } = catalog.get(name)!.skill
          return Effect.succeed({ name, version, body })
        },
      })
    : undefined

  function isCurrentSkill(output: AiJson, allowed: ReadonlySet<Permission>) {
    if (
      !output ||
      typeof output !== 'object' ||
      Array.isArray(output) ||
      typeof output.name !== 'string'
    ) {
      return false
    }
    const entry = catalog.get(output.name)
    return Boolean(
      entry &&
      canRead(entry, allowed) &&
      entry.skill.version === output.version &&
      entry.skill.body === output.body,
    )
  }

  return { tool, isCurrentSkill }
}
