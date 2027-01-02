import { createHash, createHmac, randomUUID } from 'node:crypto'

import { base32 } from '@better-auth/utils/base32'
import { createOTP } from '@better-auth/utils/otp'
import { verifyAuthenticationResponse } from '@simplewebauthn/server'
import { symmetricDecrypt } from 'better-auth/crypto'
import { Clock, Effect, Option } from 'effect'
import { match } from 'ts-pattern'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { validateAvatar } from '#infra/avatar'
import { DbService } from '#infra/db.layer'
import { EnvService } from '#infra/env'
import { RedisService } from '#infra/redis.layer'
import { SessionStoreService } from '#infra/session-store'
import { StorageService } from '#infra/storage.layer'
import { avatarKey } from '#shared/avatar'
import { currentInstant } from '#shared/current-instant'
import {
  authorizeAction,
  assertDataScopeAccess,
  toAuthzPrincipalSlice,
} from '#shared/data-scope/access'
import { appError } from '#shared/errors'
import { hashNewPassword, verifyPasswordEffect } from '#shared/password'
import { loadAccountAccessState } from '#shared/principal-loader'
import { CurrentActor, CurrentRequestContext } from '#shared/request-context'
import { SseHubService } from '#shared/sse-hub'
import { issueProof, readChallenge } from '#shared/step-up'
import {
  hasMandatoryEnrollment,
  requiresTwoFactor,
  twoFactorAvailable,
} from '#shared/two-factor-policy'
import { ALL_PERMISSIONS, GLOBAL_RESOURCE } from '@verluma/authz'
import {
  PROFILE_AVATAR_MAX_BYTES,
  AUTH_PROFILE_PATCH_FIELDS,
  pickProvidedPatch,
  type AvatarPresignUploadInput,
  type StepUpInput,
  type ChangePasswordInput,
  type UpdateProfileInput,
} from '@verluma/contract'

import { toAuthMe, toAuthUser, toOnlineSession } from './logic.ts'
import {
  queueAvatarDeleteRepo,
  bindAvatarRepo,
  currentAvatarRepo,
  findAuthProfileRepo,
  lockProfileSnapshotRepo,
  advancePasskeyRepo,
  findStepUpFactorRepo,
  findStepUpPasskeyRepo,
  findCredentialAccountRepo,
  lockActiveUserByIdRepo,
  updateAuthProfileRepo,
  updateCredentialPasswordIfUnchangedRepo,
  updateUserMustChangePasswordRepo,
} from './repo.ts'

const AVATAR_UPLOAD_DISABLED_REASON = '不支持头像直传，请在个人资料中保存裁剪后的头像'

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
  const policy = Option.getOrUndefined(yield* Effect.serviceOption(EnvService))
  return {
    ...toAuthMe(found, actor, permissions, policy?.ADMIN_ORIGIN),
    ...(twoFactorAvailable(actor, policy) && { twoFactorAvailable: true }),
    ...(requiresTwoFactor(actor, policy) && { twoFactorRequired: true }),
  }
})

export const presignAvatarUpload = Effect.fn('auth.presignAvatarUpload')(function* (
  _input: AvatarPresignUploadInput,
) {
  yield* CurrentActor
  return yield* appError('UNPROCESSABLE_ENTITY', { reason: AVATAR_UPLOAD_DISABLED_REASON })
})

export const readAvatar = Effect.fn('auth.readAvatar')(function* (
  userId: string,
  objectKey: string,
) {
  const actor = yield* CurrentActor
  if (actor.id !== userId) {
    if (
      actor.mustChangePassword ||
      (!actor.twoFactorEnabled && requiresTwoFactor(actor, yield* EnvService))
    ) {
      return null
    }
    yield* authorizeAction('user:read')
  }
  const target = yield* currentAvatarRepo(userId)
  if (!target || avatarKey(userId, target.image) !== objectKey) {
    return null
  }
  if (actor.id !== userId) {
    yield* assertDataScopeAccess(actor, 'user:read', {
      resourceLabel: '用户',
      departmentIds: target.departmentIds,
      ownerId: userId,
    })
  }
  const storage = yield* StorageService
  return yield* storage.getObject(objectKey, { maxBytes: PROFILE_AVATAR_MAX_BYTES })
})

