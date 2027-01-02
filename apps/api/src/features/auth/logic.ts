import { avatarKey } from '#shared/avatar'
import { createRowMapper } from '#shared/row-types'
import {
  type AuthMeOutput,
  type AuthUser,
  AuthUserSchema,
  type OnlineSession,
  OnlineSessionSchema,
} from '@verluma/contract'

/** `findAuthProfileRepo` 返回的跨表聚合读模型（用户 + 所属部门） */
export interface AuthMeProfileSource {
  readonly user: {
    readonly id: string
    readonly email: string | null
    readonly image?: string | null
    readonly username: string
    readonly name: string
    readonly status: AuthMeOutput['user']['status']
    readonly mustChangePassword: boolean
    readonly twoFactorEnabled: boolean
    readonly createdAt: Temporal.Instant
  }
  readonly department: {
    readonly id: string
    readonly code: string
    readonly name: string
  } | null
}

/** 已认证主体的最小切片：超管标记与角色权限集合 */
export interface AuthMeActorSource {
  readonly isSuperAdmin: boolean
  readonly enterpriseManaged?: boolean
  readonly roles: ReadonlyArray<{
    readonly code: string
    readonly permissions: readonly AuthMeOutput['permissions'][number][]
  }>
}

const mapAuthUserBase = createRowMapper(AuthUserSchema.omit({ avatarUrl: true }), ['createdAt'])

/**
 * 纯函数核心：用户本体读模型 → `AuthUser` 契约 DTO。
 * 统一处理 `avatarUrl` 与 `createdAt` 时间序列化，供 `auth.me` 与资料更新复用。
 */
export function toAuthUser(user: AuthMeProfileSource['user'], origin?: string): AuthUser {
  // 不展示历史外链或第三方身份提供方写入的头像。
  const key = avatarKey(user.id, user.image)
  const avatarUrl = key && origin ? new URL('/api/' + key, origin).href : null
  return { ...mapAuthUserBase(user), avatarUrl }
}

/**
 * 纯函数核心：跨表聚合读模型 + 已认证主体 → `auth.me` 契约 DTO。
 * 统一处理 `avatarUrl`、`createdAt` 时间序列化、部门摘要、角色编码与最终生效权限点；
 * 当壳层传入 Cedar 求值结果 `evaluatedPermissions` 时直接以其为单一真理源。
 */
export function toAuthMe(
  profile: AuthMeProfileSource,
  actor: AuthMeActorSource,
  evaluatedPermissions?: readonly AuthMeOutput['permissions'][number][],
  origin?: string,
): AuthMeOutput {
  return {
    user: {
      ...toAuthUser(profile.user, origin),
      ...(actor.enterpriseManaged && { enterpriseManaged: true }),
    },
    department: profile.department
      ? {
          id: profile.department.id,
          code: profile.department.code,
          name: profile.department.name,
        }
      : null,
    roles: [...new Set(actor.roles.map((role) => role.code))],
    permissions:
      evaluatedPermissions !== undefined
        ? [...evaluatedPermissions]
        : [...new Set(actor.roles.flatMap((role) => [...role.permissions]))],
    isSuperAdmin: actor.isSuperAdmin,
  }
}

const mapOnlineSessionBase = createRowMapper(OnlineSessionSchema.omit({ isCurrent: true }), [
  'expiresAt',
  'createdAt',
])

type OnlineSessionSource = Parameters<typeof mapOnlineSessionBase>[0]

/** 纯函数核心：在线会话记录 → 契约 DTO。 */
export function toOnlineSession(
  session: OnlineSessionSource,
  currentSessionId: string | null,
): OnlineSession {
  return {
    ...mapOnlineSessionBase(session),
    isCurrent: currentSessionId === session.id,
  }
}
