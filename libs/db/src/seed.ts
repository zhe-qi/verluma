import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import { and, eq, inArray, isNull, like, type AnyRelations, type EmptyRelations } from 'drizzle-orm'
import { type PgAsyncDatabase, type PgQueryResultHKT } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'

import { ALL_PERMISSIONS } from '@verluma/contract/permissions'

import * as schema from './schema/index.ts'
import { seedDemoShowcaseData } from './seed-demo.ts'

export { DEMO_SEED_IDS, seedDemoShowcaseData } from './seed-demo.ts'

/** 固定演示种子 UUID（保证重复执行 `seedDatabase` 严格幂等） */
export const SEED_IDS = {
  deptHq: '0195b4e2-0000-7000-8000-000000000001',
  deptRd: '0195b4e2-0000-7000-8000-000000000002',
  deptOps: '0195b4e2-0000-7000-8000-000000000003',
  deptRdBackend: '0195b4e2-0000-7000-8000-000000000004',
  deptRdFrontend: '0195b4e2-0000-7000-8000-000000000005',
  deptRdQa: '0195b4e2-0000-7000-8000-000000000006',
  deptOpsMarketing: '0195b4e2-0000-7000-8000-000000000007',
  deptOpsService: '0195b4e2-0000-7000-8000-000000000008',
  deptFinance: '0195b4e2-0000-7000-8000-000000000009',
  deptHr: '0195b4e2-0000-7000-8000-000000000010',
  deptLegal: '0195b4e2-0000-7000-8000-000000000011',
  roleSuperAdmin: '0195b4e2-0000-7000-8000-000000000101',
  roleDeptManager: '0195b4e2-0000-7000-8000-000000000102',
  roleMember: '0195b4e2-0000-7000-8000-000000000103',
  userSuperAdmin: '0195b4e2-0000-7000-8000-000000000201',
  userMember: '0195b4e2-0000-7000-8000-000000000202',
  dictUserStatus: '0195b4e2-0000-7000-8000-000000000301',
  dictDataScope: '0195b4e2-0000-7000-8000-000000000302',
} as const

type SeedDb<TRelations extends AnyRelations = EmptyRelations> = PgAsyncDatabase<
  PgQueryResultHKT,
  TRelations
>

/** 与 Better Auth `@better-auth/utils/password` 保持一致的异步 scrypt 哈希参数 */
const SCRYPT_PARAMS = {
  N: 16384,
  r: 16,
  p: 1,
  dkLen: 64,
  maxmem: 128 * 16384 * 16 * 2,
} as const

/** 生成与 Better Auth 兼容的 `salt:derivedKey` scrypt 密码哈希 */
async function hashCredentialPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex')
  const derivedKey = await new Promise<Buffer>((resolveKey, rejectKey) => {
    scrypt(
      password.normalize('NFKC'),
      salt,
      SCRYPT_PARAMS.dkLen,
      {
        N: SCRYPT_PARAMS.N,
        r: SCRYPT_PARAMS.r,
        p: SCRYPT_PARAMS.p,
        maxmem: SCRYPT_PARAMS.maxmem,
      },
      (err, key) => {
        if (err) {
          rejectKey(err)
          return
        }
        resolveKey(key)
      },
    )
  })
  return `${salt}:${derivedKey.toString('hex')}`
}

/** 校验给定明文密码是否匹配既有的 Better Auth `salt:derivedKey` scrypt 哈希 */
async function verifyCredentialPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':')
  if (parts.length !== 2) {
    return false
  }
  const [salt, expectedHex] = parts
  if (!salt || !expectedHex) {
    return false
  }
  const derivedKey = await new Promise<Buffer>((resolveKey, rejectKey) => {
    scrypt(
      password.normalize('NFKC'),
      salt,
      SCRYPT_PARAMS.dkLen,
      {
        N: SCRYPT_PARAMS.N,
        r: SCRYPT_PARAMS.r,
        p: SCRYPT_PARAMS.p,
        maxmem: SCRYPT_PARAMS.maxmem,
      },
      (err, key) => {
        if (err) {
          rejectKey(err)
          return
        }
        resolveKey(key)
      },
    )
  })
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  return derivedKey.length === expectedBuf.length && timingSafeEqual(derivedKey, expectedBuf)
}

