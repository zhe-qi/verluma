import { AdminUserSchema, OnlineSessionSchema } from '@verluma/contract'
import { describeTable, extractSchemaComments } from '@verluma/db-comments'

import { baseColumnComments, softDeleteColumnComments } from '../columns.ts'
import {
  accounts,
  passkeys,
  sessions,
  twoFactors,
  userRoles,
  users,
  verifications,
} from './auth.ts'

export const authComments = [
  describeTable(users, {
    table: 'Better Auth 全局用户表（永不启用租户 RLS）',
    columns: {
      ...extractSchemaComments(AdminUserSchema, {
        omit: ['departmentId', 'departmentCode', 'departmentName', 'roleIds', 'roleCodes'],
      }),
      emailVerified: '邮箱是否已验证',
      image: '头像地址',
      displayUsername: '用户名展示值（保留原始大小写）',
      ...softDeleteColumnComments,
      deletedBy: '执行软删除的操作人用户 ID',
    },
  }),

  describeTable(twoFactors, {
    table: 'Better Auth 两步验证（TOTP）凭据表',
    columns: {
      id: baseColumnComments.id,
      secret: 'TOTP 共享密钥',
      backupCodes: '一次性备用恢复码集合',
      userId: '关联用户 ID',
      verified: '当前两步验证是否已激活',
      failedVerificationCount: '连续校验失败次数（用于锁定阈值判断）',
      lockedUntil: '两步验证锁定到期时间（UTC）',
    },
  }),

  describeTable(sessions, {
    table: 'Better Auth 全局登录会话表（支持在线会话查询与强踢）',
    columns: {
      ...extractSchemaComments(OnlineSessionSchema, {
        omit: ['userName', 'username', 'userEmail', 'departmentId', 'isCurrent'],
      }),
      token: '会话令牌（唯一）',
      deviceBound: '当前会话是否完成设备绑定（DBSC）',
      devicePublicKey: '浏览器会话公钥（JWK）',
      deviceRefreshSlot: '已使用的最近设备刷新挑战时间片',
      updatedAt: baseColumnComments.updatedAt,
    },
  }),

  describeTable(passkeys, {
    table: 'Better Auth WebAuthn 通行密钥凭证',
    columns: {
      id: baseColumnComments.id,
      name: '通行密钥名称',
      publicKey: 'WebAuthn 凭证公钥',
      userId: '关联用户 ID',
      credentialID: '认证器生成的凭证 ID',
      counter: '认证器签名计数器',
      deviceType: '凭证设备类型',
      backedUp: '凭证是否已备份',
      transports: '认证器支持的传输方式',
      createdAt: baseColumnComments.createdAt,
      aaguid: '认证器型号标识',
    },
  }),

  describeTable(accounts, {
    table: 'Better Auth 认证凭据与第三方 OAuth 绑定表',
    columns: {
      id: baseColumnComments.id,
      accountId: '第三方平台或本地账号标识',
      providerId: '认证提供方标识（如 credential / wechat）',
      userId: '关联用户 ID',
      accessToken: '第三方授权访问令牌',
      refreshToken: '第三方授权刷新令牌',
      idToken: '第三方身份令牌',
      accessTokenExpiresAt: '访问令牌过期时间',
      refreshTokenExpiresAt: '刷新令牌过期时间',
      scope: '第三方授权范围',
      password: 'scrypt 密码哈希值',
      createdAt: baseColumnComments.createdAt,
      updatedAt: baseColumnComments.updatedAt,
    },
  }),

  describeTable(verifications, {
    table: 'Better Auth 验证码与一次性令牌表',
    columns: {
      id: baseColumnComments.id,
      identifier: '验证目标标识（邮箱/手机号等）',
      value: '验证码或令牌密文',
      expiresAt: '过期时间（UTC）',
      createdAt: baseColumnComments.createdAt,
      updatedAt: baseColumnComments.updatedAt,
    },
  }),

  describeTable(userRoles, {
    table: '用户与角色多对多关联表',
    columns: {
      userId: '用户 ID',
      roleId: '角色 ID',
      createdAt: baseColumnComments.createdAt,
    },
  }),
] as const
