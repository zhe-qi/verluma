import { expect, it, vi } from 'vitest'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { createAiCapabilityRegistry } from '#shared/ai-capabilities'

import { describeAiTools } from '../../http/ai-tools.ts'
import { USER_SELECTION_TOOL } from './logic.ts'

vi.mock('../../composition/scope-mode.gen.ts', () => ({ hasDepartmentScope: false }))

it('未安装部门时，即使伪造可操作视图也不发布按部门全选工具', () => {
  const tools = describeAiTools(
    createAiCapabilityRegistry(createFeatureAiCapabilities()),
    new Set(['ai:use', 'user:read', 'user:write']),
    true,
    false,
    true,
  )
  expect(tools.some((tool) => tool.name === 'queryUsers')).toBe(true)
  expect(tools.some((tool) => tool.name === USER_SELECTION_TOOL)).toBe(false)
})