/** 仅限本地开发/测试的预置演示密码；共享库必须通过 `superAdminPassword` 显式注入 */
const PRESET_SUPER_ADMIN_PASSWORD = 'VerlumaAdmin!2026'
const PRESET_MEMBER_PASSWORD = 'VerlumaMember!2026'
const PRESET_DEMO_PASSWORD = 'VerlumaDemo!2026'

export interface SeedDatabaseOptions {
  /**
   * 是否同时灌入丰富的 90 天演示展示数据（供本地开发/演示查看饱满的 Dashboard 与运维台）。
   * 默认 `false`，确保所有既有 PGlite 集成测试零破坏、零额外开销；CLI 入口默认开启（可传 `--minimal` 关闭）。
   */
  readonly includeDemoData?: boolean
  /** 可选基准时间（UTC 毫秒时间戳），用于演示数据时间分布的确定性测试 */
  readonly anchorEpochMs?: number
  /**
   * 是否创建预置演示账号（`admin` 超管与 `member` 普通成员，含 Better Auth 凭据）。
   * 默认 `true`，保持本地开发与全部 PGlite 集成测试的零破坏行为；
   * 置为 `false` 时只初始化基础系统数据，「不创建」任何携带预置密码的 `member` 账号，
   * 且仅在显式提供 `superAdminPassword` 时才创建超管 `admin` 账号及其凭据。
   */
  readonly includeDemoAccounts?: boolean
  /**
   * 可选超管初始密码（供 CLI 通过环境变量外部引导）。
   * 未传入时仅在 `includeDemoAccounts !== false` 的本地开发/测试场景回退预置密码；
   * `includeDemoAccounts: false` 时绝不使用硬编码默认密码。
   */
  readonly superAdminPassword?: string
  /**
   * 是否显式轮换既有超管密码（用于共享库/生产库显式凭据轮换）。
   * 需同时提供 `superAdminPassword`；开启后覆写超管 `credential` 账号密码哈希，
   * 并把 `user.must_change_password` 置为 `true`。未开启时保持 `onConflictDoNothing` 不覆写既有凭据。
   */
  readonly rotateSuperAdminPassword?: boolean
}

/**
 * 幂等中文初始化种子（全程采用 `onConflictDoNothing`，重复执行零副作用）。
 * 基础系统数据：部门树、角色体系、基础字典与系统参数；
 * 演示账号与 90 天展示数据受 `includeDemoAccounts` / `includeDemoData` 控制。
 */
