import { AdminUserSchema } from '@verluma/contract'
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
        omit: [
          'departmentId',
          'departmentIds',
          'memberships',
          'roleBindings',
          'departmentCode',
          'departmentName',
          'roleIds',
          'roleCodes',
          'roleBindingsHidden',
        ],
      }),
      enterpriseManaged: '是否为企业同步创建的无密码托管账号',
      sessionEpoch: '登录会话代次，撤销用户会话时递增，防止旧凭据校验结果迟到写入',
      emailVerified: '邮箱是否已验证',
      image: '头像地址',
      displayUsername: '用户名展示值（保留原始大小写）',
      ...softDeleteColumnComments,
      deletedBy: '执行软删除的操作人用户 ID',
    },
  }),

  describeTable(sessions, {
    table: 'Better Auth 全局登录会话与设备绑定',
    columns: {
      id: baseColumnComments.id,
      expiresAt: '会话及设备绑定的失效时间（UTC）',
      token: '登录会话令牌',
      ipAddress: '登录来源 IP 地址',
      userAgent: '登录客户端标识',
      userId: '关联用户 ID',
      deviceBound: '是否已绑定设备',
      publicKey: '已绑定设备的验证公钥',
      refreshSlot: '最近一次设备证明刷新时间片',
      lastActiveAt: '最近一次用户主动交互时间，为空时按会话签发时间计算闲置期限',
      createdAt: baseColumnComments.createdAt,
      updatedAt: baseColumnComments.updatedAt,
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
    table: '用户角色授权及独立来源',
    columns: {
      id: '授权 ID',
      expiresAt: '外部授权最晚有效时间，手动授权为空',
      departmentId: '适用任职部门 ID，账号级授权为空',
      source: '授权来源，手动授权为 manual',
      sourceId: '来源记录标识，手动授权为 manual',
      userId: '用户 ID',
      roleId: '角色 ID',
      createdAt: baseColumnComments.createdAt,
    },
  }),
] as const
