import { Effect, Option } from 'effect'
import { match } from 'ts-pattern'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { DbService } from '#infra/db.layer'
import { currentInstant } from '#shared/current-instant'
import { toAuthzPrincipalSlice } from '#shared/data-scope'
import { appError } from '#shared/errors'
import { hashPasswordEffect, verifyPasswordEffect } from '#shared/password'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { ALL_PERMISSIONS, GLOBAL_RESOURCE } from '@verluma/authz'
import {
  AUTH_PROFILE_PATCH_FIELDS,
  pickProvidedPatch,
  type AvatarPresignUploadInput,
  type ChangePasswordInput,
  type UpdateAvatarInput,
  type UpdateProfileInput,
} from '@verluma/contract'

import { parseStoredAvatarImage, toAuthMe, toAuthUser } from './logic.ts'
import {
  deletePendingTwoFactorChallengesRepo,
  deleteUserSessionsRepo,
  findAuthProfileRepo,
  lockProfileSnapshotRepo,
  findCredentialAccountRepo,
  lockActiveUserByIdRepo,
  updateAuthAvatarRepo,
  updateAuthProfileRepo,
  updateCredentialPasswordIfUnchangedRepo,
  updateUserMustChangePasswordRepo,
} from './repo.ts'

const AVATAR_UPLOAD_DISABLED_REASON =
  '可信头像服务端转码能力上线前暂不支持自定义直传头像，当前统一使用默认头像'

/** 未经服务端转码的直传头像回退为默认头像，历史外部 URL 继续兼容。 */
const resolveAvatarUrl = (image: string | null) =>
  match(parseStoredAvatarImage(image))
    .with({ kind: 'none' }, { kind: 'object_key' }, () => null)
    .with({ kind: 'external_url' }, ({ url }) => url)
    .exhaustive()

/**
 * 获取当前登录主体档案（部门、数据范围、由 Cedar 统一求值的最终生效权限集合），供 `admin/client` `auth.me` 调用。
 * 未注入 `AuthzService` 的最小测试壳按 fail-closed 返回空权限集合，避免绕过 Cedar 策略。
 */
export const getAuthMe = Effect.fn('auth.me')(function* () {
  const actor = yield* CurrentActor
  const maybeAuthz = yield* Effect.serviceOption(AuthzService)
  const found = yield* findAuthProfileRepo(actor.id)
  if (!found) {
    return yield* appError('UNAUTHORIZED')
  }
  if (found.user.status === 'disabled') {
    return yield* appError('ACCOUNT_DISABLED')
  }

  const permissions = Option.isSome(maybeAuthz)
    ? yield* maybeAuthz.value.evaluateAllowedActions(
        toAuthzPrincipalSlice(actor),
        GLOBAL_RESOURCE,
        ALL_PERMISSIONS,
      )
    : []
  const avatarUrl = resolveAvatarUrl(found.user.image)
  return toAuthMe(found, actor, avatarUrl, permissions)
})

export const presignAvatarUpload = Effect.fn('auth.presignAvatarUpload')(function* (
  _input: AvatarPresignUploadInput,
) {
  yield* CurrentActor
  return yield* appError('UNPROCESSABLE_ENTITY', { reason: AVATAR_UPLOAD_DISABLED_REASON })
})

/** 允许当前用户清空历史头像引用，旧对象键未绑定归属且可能被其他用户引用。 */
export const updateAvatar = Effect.fn('auth.updateAvatar')(function* (input: UpdateAvatarInput) {
  const actor = yield* CurrentActor
  if (input.objectKey !== null) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: AVATAR_UPLOAD_DISABLED_REASON })
  }

  const updatedAt = yield* currentInstant
  const cleared = yield* updateAuthAvatarRepo(actor.id, null, updatedAt)
  if (!cleared) {
    return yield* appError('UNAUTHORIZED')
  }
  return { avatarUrl: null }
})