export async function seedDatabase<TRelations extends AnyRelations = EmptyRelations>(
  db: SeedDb<TRelations>,
  options?: SeedDatabaseOptions,
): Promise<void> {
  const includeDemoData = options?.includeDemoData ?? false
  const includeDemoAccounts = options?.includeDemoAccounts ?? true
  const superAdminPassword = options?.superAdminPassword
  const rotateSuperAdminPassword = options?.rotateSuperAdminPassword ?? false

  // 显式轮换必须携带真实密码，禁止悄悄回退预置默认密码
  if (rotateSuperAdminPassword && superAdminPassword === undefined) {
    throw new Error('开启超管密码轮换（rotateSuperAdminPassword）时必须显式提供 superAdminPassword')
  }
  // 显式注入的超管密码必须是强密码，避免空串/弱密码被写进共享库
  if (superAdminPassword !== undefined && superAdminPassword.length < 12) {
    throw new Error('superAdminPassword 长度必须不少于 12 位')
  }

  // 基础数据必然保留；演示账号仅在不要求「纯基础系统数据」时创建
  // 超管凭据解析：显式密码优先，其次才在演示账号模式下回退本地预置密码
  const resolvedSuperAdminPassword =
    superAdminPassword ?? (includeDemoAccounts ? PRESET_SUPER_ADMIN_PASSWORD : undefined)
  const superAdminPasswordHash =
    resolvedSuperAdminPassword !== undefined
      ? await hashCredentialPassword(resolvedSuperAdminPassword)
      : undefined
  const memberPasswordHash = includeDemoAccounts
    ? await hashCredentialPassword(PRESET_MEMBER_PASSWORD)
    : undefined
  const demoPasswordHash =
    includeDemoData && includeDemoAccounts
      ? await hashCredentialPassword(PRESET_DEMO_PASSWORD)
      : undefined

  await db.transaction(async (tx) => {
    // 1. 部门树（单租户 + 部门数据权限基础）
    await tx
      .insert(schema.departments)
      .values([
        {
          id: SEED_IDS.deptHq,
          parentId: null,
          code: 'HQ',
          name: '总公司',
          ancestors: '/',
          sortOrder: 0,
          status: 'active',
        },
        {
          id: SEED_IDS.deptRd,
          parentId: SEED_IDS.deptHq,
          code: 'RD',
          name: '研发中心',
          ancestors: `/${SEED_IDS.deptHq}`,
          sortOrder: 1,
          status: 'active',
        },
        {
          id: SEED_IDS.deptRdBackend,
          parentId: SEED_IDS.deptRd,
          code: 'RD_BACKEND',
          name: '后端研发组',
          ancestors: `/${SEED_IDS.deptHq}/${SEED_IDS.deptRd}`,
          sortOrder: 1,
          status: 'active',
        },
        {
          id: SEED_IDS.deptRdFrontend,
          parentId: SEED_IDS.deptRd,
          code: 'RD_FRONTEND',
          name: '前端研发组',
          ancestors: `/${SEED_IDS.deptHq}/${SEED_IDS.deptRd}`,
          sortOrder: 2,
          status: 'active',
        },
        {
          id: SEED_IDS.deptRdQa,
          parentId: SEED_IDS.deptRd,
          code: 'RD_QA',
          name: '质量保障组',
          ancestors: `/${SEED_IDS.deptHq}/${SEED_IDS.deptRd}`,
          sortOrder: 3,
          status: 'active',
        },
        {
          id: SEED_IDS.deptOps,
          parentId: SEED_IDS.deptHq,
          code: 'OPS',
          name: '运营中心',
          ancestors: `/${SEED_IDS.deptHq}`,
          sortOrder: 2,
          status: 'active',
        },
        {
          id: SEED_IDS.deptOpsMarketing,
          parentId: SEED_IDS.deptOps,
          code: 'OPS_MARKETING',
          name: '市场推广部',
          ancestors: `/${SEED_IDS.deptHq}/${SEED_IDS.deptOps}`,
          sortOrder: 1,
          status: 'active',
        },
        {
          id: SEED_IDS.deptOpsService,
          parentId: SEED_IDS.deptOps,
          code: 'OPS_SERVICE',
          name: '客户服务部',
          ancestors: `/${SEED_IDS.deptHq}/${SEED_IDS.deptOps}`,
          sortOrder: 2,
          status: 'active',
        },
        {
          id: SEED_IDS.deptFinance,
          parentId: SEED_IDS.deptHq,
          code: 'FIN',
          name: '财务部',
          ancestors: `/${SEED_IDS.deptHq}`,
          sortOrder: 3,
          status: 'active',
        },
        {
          id: SEED_IDS.deptHr,
          parentId: SEED_IDS.deptHq,
          code: 'HR',
          name: '人力资源部',
          ancestors: `/${SEED_IDS.deptHq}`,
          sortOrder: 4,
          status: 'active',
        },
        {
          id: SEED_IDS.deptLegal,
          parentId: SEED_IDS.deptHq,
          code: 'LEGAL',
          name: '法务合规部',
          ancestors: `/${SEED_IDS.deptHq}`,
          sortOrder: 5,
          status: 'active',
        },
      ])
      .onConflictDoNothing()

    // 2. 预置角色与数据权限范围（super_admin 权限点始终与 @verluma/contract/permissions 保持同步）
    await tx
      .insert(schema.roles)
      .values([
        {
          id: SEED_IDS.roleSuperAdmin,
          code: 'super_admin',
          name: '超级管理员',
          description: '拥有平台全部功能权限与全量数据范围',
          dataScope: 'ALL',
          permissions: [...ALL_PERMISSIONS],
          isSystem: true,
          status: 'active',
        },
        {
          id: SEED_IDS.roleDeptManager,
          code: 'dept_manager',
          name: '部门主管',
          description: '可管理本部门及下级部门数据',
          dataScope: 'DEPT_AND_CHILDREN',
          permissions: [
            'dict:read',
            'param:read',
            'resource:read',
            'resource:write',
            'notice:read',
            'ai:use',
          ],
          isSystem: true,
          status: 'active',
        },
        {
          id: SEED_IDS.roleMember,
          code: 'member',
          name: '普通成员',
          description: '仅可访问个人归属数据与只读基础配置',
          dataScope: 'SELF_ONLY',
          permissions: ['dict:read', 'param:read', 'resource:read'],
          isSystem: true,
          status: 'active',
        },
      ])
      .onConflictDoNothing()

    // 2b. 已移除“升级既有库时无条件覆写内置 super_admin 权限列表”的旧逻辑。
    // 首次建库已通过上方 insert(onConflictDoNothing) 写入完整 ALL_PERMISSIONS；
    // 对已有部署应保留管理员既有授权配置，避免升级时静默重置授权。

    // 3. 账号与 Better Auth 本地凭据（预置密码仅在演示账号模式或显式注入密码时生效）
    const seedUsers: (typeof schema.users.$inferInsert)[] = []
    if (superAdminPasswordHash !== undefined) {
      seedUsers.push({
        id: SEED_IDS.userSuperAdmin,
        name: '系统超管',
        email: 'admin@verluma.dev',
        emailVerified: true,
        username: 'admin',
        displayUsername: 'admin',
        departmentId: SEED_IDS.deptHq,
        status: 'active',
        isSuperAdmin: true,
      })
    }
    if (includeDemoAccounts) {
      seedUsers.push({
        id: SEED_IDS.userMember,
        name: '研发成员',
        email: 'member@verluma.dev',
        emailVerified: true,
        username: 'member',
        displayUsername: 'member',
        departmentId: SEED_IDS.deptRd,
        status: 'active',
        isSuperAdmin: false,
      })
    }
    if (seedUsers.length > 0) {
      await tx.insert(schema.users).values(seedUsers).onConflictDoNothing()

      // 部门先于用户插入，故此处补偿回写总公司负责人为种子超管
      if (superAdminPasswordHash !== undefined) {
        await tx
          .update(schema.departments)
          .set({ leaderUserId: SEED_IDS.userSuperAdmin })
          .where(
            and(
              eq(schema.departments.id, SEED_IDS.deptHq),
              isNull(schema.departments.leaderUserId),
            ),
          )
      }
    }

    if (superAdminPasswordHash !== undefined) {
      if (rotateSuperAdminPassword) {
        // 显式轮换：覆写既有 credential 哈希并强制下次登录改密；缺失凭据时补插一条
        const rotated = await tx
          .update(schema.accounts)
          .set({ password: superAdminPasswordHash })
          .where(
            and(
              eq(schema.accounts.userId, SEED_IDS.userSuperAdmin),
              eq(schema.accounts.providerId, 'credential'),
            ),
          )
          .returning({ id: schema.accounts.id })
        if (rotated.length === 0) {
          await tx
            .insert(schema.accounts)
            .values({
              accountId: SEED_IDS.userSuperAdmin,
              providerId: 'credential',
              userId: SEED_IDS.userSuperAdmin,
              password: superAdminPasswordHash,
            })
            .onConflictDoNothing()
        }
        await tx
          .update(schema.users)
          .set({ mustChangePassword: true })
          .where(eq(schema.users.id, SEED_IDS.userSuperAdmin))
        // 密码轮换后同步撤销超管既有活跃会话、2FA 凭据与待完成 2FA 挑战，防止旧会话或旧挑战继续生效
        await tx.delete(schema.sessions).where(eq(schema.sessions.userId, SEED_IDS.userSuperAdmin))
        await tx
          .delete(schema.twoFactors)
          .where(eq(schema.twoFactors.userId, SEED_IDS.userSuperAdmin))
        await tx
          .delete(schema.verifications)
          .where(
            and(
              like(schema.verifications.identifier, '2fa-%'),
              eq(schema.verifications.value, SEED_IDS.userSuperAdmin),
            ),
          )
      } else {
        await tx
          .insert(schema.accounts)
          .values({
            accountId: SEED_IDS.userSuperAdmin,
            providerId: 'credential',
            userId: SEED_IDS.userSuperAdmin,
            password: superAdminPasswordHash,
          })
          .onConflictDoNothing()
      }
    }

    if (includeDemoAccounts && memberPasswordHash !== undefined) {
      await tx
        .insert(schema.accounts)
        .values({
          accountId: SEED_IDS.userMember,
          providerId: 'credential',
          userId: SEED_IDS.userMember,
          password: memberPasswordHash,
        })
        .onConflictDoNothing()
    }

    if (!includeDemoAccounts) {
      // 共享库/非开发库安全门禁：检测既有启用种子账号是否仍持有预置演示密码，若存在则 fail-closed 要求显式轮换或停用
      const presetCandidateIds = [
        SEED_IDS.userMember,
        ...(rotateSuperAdminPassword ? [] : [SEED_IDS.userSuperAdmin]),
      ]
      const existingPresetRows = await tx
        .select({
          userId: schema.users.id,
          username: schema.users.username,
          password: schema.accounts.password,
        })
        .from(schema.users)
        .innerJoin(
          schema.accounts,
          and(
            eq(schema.accounts.userId, schema.users.id),
            eq(schema.accounts.providerId, 'credential'),
          ),
        )
        .where(
          and(
            inArray(schema.users.id, presetCandidateIds),
            eq(schema.users.status, 'active'),
            isNull(schema.users.deletedAt),
          ),
        )
      for (const row of existingPresetRows) {
        if (!row.password) {
          continue
        }
        const presetPassword =
          row.userId === SEED_IDS.userSuperAdmin
            ? PRESET_SUPER_ADMIN_PASSWORD
            : PRESET_MEMBER_PASSWORD
        // oxlint-disable-next-line no-await-in-loop -- 至多检查 2 个预置种子账号，串行 scrypt 避免峰值内存抖动
        if (await verifyCredentialPassword(presetPassword, row.password)) {
          throw new Error(
            row.userId === SEED_IDS.userSuperAdmin
              ? '检测到共享库既有超管账号仍使用预置默认密码，请通过 --rotate-super-admin-password 与 SEED_SUPER_ADMIN_PASSWORD 显式轮换凭据'
              : `检测到共享库既有演示账号 ${row.username ?? row.userId} 仍启用且使用预置默认密码，请先停用/软删该账号或轮换密码`,
          )
        }
      }
    }

    const seedUserRoles: (typeof schema.userRoles.$inferInsert)[] = []
    if (superAdminPasswordHash !== undefined) {
      seedUserRoles.push({ userId: SEED_IDS.userSuperAdmin, roleId: SEED_IDS.roleSuperAdmin })
    }
    if (includeDemoAccounts) {
      seedUserRoles.push({ userId: SEED_IDS.userMember, roleId: SEED_IDS.roleMember })
    }
    if (seedUserRoles.length > 0) {
      await tx.insert(schema.userRoles).values(seedUserRoles).onConflictDoNothing()
    }

    // 4. 基础字典类型与字典项
    await tx
      .insert(schema.dictTypes)
      .values([
        {
          id: SEED_IDS.dictUserStatus,
          code: 'record_status',
          name: '通用启停状态',
          description: '系统内通用的启用/禁用状态字典',
          isPublic: true,
          status: 'active',
          sortOrder: 1,
        },
        {
          id: SEED_IDS.dictDataScope,
          code: 'data_scope',
          name: '数据权限范围',
          description: '单租户部门树行级可见性范围选项',
          isPublic: false,
          status: 'active',
          sortOrder: 2,
        },
      ])
      .onConflictDoNothing()

    await tx
      .insert(schema.dictItems)
      .values([
        {
          dictTypeId: SEED_IDS.dictUserStatus,
          value: 'active',
          label: '启用',
          sortOrder: 1,
          isDefault: true,
          status: 'active',
        },
        {
          dictTypeId: SEED_IDS.dictUserStatus,
          value: 'disabled',
          label: '禁用',
          sortOrder: 2,
          isDefault: false,
          status: 'active',
        },
        {
          dictTypeId: SEED_IDS.dictDataScope,
          value: 'ALL',
          label: '全部数据',
          sortOrder: 1,
          isDefault: false,
          status: 'active',
        },
        {
          dictTypeId: SEED_IDS.dictDataScope,
          value: 'DEPT_AND_CHILDREN',
          label: '本部门及下级部门',
          sortOrder: 2,
          isDefault: false,
          status: 'active',
        },
        {
          dictTypeId: SEED_IDS.dictDataScope,
          value: 'DEPT_ONLY',
          label: '仅本部门',
          sortOrder: 3,
          isDefault: false,
          status: 'active',
        },
        {
          dictTypeId: SEED_IDS.dictDataScope,
          value: 'CUSTOM',
          label: '自定义部门',
          sortOrder: 4,
          isDefault: false,
          status: 'active',
        },
        {
          dictTypeId: SEED_IDS.dictDataScope,
          value: 'SELF_ONLY',
          label: '仅本人',
          sortOrder: 5,
          isDefault: true,
          status: 'active',
        },
      ])
      .onConflictDoNothing()

    // 4b. 升级既有库：旧版种子把 SELF_ONLY 写成 sortOrder=4，会与新增 CUSTOM 冲突，幂等纠正为 5
    await tx
      .update(schema.dictItems)
      .set({ sortOrder: 5 })
      .where(
        and(
          eq(schema.dictItems.dictTypeId, SEED_IDS.dictDataScope),
          eq(schema.dictItems.value, 'SELF_ONLY'),
          eq(schema.dictItems.sortOrder, 4),
        ),
      )

    // 5. 基础系统参数
    await tx
      .insert(schema.params)
      .values([
        {
          key: 'sys.site_name',
          name: '平台名称',
          value: 'Verluma 管理平台',
          valueType: 'string',
          description: '前台与管理后台展示的系统标题',
          isPublic: true,
          isReadonly: false,
        },
        {
          key: 'sys.upload_max_mb',
          name: '单文件上传上限（MB）',
          value: '20',
          valueType: 'number',
          description: 'S3 直传预签名允许的最大单文件体积',
          isPublic: false,
          isReadonly: false,
        },
        {
          key: 'sys.audit_log_retention_days',
          name: '审计日志保留天数',
          // 与 sys.ai_conversation_retention_days 对齐 180 天，避免第 90 天先清理 audit_logs 级联切断 AI 审计关联
          value: '180',
          valueType: 'number',
          description: '管理操作审计日志的保留天数，超期由定时任务分批物理清理删除（不归档）',
          isPublic: false,
          isReadonly: false,
        },
        {
          key: 'sys.login_log_retention_days',
          name: '登录日志保留天数',
          value: '90',
          valueType: 'number',
          description: '登录安全日志的保留天数，超期由定时任务分批物理清理删除（不归档）',
          isPublic: false,
          isReadonly: false,
        },
        {
          key: 'sys.ai_conversation_retention_days',
          name: 'AI 会话保留天数',
          value: '180',
          valueType: 'number',
          description: 'AI 会话及其消息和工具执行记录的保留天数，超期由定时任务分批物理清理删除',
          isPublic: false,
          isReadonly: false,
        },
        {
          key: 'sys.login_max_failures',
          name: '登录失败锁定阈值',
          value: '5',
          valueType: 'number',
          description: '同一账号连续登录失败达到该次数后临时锁定',
          isPublic: false,
          isReadonly: false,
        },
        {
          key: 'sys.login_lock_minutes',
          name: '账号锁定时长（分钟）',
          value: '15',
          valueType: 'number',
          description: '账号因登录失败被锁定后的自动解锁等待分钟数',
          isPublic: false,
          isReadonly: false,
        },
      ])
      .onConflictDoNothing()

    // 5b. 升级既有库：纠正旧版“归档删除”的误导性描述，明确为定时分批物理清理
    await tx
      .update(schema.params)
      .set({
        description: '管理操作审计日志的保留天数，超期由定时任务分批物理清理删除（不归档）',
      })
      .where(eq(schema.params.key, 'sys.audit_log_retention_days'))
    await tx
      .update(schema.params)
      .set({
        description: '登录安全日志的保留天数，超期由定时任务分批物理清理删除（不归档）',
      })
      .where(eq(schema.params.key, 'sys.login_log_retention_days'))
  })

  // 展示数据强依赖演示账号（外键引用 member/超管），演示账号被关闭时一并跳过
  if (includeDemoData && includeDemoAccounts) {
    await seedDemoShowcaseData(db, {
      ...(options?.anchorEpochMs !== undefined ? { anchorEpochMs: options.anchorEpochMs } : {}),
      ...(demoPasswordHash !== undefined ? { demoPasswordHash } : {}),
    })
  }
}

