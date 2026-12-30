import { P, match } from 'ts-pattern'
import { z } from 'zod'

import {
  AiExecutionSnapshotSchema,
  AiScopeSnapshotSchema,
  type AiExecutionSnapshot,
  type AiScopeSnapshot,
  type Permission,
} from '@verluma/contract'

const JsonRecordSchema = z.record(z.string(), z.json())

type AiJson = AiExecutionSnapshot['modelOutput']
type SnapshotValues = Pick<
  AiExecutionSnapshot,
  'cardArgs' | 'cardResult' | 'modelArgs' | 'modelOutput'
>

export function redactSnapshotValues(values: SnapshotValues, fields: ReadonlySet<string>) {
  const cardArgs = redactAiFieldsWithStats(values.cardArgs, fields)
  const cardResult = redactAiFieldsWithStats(values.cardResult, fields)
  const modelArgs = redactAiFieldsWithStats(values.modelArgs, fields)
  const modelOutput = redactAiFieldsWithStats(values.modelOutput, fields)
  return {
    values: {
      cardArgs: cardArgs.value,
      cardResult: cardResult.value,
      modelArgs: modelArgs.value,
      modelOutput: modelOutput.value,
    },
    redactHits: cardArgs.hits + cardResult.hits + modelArgs.hits + modelOutput.hits,
  }
}

export function isScopeSubsumedBy(captured: AiScopeSnapshot, current: AiScopeSnapshot): boolean {
  return match([captured, current] as const)
    .with([{ kind: 'NONE' }, P._], [P._, { kind: 'NONE' }], () => false)
    .with([P._, { kind: 'ALL' }], [{ kind: 'SELF' }, P._], () => true)
    .with([{ kind: 'ALL' }, P._], [{ kind: 'DEPT' }, { kind: 'SELF' }], () => false)
    .with(
      [{ kind: 'DEPT' }, { kind: 'DEPT' }],
      ([previous, next]) => previous.departmentId === next.departmentId,
    )
    .with([{ kind: 'DEPT' }, { kind: 'DEPT_SET' }], ([previous, next]) =>
      next.departmentIds.includes(previous.departmentId),
    )
    .with([{ kind: 'DEPT_SET' }, { kind: 'DEPT_SET' }], ([previous, next]) => {
      const visible = new Set(next.departmentIds)
      return previous.departmentIds.every((id) => visible.has(id))
    })
    .with([{ kind: 'DEPT_SET' }, { kind: 'DEPT' }], ([previous, next]) =>
      previous.departmentIds.every((id) => id === next.departmentId),
    )
    .with(
      [{ kind: 'DEPT_SET' }, { kind: 'SELF' }],
      ([previous]) => previous.departmentIds.length === 0,
    )
    .exhaustive()
}

export function canAccessExecutionSnapshot(input: {
  executionActorId: string
  executionDepartmentId: string | null
  actorId: string
  actorDepartmentId: string | null
  allowedPermissions: ReadonlySet<Permission>
  currentScope: AiScopeSnapshot
  capturedScope: AiScopeSnapshot | null
  snapshot: unknown
  currentRedactFieldsHash: string
  currentRedactFields: ReadonlySet<string>
  currentEgressPolicyId: string
}) {
  if (
    input.executionActorId !== input.actorId ||
    input.executionDepartmentId !== input.actorDepartmentId
  ) {
    return { status: 'denied', reason: 'actor_or_department_changed' } as const
  }
  const captured = AiScopeSnapshotSchema.safeParse(input.capturedScope)
  const parsed = AiExecutionSnapshotSchema.safeParse(input.snapshot)
  if (!captured.success || !parsed.success) {
    return { status: 'denied', reason: 'missing_or_invalid_snapshot' } as const
  }
  const {
    egressPolicyId,
    requiredReadPermissions,
    redactFieldsHash,
    cardArgs,
    cardResult,
    modelArgs,
    modelOutput,
  } = parsed.data
  if (egressPolicyId !== input.currentEgressPolicyId) {
    return { status: 'denied', reason: 'egress_policy_changed' } as const
  }
  if (!requiredReadPermissions.every((p) => input.allowedPermissions.has(p))) {
    return { status: 'denied', reason: 'permission_denied' } as const
  }
  if (!isScopeSubsumedBy(captured.data, input.currentScope)) {
    return { status: 'denied', reason: 'scope_shrunk' } as const
  }
  if (redactFieldsHash === input.currentRedactFieldsHash) {
    return {
      status: 'allowed',
      proseAllowed: true,
      cardArgs,
      cardResult,
      modelArgs,
      modelOutput,
    } as const
  }
  return {
    status: 'redacted_tightened',
    proseAllowed: false,
    ...redactSnapshotValues(parsed.data, input.currentRedactFields).values,
  } as const
}

export function redactAiFieldsWithStats(
  value: AiJson,
  fields: ReadonlySet<string>,
): { value: AiJson; hits: number } {
  let hits = 0
  function visit(item: AiJson): AiJson {
    if (Array.isArray(item)) {
      return item.map(visit)
    }
    if (item === null || typeof item !== 'object') {
      return item
    }
    const kept: [string, AiJson][] = []
    for (const [key, child] of Object.entries(item)) {
      // 逐项覆盖也会暴露权限名。模型、卡片和历史快照必须同时裁剪。
      if (fields.has(key) || (key === 'scopeOverrides' && fields.has('permissions'))) {
        // 命中即移除整棵子树，后代不再重复计为独立裁剪。
        hits++
      } else {
        kept.push([key, visit(child)])
      }
    }
    return Object.fromEntries(kept)
  }
  return { value: visit(value), hits }
}

export function redactAiFields(value: AiJson, fields: ReadonlySet<string>): AiJson {
  return redactAiFieldsWithStats(value, fields).value
}

export function redactAiRecord(value: Record<string, AiJson>, fields: ReadonlySet<string>) {
  return JsonRecordSchema.parse(redactAiFields(value, fields))
}
