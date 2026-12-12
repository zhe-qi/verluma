import { match } from 'ts-pattern'

import { createRowMapper, type WithInstant } from '#shared/row-types'
import {
  NoticeSchema,
  NoticeSummarySchema,
  type Notice,
  type NoticeStatus,
  type NoticeTargetScope,
} from '@verluma/contract'

/**
 * 公告状态机真理表：与 `repo.ts` 的条件原子 SQL 谓词、`service.ts` 的 409 判定共用同一来源。
 * 只登记合法跃迁，非法组合一律视为冲突。
 */
export const NOTICE_TRANSITIONS: Record<NoticeStatus, readonly NoticeStatus[]> = {
  draft: ['published'],
  published: ['revoked'],
  revoked: [],
}

/** 公告读模型行：契约 DTO 的时间字段替换为 `Temporal.Instant`，由其派生避免逐字段手抄漂移。 */
export type NoticeRow = WithInstant<Notice, 'createdAt' | 'updatedAt' | 'publishedAt' | 'revokedAt'>

export const toNoticeSummary = createRowMapper(NoticeSummarySchema, [
  'createdAt',
  'updatedAt',
  'publishedAt',
  'revokedAt',
])

const mapNoticeBase = createRowMapper(NoticeSchema.omit({ publisherName: true, readCount: true }), [
  'createdAt',
  'updatedAt',
  'publishedAt',
  'revokedAt',
])

/**
 * 纯函数核心：公告读模型行 → 契约 DTO。
 * 基础列走 `createRowMapper` 白名单投影，`publisherName` / `readCount` 为联表/聚合派生列单独拼装，
 * 确保 `createdBy` / `updatedBy` / `deletedAt` 等内部列绝不泄漏到响应。
 */
export function toNotice(entry: NoticeRow): Notice {
  return {
    ...mapNoticeBase(entry),
    publisherName: entry.publisherName,
    readCount: entry.readCount,
  }
}

/** 状态跃迁判定结果：`allowed` 放行，`conflict` 携带现状交由壳层映射 409。 */
export type NoticeTransitionDecision =
  | { readonly kind: 'allowed' }
  | { readonly kind: 'conflict'; readonly from: NoticeStatus; readonly to: NoticeStatus }

function decideTransition(
  targets: readonly NoticeStatus[],
  from: NoticeStatus,
  to: NoticeStatus,
): NoticeTransitionDecision {
  return targets.includes(to) ? { kind: 'allowed' } : { kind: 'conflict', from, to }
}

/** 纯函数核心：按 `NOTICE_TRANSITIONS` 判定跃迁是否合法，`.exhaustive()` 保证状态全覆盖。 */
export function evaluateNoticeTransition(
  from: NoticeStatus,
  to: NoticeStatus,
): NoticeTransitionDecision {
  return match(from)
    .with('draft', () => decideTransition(NOTICE_TRANSITIONS.draft, from, to))
    .with('published', () => decideTransition(NOTICE_TRANSITIONS.published, from, to))
    .with('revoked', () => decideTransition(NOTICE_TRANSITIONS.revoked, from, to))
    .exhaustive()
}

/** 纯函数核心：仅草稿状态允许编辑。 */
export function canEditNotice(status: NoticeStatus): boolean {
  return match(status)
    .with('draft', () => true)
    .with('published', 'revoked', () => false)
    .exhaustive()
}

/** 纯函数核心：仅草稿或已撤回状态允许删除（已发布需先撤回）。 */
export function canDeleteNotice(status: NoticeStatus): boolean {
  return match(status)
    .with('draft', 'revoked', () => true)
    .with('published', () => false)
    .exhaustive()
}

/** 受众归一化结果：`ok` 携带去重后的双列表，`empty_*` 表示定向但未选目标。 */
export type NormalizeNoticeTargetsDecision =
  | {
      readonly kind: 'ok'
      readonly targetDepartmentIds: readonly string[]
      readonly targetRoleIds: readonly string[]
    }
  | { readonly kind: 'empty_departments' }
  | { readonly kind: 'empty_roles' }

/**
 * 纯函数核心：按受众范围归一化目标 ID。
 * - `all` 返回双空数组（避免脏定向残留）；
 * - `departments` 清空角色列表，去重后为空则返回 `empty_departments`；
 * - `roles` 清空部门列表，去重后为空则返回 `empty_roles`。
 */
export function normalizeNoticeTargetIds(
  targetScope: NoticeTargetScope,
  targetDepartmentIds?: readonly string[],
  targetRoleIds?: readonly string[],
): NormalizeNoticeTargetsDecision {
  return match(targetScope)
    .with('all', () => ({
      kind: 'ok' as const,
      targetDepartmentIds: [] as readonly string[],
      targetRoleIds: [] as readonly string[],
    }))
    .with('departments', () => {
      const deduped = [...new Set(targetDepartmentIds ?? [])]
      return deduped.length === 0
        ? ({ kind: 'empty_departments' } as const)
        : {
            kind: 'ok' as const,
            targetDepartmentIds: deduped,
            targetRoleIds: [] as readonly string[],
          }
    })
    .with('roles', () => {
      const deduped = [...new Set(targetRoleIds ?? [])]
      return deduped.length === 0
        ? ({ kind: 'empty_roles' } as const)
        : {
            kind: 'ok' as const,
            targetDepartmentIds: [] as readonly string[],
            targetRoleIds: deduped,
          }
    })
    .exhaustive()
}

/** 可见性判定所需的公告受众快照（只依赖展示决策相关字段）。 */
export interface NoticeVisibilityNotice {
  readonly status: NoticeStatus
  readonly targetScope: NoticeTargetScope
  readonly targetDepartmentIds: readonly string[]
  readonly targetRoleIds: readonly string[]
}

/** 可见性判定所需的用户快照（部门 + 角色集合）。 */
export interface NoticeVisibilityUser {
  readonly departmentId: string | null
  readonly roleIds: readonly string[]
}

/**
 * 纯函数核心：判断已发布公告对指定用户是否可见。
 * 非 `published` 一律不可见；`all` 全员可见；`departments` 命中用户归属部门；`roles` 命中用户任一角色。
 */
export function isNoticeVisibleToUser(
  notice: NoticeVisibilityNotice,
  user: NoticeVisibilityUser,
): boolean {
  if (notice.status !== 'published') {
    return false
  }
  return match(notice.targetScope)
    .with('all', () => true)
    .with(
      'departments',
      () => user.departmentId !== null && notice.targetDepartmentIds.includes(user.departmentId),
    )
    .with('roles', () => notice.targetRoleIds.some((roleId) => user.roleIds.includes(roleId)))
    .exhaustive()
}
