import { describe, expect, it } from 'vitest'

import { createFeatureAiCapabilities } from '#ai-capabilities'
import { createAiCapabilityRegistry } from '#shared/ai-capabilities'
import type { AiJson } from '#shared/ai-capability-types'
import { canAccessExecutionSnapshot, redactSnapshotValues } from '#shared/ai-snapshot-projection'
import type { Permission } from '@verluma/contract'

const registry = createAiCapabilityRegistry(createFeatureAiCapabilities())
const id = '0195b4e2-0000-7000-8000-000000000601'
const other = '0195b4e2-0000-7000-8000-000000000602'
const pagination = { page: 2, pageSize: 2, total: 5, totalPages: 3 }
const samples: {
  name: string
  permission: Permission
  row: Record<string, AiJson>
  redact: string
}[] = [
  {
    name: 'queryUsers',
    permission: 'user:read',
    row: {
      id,
      name: '测试账号',
      username: 'sample',
      status: 'active',
      departmentId: null,
      departmentCode: null,
      departmentName: null,
      roleCodes: ['member'],
    },
    redact: 'name',
  },
  {
    name: 'queryDictTypes',
    permission: 'dict:read',
    row: { id, name: '状态', code: 'trial', status: 'active' },
    redact: 'code',
  },
  {
    name: 'queryDictItems',
    permission: 'dict:read',
    row: { id, dictTypeId: other, label: '通过', value: 'pass', status: 'active', sortOrder: 0 },
    redact: 'value',
  },
]

describe.each(samples)('$name', ({ name, permission, row, redact }) => {
  const tool = registry.getReadTool(name)!
  const input = { page: 2, pageSize: 2, ...(name === 'queryDictItems' && { dictTypeId: other }) }
  const fields = new Set([redact])
  const items = [row, { ...row, id: other }]
  const raw = {
    items: items.map((item) => ({
      ...item,
      extra: { secret: '内部' },
      privateNote: '仅业务使用',
    })),
    pagination: { ...pagination, privateNote: '内部统计' },
    nextCursor: '不能混用游标',
    privateNote: '仅内部查看',
  }
  const expected = { items, pagination }
  const redacted = {
    items: items.map((item) =>
      Object.fromEntries(Object.entries(item).filter(([key]) => key !== redact)),
    ),
    pagination,
  }

  it('固定权限和查询契约均由已注册工具校验', () => {
    expect(tool.inputSchema(new Set(['ai:use']))).toBeNull()
    expect(tool.inputSchema(new Set([permission]))).not.toBeNull()
    expect(tool.parse(input).requiredReadPermissions).toEqual([permission])
    expect(() => tool.parse({ ...input, fields: ['privateNote'] })).toThrow(/fields/)
    expect(() => tool.parse({ ...input, pageSize: 51 })).toThrow(/pageSize/)
  })

  it('逐行投影，两条记录均脱敏，只保留偏移分页元数据', () => {
    expect(tool.projectForModel(raw, new Set()).value).toEqual(expected)
    expect(tool.projectForModel(raw, fields)).toEqual({ value: redacted, hits: 2 })
    expect(tool.projectForModel({ ...raw, items: [] }, fields).value).toEqual({
      items: [],
      pagination,
    })
  })

  it('旧快照按当前权限和脱敏规则复核，卡片与模型重裁均拒绝未声明字段', () => {
    const gate = canAccessExecutionSnapshot({
      actorId: id,
      executionActorId: id,
      actorDepartmentId: null,
      executionDepartmentId: null,
      allowedPermissions: new Set([permission]),
      currentScope: { kind: 'ALL' },
      capturedScope: { kind: 'ALL' },
      snapshot: {
        projectionVersion: 'v3',
        requiredReadPermissions: [permission],
        redactFieldsHash: 'a'.repeat(64),
        egressPolicyId: 'internal',
        cardArgs: null,
        modelArgs: input,
        cardResult: raw,
        modelOutput: raw,
      },
      currentRedactFieldsHash: 'b'.repeat(64),
      currentRedactFields: fields,
      currentEgressPolicyId: 'internal',
    })
    expect(gate.status).toBe('redacted_tightened')
    if (gate.status !== 'redacted_tightened') {
      throw new Error('历史快照未执行脱敏')
    }
    expect(gate.proseAllowed).toBe(false)
    const replay = tool.reprojectStoredResult?.(gate.cardResult, fields)
    expect(replay).toEqual({ cardResult: redacted, modelOutput: redacted })
    const cardResult = tool.projectCardResult?.(raw)
    expect(cardResult).toEqual(expected)
    const { values, redactHits } = redactSnapshotValues(
      {
        cardArgs: null,
        modelArgs: input,
        cardResult: cardResult ?? null,
        modelOutput: tool.projectForModel(raw, new Set()).value,
      },
      fields,
    )
    expect(values).toEqual({ cardArgs: null, modelArgs: input, ...replay })
    expect(redactHits).toBe(4)
  })
})

it('非分页分支保留部门澄清和字典类型详情', () => {
  const users = registry.getReadTool('queryUsers')!
  const dicts = registry.getReadTool('queryDictTypes')!
  const prompt = { status: 'department_required' }
  expect(users.projectForModel({ ...prompt, privateNote: '内部' }, new Set()).value).toEqual(prompt)
  const detail = { id, code: 'trial', name: '状态', status: 'active' }
  expect(dicts.projectForModel({ ...detail, privateNote: '内部' }, new Set()).value).toEqual(detail)
})

it('用户卡片可保留获准邮箱，模型及历史重投影不能从卡片补全字段', () => {
  const tool = registry.getReadTool('queryUsers')!
  const row = { id, status: 'active', email: 'test@example.invalid' }
  const card = { items: [row], pagination }
  const model = { items: [{ id }], pagination }
  expect(tool.projectCardResult?.(card)).toEqual(card)
  expect(tool.projectForModel(card, new Set()).value).toEqual({
    items: [{ id, status: 'active' }],
    pagination,
  })
  expect(tool.reprojectStoredResult?.(card, new Set(), model)).toEqual({
    cardResult: card,
    modelOutput: model,
  })
})