/**
 * 演示种子 CLI 环境白名单守卫（纯函数，便于单测）：
 * 仅当 `NODE_ENV` 为 `development` 或 `test` 时允许直接执行；
 * 未设置、`production` 或其他值一律 fail-closed 拒绝，
 * 除非显式传入 `--allow-demo-seed`（或兼容旧参数 `--allow-production`），
 * 或设置环境变量 `ALLOW_DEMO_SEED=true`（兼容 `ALLOW_PRODUCTION_SEED=true`）。
 */
export function assertDemoSeedCliAllowed(
  env: Readonly<Record<string, string | undefined>>,
  argv: readonly string[],
): void {
  const nodeEnv = env.NODE_ENV
  if (nodeEnv === 'development' || nodeEnv === 'test') {
    return
  }
  const explicitlyAllowed =
    argv.includes('--allow-demo-seed') ||
    argv.includes('--allow-production') ||
    env.ALLOW_DEMO_SEED === 'true' ||
    env.ALLOW_PRODUCTION_SEED === 'true'
  if (explicitlyAllowed) {
    return
  }
  throw new Error(
    `演示种子脚本默认仅允许在 NODE_ENV=development 或 test 下执行（当前 NODE_ENV=${nodeEnv ?? '未设置'}）；` +
      '如确需向非开发库写入演示数据，请显式传入 --allow-demo-seed（或兼容的 --allow-production），' +
      '或设置环境变量 ALLOW_DEMO_SEED=true。',
  )
}

