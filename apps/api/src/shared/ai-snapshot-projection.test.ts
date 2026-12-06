import { describe, expect, it } from 'vitest'

import { canAccessExecutionSnapshot, redactSnapshotValues } from '#shared/ai-snapshot-projection'
import type { AiExecutionSnapshot, Permission } from '@verluma/contract'

const values = {
  cardArgs: { skip: { skip: '忽略子树' }, id: '卡片参数' },
  cardResult: [{ skip: 1, keep: '卡片结果' }],
  modelArgs: { nested: { skip: 2, id: '模型参数' } },
  modelOutput: ['模型结果', { skip: 3 }],
}
const clipped = {
  cardArgs: { id: '卡片参数' },
  cardResult: [{ keep: '卡片结果' }],
  modelArgs: { nested: { id: '模型参数' } },
  modelOutput: ['模型结果', {}],
}
const snapshot: AiExecutionSnapshot = {
  ...values,
  projectionVersion: 'v3',
  requiredReadPermissions: ['user:read'],
  redactFieldsHash: 'a'.repeat(64),
  egressPolicyId: 'internal',
}
const context = {
  executionActorId: '操作者',
  actorId: '操作者',
  executionDepartmentId: null,
  actorDepartmentId: null,
  capturedScope: { kind: 'ALL' },
  currentScope: { kind: 'ALL' },
  allowedPermissions: new Set<Permission>(['user:read']),
  currentRedactFields: new Set(['skip']),
  currentRedactFieldsHash: 'b'.repeat(64),
  currentEgressPolicyId: 'internal',
  snapshot,
} as const

describe('冻结快照的四种投影', () => {
  it('写入和重新展示采用相同裁剪，按移除的子树计数，并保留各自的卡片和模型数据', () => {
    expect(redactSnapshotValues(values, context.currentRedactFields)).toEqual({
      values: clipped,
      redactHits: 4,
    })
    expect(canAccessExecutionSnapshot(context)).toEqual({
      status: 'redacted_tightened',
      proseAllowed: false,
      ...clipped,
    })
    expect(
      canAccessExecutionSnapshot({
        ...context,
        currentRedactFieldsHash: snapshot.redactFieldsHash,
      }),
    ).toEqual({
      status: 'allowed',
      proseAllowed: true,
      ...values,
    })
    expect(values.cardArgs.skip).toEqual({ skip: '忽略子树' })
  })

  it('范围收窄、底层读权撤销和无快照的旧记录均不返回投影', () => {
    expect(canAccessExecutionSnapshot({ ...context, currentScope: { kind: 'SELF' } })).toEqual({
      status: 'denied',
      reason: 'scope_shrunk',
    })
    expect(canAccessExecutionSnapshot({ ...context, allowedPermissions: new Set() })).toEqual({
      status: 'denied',
      reason: 'permission_denied',
    })
    expect(canAccessExecutionSnapshot({ ...context, snapshot: null })).toEqual({
      status: 'denied',
      reason: 'missing_or_invalid_snapshot',
    })
  })

  it('策略一致时返回契约解码后的 JSON', () => {
    const legacy = Object.fromEntries([
      ['__proto__', false],
      ['keep', true],
    ])
    expect(
      canAccessExecutionSnapshot({
        ...context,
        currentRedactFieldsHash: snapshot.redactFieldsHash,
        snapshot: { ...snapshot, modelOutput: legacy },
      }),
    ).toEqual({ status: 'allowed', proseAllowed: true, ...values, modelOutput: { keep: true } })
  })
})
