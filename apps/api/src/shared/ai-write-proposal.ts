import { Result } from 'effect'
import { match } from 'ts-pattern'
import { z } from 'zod'

import { redactAiFields, redactAiRecord } from '#shared/ai-snapshot-projection'
import { AiWriteProposalSchema, type AiWriteProposal } from '@verluma/contract'

const JsonSchema = z.json()
type Json = z.output<typeof JsonSchema>
type Fields = Record<string, Json>
type UpdateProposal = Extract<AiWriteProposal, { kind: 'update' }>
type CreateProposal = Extract<AiWriteProposal, { kind: 'create' }>

export interface ProposalFormatSpec {
  /** 字段中文标签，创建卡同时用作展示白名单。 */
  readonly fieldLabels: Readonly<Record<string, string>>
  /** 创建卡按顺序取第一个非空字符串作为显示名，缺省使用动作名称。 */
  readonly displayNameFields?: readonly string[]
  /** 更新卡按顺序拼接非空名称，缺省使用传入名称字段的顺序。 */
  readonly updateNameFields?: readonly string[]
  /** 创建卡各字段的展示长度上限。 */
  readonly fieldMaxLengths?: Readonly<Record<string, number>>
  /** 与父资源 ID 一起裁剪的关联字段名。 */
  readonly parentResourceFields?: readonly string[]
  /** 策略变更时需要解码并重新裁剪的更新差异字段。 */
  readonly nestedJsonFields?: readonly string[]
}

function displayValue(value: Json | undefined) {
  if (value === null || value === undefined) {
    return null
  }
  return typeof value === 'string' ? value : JSON.stringify(value)
}

export function createPreview(
  name: string,
  type: CreateProposal['target']['resourceType'],
  parent: string | null,
  args: Fields,
  fields: ReadonlySet<string>,
  spec: ProposalFormatSpec,
): CreateProposal {
  const safe = redactAiRecord(args, fields)
  const displayName = spec.displayNameFields
    ?.map((field) => safe[field])
    .find((value): value is string => typeof value === 'string' && value.length > 0)
  return {
    version: 1,
    kind: 'create',
    actionLabel: name,
    target: {
      resourceType: type,
      parentResourceId: parent,
      displayName: displayName ?? name,
    },
    previewFields: Object.entries(safe)
      .filter(([key]) => Object.hasOwn(spec.fieldLabels, key))
      .map(([field, value]) => {
        const display = displayValue(value)
        const maxLength = spec.fieldMaxLengths?.[field]
        return {
          field,
          label: spec.fieldLabels[field]!,
          value: typeof maxLength === 'number' ? (display?.slice(0, maxLength) ?? null) : display,
        }
      }),
  }
}

export function updatePreview(
  name: string,
  target: {
    resourceType: UpdateProposal['target']['resourceType']
    resourceId: string
    names: Fields
    expectedUpdatedAt: string
    expectedValues: Fields
  },
  args: Fields,
  fields: ReadonlySet<string>,
  spec: ProposalFormatSpec,
): UpdateProposal {
  const { resourceType, resourceId, names, expectedUpdatedAt, expectedValues } = target
  const safe = redactAiRecord(names, fields)
  const title = (spec.updateNameFields ?? Object.keys(safe))
    .map((field) => safe[field])
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join(' / ')
  const before = redactAiRecord(expectedValues, fields)
  const after = redactAiRecord(args, fields)
  return {
    version: 1,
    kind: 'update',
    actionLabel: name,
    target: { resourceId, resourceType, displayName: title || name },
    changes: Object.keys(before)
      .filter((key) => Object.hasOwn(after, key))
      .map((field) => {
        const label = Object.hasOwn(spec.fieldLabels, field) ? spec.fieldLabels[field] : undefined
        return {
          field,
          label: label ?? field,
          before: displayValue(before[field]),
          after: displayValue(after[field]),
        }
      }),
    precondition: { expectedUpdatedAt, expectedValues },
  }
}

// 前置条件的完整原值仅在事务内使用；对外投影按字段裁剪后才允许拼接显示值。
export function publicProposal(
  execution: { proposalJson: unknown; snapshotJson: { cardArgs: Json } | null },
  fields: ReadonlySet<string>,
  policyChanged: boolean,
  spec?: ProposalFormatSpec,
): AiWriteProposal | null {
  const proposal = AiWriteProposalSchema.safeParse(execution.proposalJson).data
  if (!proposal) {
    return null
  }
  // 展示只能从当时已裁剪的参数恢复；新规则放宽时也不能重新公开过去被剔除的数据。
  const args =
    z.record(z.string(), JsonSchema).safeParse(execution.snapshotJson?.cardArgs).data ?? {}
  return match(proposal)
    .with({ kind: 'create' }, (p) => {
      const hideParent =
        fields.has('parentResourceId') || spec?.parentResourceFields?.some((key) => fields.has(key))
      const preview = createPreview(
        p.actionLabel,
        p.target.resourceType,
        hideParent ? null : p.target.parentResourceId,
        args,
        fields,
        spec ?? {
          fieldLabels: Object.fromEntries(
            p.previewFields.map(({ field, label }) => [field, label]),
          ),
        },
      )
      return {
        ...preview,
        target: {
          ...preview.target,
          displayName: fields.has('displayName') ? p.actionLabel : preview.target.displayName,
        },
      }
    })
    .with({ kind: 'update' }, (p) => {
      if (fields.has('id') || fields.has('resourceId')) {
        return null
      }
      const changes = p.changes.flatMap((change) => {
        if (fields.has(change.field)) {
          return []
        }
        if (policyChanged && spec?.nestedJsonFields?.includes(change.field)) {
          // 重新裁剪冻结的嵌套差异，避免格式化字符串绕过字段规则。
          const clip = (value: string | null) =>
            value === null
              ? null
              : displayValue(
                  redactAiFields(
                    Result.getOrNull(Result.try(() => JsonSchema.parse(JSON.parse(value)))),
                    fields,
                  ),
                )
          return [{ ...change, before: clip(change.before), after: clip(change.after) }]
        }
        return [change]
      })
      return {
        ...p,
        changes,
        target: {
          ...p.target,
          displayName:
            policyChanged || fields.has('displayName') ? p.actionLabel : p.target.displayName,
        },
        precondition: {
          ...p.precondition,
          expectedValues: policyChanged
            ? {}
            : redactAiRecord(p.precondition.expectedValues, fields),
        },
      }
    })
    .exhaustive()
}