const uploadAvatar = Effect.fnUntraced(function* (userId: string, file: File) {
  const bytes = yield* Effect.promise(() => validateAvatar(file))
  if (!bytes) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '请提供有效的静态 WebP 头像' })
  }
  const storage = yield* StorageService
  const env = yield* EnvService
  const objectKey = 'avatars/' + userId + '/' + randomUUID()
  const expiresAt = yield* queueAvatarDeleteRepo(objectKey, true)
  yield* storage.putObject({ objectKey, mimeType: 'image/webp', body: bytes })
  return { objectKey, expiresAt, url: new URL('/api/' + objectKey, env.ADMIN_ORIGIN).href }
})

/** 更新当前登录用户基础资料（姓名 / 邮箱 / 头像），提交后失效权限缓存并回写最新档案 */
export const updateProfile = Effect.fn('auth.updateProfile')(function* (input: UpdateProfileInput) {
  const actor = yield* CurrentActor
  const db = yield* DbService
  const audit = yield* AuditService
  const maybeAuthz = yield* Effect.serviceOption(AuthzService)

  const { avatarWebp, ...patch } = pickProvidedPatch(input, AUTH_PROFILE_PATCH_FIELDS)
  const pending = avatarWebp ? yield* uploadAvatar(actor.id, avatarWebp) : undefined
  const image = avatarWebp === null ? null : pending?.url
  const avatarAudit = (value: string | null) =>
    image === undefined
      ? {}
      : { avatarDigest: value ? createHash('sha256').update(value).digest('hex') : null }

  const after = yield* db.withTransaction(
    Effect.gen(function* () {
      const before = yield* lockProfileSnapshotRepo(actor.id)
      if (!before) {
        return yield* appError('UNAUTHORIZED')
      }
      // 等待行锁期间账号状态可能变化。仅开启强制绑定且尚未绑定时才需复核当前生效角色。
      if (before.status === 'disabled') {
        return yield* appError('ACCOUNT_DISABLED')
      }
      if (before.mustChangePassword) {
        return yield* appError('PASSWORD_CHANGE_REQUIRED')
      }
      if (
        !before.twoFactorEnabled &&
        (actor.enterpriseManaged ||
          hasMandatoryEnrollment(Option.getOrUndefined(yield* Effect.serviceOption(EnvService))))
      ) {
        const account = yield* loadAccountAccessState(actor.id)
        if (!account) {
          return yield* appError('UNAUTHORIZED')
        }
        if (account.enrollmentRequired) {
          return yield* appError('TWO_FACTOR_REQUIRED')
        }
      }
      if (pending && !(yield* bindAvatarRepo(pending.objectKey, pending.expiresAt))) {
        return yield* appError('UNPROCESSABLE_ENTITY', { reason: '头像上传已过期，请重试' })
      }
      const oldKey = avatarKey(actor.id, before.image)
      if (image !== undefined && oldKey) {
        yield* queueAvatarDeleteRepo(oldKey)
      }
      const updatedAt = yield* currentInstant
      const updated = yield* updateAuthProfileRepo(
        actor.id,
        { ...patch, ...(image !== undefined && { image }) },
        updatedAt,
      )
      if (!updated) {
        return yield* appError('UNAUTHORIZED')
      }
      yield* audit.record('user', {
        action: 'auth:update-profile',
        resourceId: actor.id,
        beforeSnapshot: { ...before.snapshot, ...avatarAudit(before.image) },
        afterSnapshot: { name: updated.name, email: updated.email, ...avatarAudit(updated.image) },
      })
      if (Option.isSome(maybeAuthz)) {
        yield* db.onAfterCommit(maybeAuthz.value.invalidateUserCache(actor.id))
      }
      return updated
    }),
  )

  return toAuthUser(after, (yield* EnvService).ADMIN_ORIGIN)
})

/** 修改当前登录用户密码，并按需强制下线其他会话与解除首次登录改密限制 */
export const changePassword = Effect.fn('auth.changePassword')(function* (
  input: ChangePasswordInput,
) {
  const actor = yield* CurrentActor
  const reqCtx = yield* CurrentRequestContext
  const db = yield* DbService
  const audit = yield* AuditService
  const sessionStore = yield* SessionStoreService
  const maybeAuthz = yield* Effect.serviceOption(AuthzService)
  const maybeSseHub = yield* Effect.serviceOption(SseHubService)

  if (actor.enterpriseManaged) {
    return yield* appError('INVALID_CREDENTIALS')
  }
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
  // 以与登录相同的凭据验证为准，拒绝 NFKC 等价输入。失败不能触碰代次、强制标记或审计。
  if (yield* verifyPasswordEffect(input.newPassword, credential.password)) {
    const message = '新密码不能与当前密码相同或等价'
    return yield* appError('VALIDATION_ERROR', undefined, {
      message,
      issues: [{ path: ['newPassword'], message }],
    })
  }
  const expectedPasswordHash = credential.password

  const passwordHash = yield* hashNewPassword(input.newPassword, 'newPassword')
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
      if (input.revokeOtherSessions) {
        const revokedIds = yield* sessionStore.revokeUserSessions(actor.id, { keepSessionId })
        if (Option.isSome(maybeSseHub) && revokedIds.length > 0) {
          yield* db.onAfterCommit(
            Effect.forEach(revokedIds, (id) => maybeSseHub.value.disconnectSession(id), {
              discard: true,
            }),
          )
        }
      } else {
        // 保留已登录设备时仍须使旧凭据的登录请求和待验证挑战失效。
        yield* sessionStore.bumpUserEpoch(actor.id)
      }
      yield* audit.record('user', { action: 'auth:change-password', resourceId: actor.id })
      if (Option.isSome(maybeAuthz)) {
        yield* db.onAfterCommit(maybeAuthz.value.invalidateUserCache(actor.id))
      }
    }),
  )

  return { changed: true as const }
})