/** 更新当前登录用户基础资料（姓名 / 邮箱），提交后失效权限缓存并回写最新档案 */
export const updateProfile = Effect.fn('auth.updateProfile')(function* (input: UpdateProfileInput) {
  const actor = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService
  const maybeAuthz = yield* Effect.serviceOption(AuthzService)

  const patch = pickProvidedPatch(input, AUTH_PROFILE_PATCH_FIELDS)

  const after = yield* db.withTransaction(
    Effect.gen(function* () {
      const before = yield* lockProfileSnapshotRepo(actor.id)
      if (!before) {
        return yield* appError('UNAUTHORIZED')
      }
      const updatedAt = yield* currentInstant
      const updated = yield* updateAuthProfileRepo(actor.id, patch, updatedAt)
      if (!updated) {
        return yield* appError('UNAUTHORIZED')
      }
      yield* audit.record('user', {
        action: 'auth:update-profile',
        resourceId: actor.id,
        beforeSnapshot: before,
        afterSnapshot: { name: updated.name, email: updated.email },
      })
      if (Option.isSome(maybeAuthz)) {
        yield* db.onAfterCommit(maybeAuthz.value.invalidateUserCache(actor.id).pipe(Effect.ignore))
      }
      return updated
    }),
  )

  const avatarUrl = resolveAvatarUrl(after.image)
  return toAuthUser(after, avatarUrl)
})

/** 修改当前登录用户密码，并按需强制下线其他会话与解除首次登录改密限制 */
export const changePassword = Effect.fn('auth.changePassword')(function* (
  input: ChangePasswordInput,
) {
  const actor = yield* CurrentActor
  const reqCtx = yield* CurrentRequestContext
  const db = yield* DbService
  const audit = yield* AuditService
  const maybeAuthz = yield* Effect.serviceOption(AuthzService)
  const maybeSseHub = yield* Effect.serviceOption(SseHubService)

  const credential = yield* findCredentialAccountRepo(actor.id)
  // Fail-Closed：凭据账号或密码哈希缺失时不跳过当前密码校验，直接拒绝改密
  if (!credential || !credential.password) {
    return yield* appError('INVALID_CREDENTIALS')
  }
  // 事务外完成耗时 scrypt 校验，避免长时间持有数据库事务锁
  const matched = yield* verifyPasswordEffect(input.currentPassword, credential.password)
  if (!matched) {
    return yield* appError('INVALID_CREDENTIALS')
  }
  const expectedPasswordHash = credential.password

  const passwordHash = yield* hashPasswordEffect(input.newPassword)
  const keepSessionId = reqCtx?.sessionId ?? null

  yield* db.withTransaction(
    Effect.gen(function* () {
      if (!(yield* lockActiveUserByIdRepo(actor.id))) {
        return yield* appError('UNAUTHORIZED')
      }
      // 条件原子更新：仅当密码仍等于校验时的旧哈希才写入，防止覆盖并发的管理员重置/其他改密
      const passwordUpdated = yield* updateCredentialPasswordIfUnchangedRepo(
        actor.id,
        expectedPasswordHash,
        passwordHash,
      )
      if (!passwordUpdated) {
        return yield* appError(
          'CONFLICT',
          { resource: '登录密码' },
          {
            message: '登录密码已被其他操作修改，请重新登录后再试',
            why: '改密事务内检测到凭据密码已被并发重置或修改，拒绝覆盖最新密码',
          },
        )
      }
      const updated = yield* updateUserMustChangePasswordRepo(actor.id, false)
      if (!updated) {
        return yield* appError('UNAUTHORIZED')
      }
      yield* deletePendingTwoFactorChallengesRepo(actor.id)
      if (input.revokeOtherSessions) {
        const revoked = yield* deleteUserSessionsRepo(actor.id, keepSessionId)
        // 仅关闭被撤销会话的 SSE 连接，保留当前会话的实时通知长连接
        if (Option.isSome(maybeSseHub) && revoked.length > 0) {
          yield* db.onAfterCommit(
            Effect.forEach(
              revoked,
              (session) => maybeSseHub.value.disconnectSession(session.id).pipe(Effect.ignore),
              { discard: true },
            ),
          )
        }
      }
      yield* audit.record('user', { action: 'auth:change-password', resourceId: actor.id })
      if (Option.isSome(maybeAuthz)) {
        yield* db.onAfterCommit(maybeAuthz.value.invalidateUserCache(actor.id).pipe(Effect.ignore))
      }
    }),
  )

  return { changed: true as const }
})
