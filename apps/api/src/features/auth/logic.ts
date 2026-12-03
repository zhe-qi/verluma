import { createRowMapper } from '#shared/row-types'
import { type AuthMeOutput, type AuthUser, AuthUserSchema } from '@verluma/contract'

/** `findAuthProfileRepo` 返回的跨表聚合读模型（用户 + 所属部门） */
export interface AuthMeProfileSource {
  readonly user: {
    readonly id: string
    readonly email: string | null
    readonly username: string | null
    readonly name: string
    readonly image: string | null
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

/** 已认证主体的最小切片：数据范围、超管标记与角色权限集合 */
export interface AuthMeActorSource {
  readonly dataScope: AuthMeOutput['dataScope']
  readonly isSuperAdmin: boolean
  readonly roles: ReadonlyArray<{
    readonly code: string
    readonly permissions: readonly AuthMeOutput['permissions'][number][]
  }>
}

/** 头像入库值语义：空值 / 对象存储 Key / 历史外部 URL */
export type StoredAvatarRef =
  | { readonly kind: 'none' }
  | { readonly kind: 'object_key'; readonly objectKey: string }
  | { readonly kind: 'external_url'; readonly url: string }

/** 仅识别本切片直传写入的 `avatars/` 随机对象键，禁止把外部 URL 当作对象键处理 */
const STORED_AVATAR_KEY_PATTERN = /^avatars\/[a-zA-Z0-9/_-]+$/

/**
 * 纯函数：解析 `user.image` 入库值。
 * 直传头像存对象键（运行时再签发短效 URL），历史数据仍兼容外部 URL。
 */
export function parseStoredAvatarImage(image: string | null): StoredAvatarRef {
  const trimmed = image?.trim() ?? ''
  if (trimmed.length === 0) {
    return { kind: 'none' }
  }
  if (STORED_AVATAR_KEY_PATTERN.test(trimmed) && !trimmed.includes('..')) {
    return { kind: 'object_key', objectKey: trimmed }
  }
  return { kind: 'external_url', url: trimmed }
}

const mapAuthUserBase = createRowMapper(AuthUserSchema.omit({ avatarUrl: true }), ['createdAt'])

/**
 * 纯函数核心：用户本体读模型 → `AuthUser` 契约 DTO。
 * 统一处理 `image → avatarUrl` 与 `createdAt` 时间序列化，供 `auth.me` 与资料更新复用。
 */
export function toAuthUser(
  user: AuthMeProfileSource['user'],
  avatarUrl: string | null = user.image ?? null,
): AuthUser {
  return {
    ...mapAuthUserBase(user),
    avatarUrl,
  }
}

/**
 * 纯函数核心：跨表聚合读模型 + 已认证主体 → `auth.me` 契约 DTO。
 * 统一处理 `image → avatarUrl`、`createdAt` 时间序列化、部门摘要、角色编码与最终生效权限点；
 * 当壳层传入 Cedar 求值结果 `evaluatedPermissions` 时直接以其为单一真理源。
 */
export function toAuthMe(
  profile: AuthMeProfileSource,
  actor: AuthMeActorSource,
  avatarUrl: string | null = profile.user.image ?? null,
  evaluatedPermissions?: readonly AuthMeOutput['permissions'][number][],
): AuthMeOutput {
  return {
    user: toAuthUser(profile.user, avatarUrl),
    department: profile.department
      ? {
          id: profile.department.id,
          code: profile.department.code,
          name: profile.department.name,
        }
      : null,
    dataScope: actor.dataScope,
    roles: actor.roles.map((role) => role.code),
    permissions:
      evaluatedPermissions !== undefined
        ? [...evaluatedPermissions]
        : [...new Set(actor.roles.flatMap((role) => [...role.permissions]))],
    isSuperAdmin: actor.isSuperAdmin,
  }
}