/** 获取当前登录用户的活跃设备会话列表 */
export const listOwnSessions = Effect.fn('auth.listSessions')(function* () {
  const actor = yield* CurrentActor
  const reqCtx = yield* CurrentRequestContext
  const sessionStore = yield* SessionStoreService
  const records = yield* sessionStore.listUserSessions(actor.id)
  return {
    items: records.map(({ session }) => toOnlineSession(session, reqCtx?.sessionId ?? null)),
  }
})

/** 下线当前登录用户的指定其他设备会话，同事务记录审计。 */
export const revokeOwnSession = Effect.fn('auth.revokeSession')(function* (id: string) {
  const actor = yield* CurrentActor
  const reqCtx = yield* CurrentRequestContext
  const db = yield* DbService
  const audit = yield* AuditService
  const sessionStore = yield* SessionStoreService
  const maybeAuthz = yield* Effect.serviceOption(AuthzService)
  const maybeSseHub = yield* Effect.serviceOption(SseHubService)

  if (reqCtx?.sessionId === id) {
    return yield* appError(
      'FORBIDDEN',
      { action: 'auth:revoke-session' },
      { message: '无法在此下线当前登录会话，请使用退出登录' },
    )
  }

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const target = yield* sessionStore.revokeSessionById(id, actor.id)
      if (!target) {
        return yield* appError('NOT_FOUND', { resource: '在线会话' })
      }
      yield* audit.record('user', {
        action: 'auth:revoke-session',
        resourceId: actor.id,
        beforeSnapshot: {
          sessionId: target.session.id,
          ipAddress: target.session.ipAddress,
          userAgent: target.session.userAgent,
        },
      })
      if (Option.isSome(maybeAuthz)) {
        yield* db.onAfterCommit(maybeAuthz.value.invalidateUserCache(actor.id))
      }
      if (Option.isSome(maybeSseHub)) {
        yield* db.onAfterCommit(maybeSseHub.value.disconnectSession(target.session.id))
      }
      return { id: target.session.id, revoked: true as const }
    }),
  )
})

/** 下线当前登录用户的全部其他设备会话，同事务按实际数量记录审计。 */
export const revokeOwnOtherSessions = Effect.fn('auth.revokeOtherSessions')(function* () {
  const actor = yield* CurrentActor
  const reqCtx = yield* CurrentRequestContext
  const db = yield* DbService
  const audit = yield* AuditService
  const sessionStore = yield* SessionStoreService
  const maybeAuthz = yield* Effect.serviceOption(AuthzService)
  const maybeSseHub = yield* Effect.serviceOption(SseHubService)
  const keepSessionId = reqCtx?.sessionId ?? null

  return yield* db.withTransaction(
    Effect.gen(function* () {
      const revokedIds = yield* sessionStore.revokeUserSessions(actor.id, { keepSessionId })
      yield* audit.record('user', {
        action: 'auth:revoke-other-sessions',
        resourceId: actor.id,
        afterSnapshot: { revokedCount: revokedIds.length },
      })
      if (Option.isSome(maybeAuthz)) {
        yield* db.onAfterCommit(maybeAuthz.value.invalidateUserCache(actor.id))
      }
      if (Option.isSome(maybeSseHub) && revokedIds.length > 0) {
        yield* db.onAfterCommit(
          Effect.forEach(revokedIds, (id) => maybeSseHub.value.disconnectSession(id), {
            discard: true,
          }),
        )
      }
      return { revokedCount: revokedIds.length }
    }),
  )
})