async function runFromCli(): Promise<void> {
  // 白名单 fail-closed：未设置 NODE_ENV 时也可能误连共享库，必须默认拒绝
  assertDemoSeedCliAllowed(process.env, process.argv)
  const minimalOnly = process.argv.includes('--minimal')
  const isDevOrTest = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'
  const rotateSuperAdminPassword = process.argv.includes('--rotate-super-admin-password')
  const externalAdminPassword = process.env.SEED_SUPER_ADMIN_PASSWORD
  if (externalAdminPassword !== undefined && externalAdminPassword.length < 12) {
    throw new Error('环境变量 SEED_SUPER_ADMIN_PASSWORD 长度必须不少于 12 位')
  }
  if (rotateSuperAdminPassword && externalAdminPassword === undefined) {
    throw new Error(
      '--rotate-super-admin-password 必须同时提供环境变量 SEED_SUPER_ADMIN_PASSWORD（长度 >= 12），拒绝使用预置默认密码',
    )
  }
  // 非开发/测试环境默认不创建任何预置演示账号，仅在显式 --include-demo-accounts 时开启
  const includeDemoAccounts = isDevOrTest || process.argv.includes('--include-demo-accounts')
  const url = process.env.DATABASE_MIGRATE_URL ?? process.env.DATABASE_URL
  if (!url) {
    throw new Error('缺少数据库连接串：请配置 DATABASE_MIGRATE_URL 或 DATABASE_URL')
  }
  const sql = postgres(url, { max: 1 })
  try {
    const db = drizzle({ client: sql })
    await seedDatabase(db, {
      // 展示数据依赖演示账号，账号关闭时一并跳过
      includeDemoData: !minimalOnly && includeDemoAccounts,
      includeDemoAccounts,
      rotateSuperAdminPassword,
      ...(externalAdminPassword !== undefined ? { superAdminPassword: externalAdminPassword } : {}),
    })
    process.stdout.write(
      minimalOnly
        ? '✓ 中文基础种子初始化完成（--minimal，幂等）。\n'
        : '✓ 中文基础种子与 90 天演示展示数据初始化完成（幂等）。\n',
    )
  } finally {
    await sql.end()
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href

if (isDirectExecution) {
  runFromCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`✗ 种子初始化失败：${message}\n`)
    process.exitCode = 1
  })
}
