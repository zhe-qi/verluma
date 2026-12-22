import { assert, it } from '@effect/vitest'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { createAiCapabilityRegistry } from '#shared/ai-capabilities'

it('仅向有读取权限的主体提供精确查询，参数与外发字段均为白名单', () => {
  const registry = createAiCapabilityRegistry(createFeatureAiCapabilities())
  const tool = registry.getReadTool('findDictTypeByCode')!
  assert.isNull(tool.inputSchema(new Set(['ai:use', 'dict:write'])))
  assert.isNotNull(tool.inputSchema(new Set(['dict:read'])))
  const plan = tool.parse({ code: '  order.status  ' })
  assert.deepEqual(plan.args, { code: 'order.status' })
  assert.deepEqual(plan.requiredReadPermissions, ['dict:read'])
  assert.throws(() => tool.parse({ code: '%' }))
  assert.throws(() => tool.parse({ code: 'order.status', status: 'active' }))
  const row = { id: 'type-id', code: 'order.status', name: '订单状态', status: 'active' }
  const raw = { ...row, description: '内部备注', isPublic: false, sortOrder: 10 }
  assert.deepEqual(tool.projectForModel(raw, new Set()).value, row)
  assert.notProperty(tool.projectForModel(raw, new Set(['name'])).value, 'name')
  assert.isNull(tool.projectForModel(null, new Set()).value)
})