const verifyFactor = Effect.fnUntraced(function* (userId: string, code: string) {
  const factor = yield* findStepUpFactorRepo(userId)
  if (!factor) {
    return false
  }
  const env = yield* EnvService
  const valid = yield* Effect.tryPromise({
    try: async () => {
      const secret = await symmetricDecrypt({ key: env.BETTER_AUTH_SECRET, data: factor.secret })
      const otp = createOTP(
        secret.startsWith('base32:') ? base32.decode(secret.slice(7).toUpperCase()) : secret,
      )
      return otp.verify(code)
    },
    catch: () => appError('INTERNAL_SERVER_ERROR', undefined, { why: '读取验证器密钥失败' }),
  })
  if (!valid) {
    return false
  }
  const redis = yield* RedisService
  // 同一验证器的同一码在整个容差窗口内只能复验一次，键中不保存动态码。
  const fingerprint = createHmac('sha256', env.BETTER_AUTH_SECRET)
    .update(JSON.stringify([factor.id, code]))
    .digest('base64url')
  return (yield* redis.incrWithExpire('step-up:otp:' + fingerprint, 90)) === 1
})

const verifyPasskey = Effect.fnUntraced(function* (
  userId: string,
  input: Extract<StepUpInput, { method: 'passkey' }>,
) {
  const credential = yield* findStepUpPasskeyRepo(userId, input.id)
  if (!credential) {
    return false
  }
  const origin = new URL((yield* EnvService).ADMIN_ORIGIN)
  const verification = yield* Effect.tryPromise({
    try: () =>
      verifyAuthenticationResponse({
        response: {
          id: input.id,
          rawId: input.id,
          type: 'public-key',
          clientExtensionResults: {},
          response: input.response,
        },
        expectedOrigin: origin.origin,
        expectedRPID: origin.hostname,
        expectedChallenge: input.challenge,
        credential: {
          id: input.id,
          publicKey: Buffer.from(credential.publicKey, 'base64'),
          counter: credential.counter,
        },
        requireUserVerification: true,
      }),
    catch: () => appError('STEP_UP_INVALID'),
  }).pipe(Effect.option)
  if (verification._tag === 'None' || !verification.value.verified) {
    return false
  }
  return yield* advancePasskeyRepo(
    userId,
    credential.id,
    credential.counter,
    verification.value.authenticationInfo.newCounter,
  )
})

export const verifyStepUp = Effect.fn('auth.verifyStepUp')(function* (input: StepUpInput) {
  const ctx = yield* CurrentRequestContext
  const user = yield* CurrentActor
  if (!ctx?.sessionId || ctx.user?.id !== user.id) {
    return yield* appError('UNAUTHORIZED')
  }
  const redis = yield* RedisService
  const audit = yield* AuditService
  const sessions = yield* SessionStoreService
  const { ticket, challengeKey, raw } = yield* readChallenge(ctx, input.challenge)
  const record = (success: boolean) =>
    audit.record('user', {
      action: 'auth:verify-step-up',
      resourceId: user.id,
      afterSnapshot: { operation: ticket.operation, method: input.method, success },
    })
  const minute = Math.floor((yield* Clock.currentTimeMillis) / 60000)
  const attempts = yield* redis.incrWithExpire(
    'step-up:attempts:' + JSON.stringify([user.id, minute]),
    60,
  )
  if (attempts > 10) {
    yield* record(false)
    return yield* appError('RATE_LIMITED', { retryAfterSeconds: 60 })
  }
  const valid = yield* match(input)
    .with({ method: 'password' }, ({ password }) =>
      Effect.gen(function* () {
        if (ticket.managed || ticket.enrolled || ticket.policy === 'mfa') {
          return false
        }
        const account = yield* findCredentialAccountRepo(user.id)
        if (!account?.password || !(yield* verifyPasswordEffect(password, account.password))) {
          return false
        }
        return account.password === (yield* findCredentialAccountRepo(user.id))?.password
      }),
    )
    .with({ method: 'totp' }, ({ code }) =>
      ticket.enrolled ? verifyFactor(user.id, code) : Effect.succeed(false),
    )
    .with({ method: 'passkey' }, (assertion) => verifyPasskey(user.id, assertion))
    .exhaustive()
  if (
    !valid ||
    (yield* redis.getDel(challengeKey)) !== raw ||
    !(yield* sessions.hasActiveSession(ctx.sessionId, user.id))
  ) {
    yield* record(false)
    return yield* appError('STEP_UP_INVALID')
  }
  yield* record(true)
  return yield* issueProof(ctx, ticket)
})
