import { Effect } from 'effect'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import {
  createAiCapabilityRegistry,
  defineReadTool,
  type AiCapabilityContribution,
} from '#shared/ai-capabilities'
import { AI_SKILL_READ_TOOL } from '#shared/ai-skills'
import type { Permission } from '@verluma/contract'

// 使用真实业务工具和独立的测试目录，允许部署方停用任意内置技能。
const contributions: readonly AiCapabilityContribution[] = createFeatureAiCapabilities()
const tools = contributions.map(({ readTools }) => ({ readTools }))
const skill = {
  name: 'menu-access',
  description: '排查菜单权限',
  version: 'v1',
  body: '用当前授权核对',
  requiredTools: ['diagnoseMenuAccess'],
}
const directory: AiCapabilityContribution = {
  skills: [
    { ...skill, name: 'dict-maintenance', requiredTools: ['findDictTypeByCode'] },
    { ...skill, name: 'user-management', requiredTools: ['queryUsers', 'getUserDetail'] },
    skill,
  ],
}
const registry = createAiCapabilityRegistry([...tools, directory])
const reader = registry.getReadTool(AI_SKILL_READ_TOOL)!

describe('业务技能的发现与回放', () => {
  it('仅公布已授权的名称和用途，正文按需读取，执行计划保留跨领域权限', () => {
    expect(reader.inputSchema(new Set(['ai:use']))).toBeNull()
    expect(reader.inputSchema(new Set(['dict:read']))).toBeNull()
    const dictionary = reader.inputSchema(new Set(['ai:use', 'dict:read']))
    expect(dictionary).toMatchObject({ properties: { name: { enum: ['dict-maintenance'] } } })
    expect(JSON.stringify(dictionary)).not.toContain('menu-access')
    const allowed = new Set<Permission>(['ai:use', 'user:read'])
    expect(reader.inputSchema(allowed)).toMatchObject({
      properties: { name: { enum: ['user-management'] } },
    })
    allowed.add('role:read')
    const schema = JSON.stringify(reader.inputSchema(allowed))
    expect(schema).toContain(skill.description)
    expect(schema).not.toContain(skill.body)
    expect(reader.parse({ name: skill.name }).requiredReadPermissions).toEqual([
      'ai:use',
      'user:read',
      'role:read',
    ])
    expect(() => reader.parse({ name: '../users/SKILL.md' })).toThrow(z.ZodError)
    expect(() => reader.parse({ name: skill.name, script: 'run' })).toThrow(z.ZodError)
    const { name, version, body } = skill
    const output = reader.projectForModel(
      { ...skill, requiredTools: [...skill.requiredTools] },
      new Set(),
    ).value
    expect(output).toEqual({ name, version, body })
    expect(registry.isCurrentSkill(output, allowed)).toBe(true)
    expect(registry.isCurrentSkill({ name, version: 'old', body }, allowed)).toBe(false)
    expect(registry.isCurrentSkill({ name, version, body: '旧指引' }, allowed)).toBe(false)
    allowed.delete('role:read')
    expect(registry.isCurrentSkill(output, allowed)).toBe(false)
  })

  it('缺失、动态权限工具不能支撑技能，停用技能后原业务工具仍可独立使用', () => {
    const withoutSkills = createAiCapabilityRegistry(tools)
    expect(withoutSkills.getReadTool(AI_SKILL_READ_TOOL)).toBeUndefined()
    expect(withoutSkills.getReadTool('findDictTypeByCode')).toBeDefined()
    const allowed = new Set<Permission>(['ai:use', 'user:read', 'role:read'])
    const dynamic = defineReadTool({
      name: 'dynamic',
      description: '动态权限',
      shape: {},
      required: () => 'role:read',
      execute: () => Effect.succeed({}),
    })
    const unavailable = createAiCapabilityRegistry([
      {
        readTools: [dynamic],
        skills: [
          { ...skill, requiredTools: ['dynamic'] },
          { ...skill, name: 'other', requiredTools: ['missing'] },
        ],
      },
    ])
    expect(unavailable.getReadTool(AI_SKILL_READ_TOOL)).toBeUndefined()
    expect(unavailable.isCurrentSkill(skill, allowed)).toBe(false)
  })
})
