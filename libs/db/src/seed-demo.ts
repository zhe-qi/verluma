import { sql, type AnyRelations, type EmptyRelations } from 'drizzle-orm'
import { type PgAsyncDatabase, type PgQueryResultHKT } from 'drizzle-orm/pg-core'

import {
  type ExportJobType,
  type LoginLogEvent,
  type LoginLogStatus,
  type NoticeStatus,
  type NoticeType,
  type NotificationCategory,
  type WebhookEventStatus,
} from '@verluma/contract'

import type { AuditEvent } from './audit-event.ts'
import { instantToDate } from './columns.ts'
import * as schema from './schema/index.ts'
import type { SEED_IDS } from './seed.ts'

export type SeedDb<TRelations extends AnyRelations = EmptyRelations> = PgAsyncDatabase<
  PgQueryResultHKT,
  TRelations
>

/** 注册表裁剪部门 Schema 时，一并移除其种子贡献。 */
export const departmentSeeds: {
  users: typeof schema.users
  departmentAuditExample?: AuditEvent & {
    before: { sortOrder: number }
    after: { sortOrder: number }
  }
  seedDepartments?: <R extends AnyRelations>(tx: SeedDb<R>, ids: typeof SEED_IDS) => Promise<void>
  seedMemberships?: <R extends AnyRelations>(
    tx: SeedDb<R>,
    rows: { userId: string; departmentId: string }[],
  ) => Promise<void>
  seedDepartmentLeader?: <R extends AnyRelations>(
    tx: SeedDb<R>,
    id: string,
    userId: string,
  ) => Promise<void>
} = schema

/** 基础种子固定 ID 引用（避免与 seed.ts 循环依赖，保持数值完全一致） */
const BASE_IDS = {
  deptHq: '0195b4e2-0000-7000-8000-000000000001',
  deptRd: '0195b4e2-0000-7000-8000-000000000002',
  deptOps: '0195b4e2-0000-7000-8000-000000000003',
  roleDeptManager: '0195b4e2-0000-7000-8000-000000000102',
  roleMember: '0195b4e2-0000-7000-8000-000000000103',
  userSuperAdmin: '0195b4e2-0000-7000-8000-000000000201',
  userMember: '0195b4e2-0000-7000-8000-000000000202',
} as const

/** 生成确定性 UUIDv7 形态主键，保证重复执行严格幂等 */
function demoUuid(groupHex: string, index: number): string {
  return `0195b4e2-${groupHex}-7000-8000-${String(index).padStart(12, '0')}`
}

/** 演示扩展固定主键清单 */
export const DEMO_SEED_IDS = {
  roleSecurityAuditor: demoUuid('1009', 1),
  userRdLead: demoUuid('1001', 1),
  userOpsLead: demoUuid('1001', 2),
  userSecAuditor: demoUuid('1001', 3),
  userRdBackend: demoUuid('1001', 4),
  userRdFrontend: demoUuid('1001', 5),
  userOpsSpecialist: demoUuid('1001', 6),
  userDisabledFormer: demoUuid('1001', 7),
} as const

const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 86_400_000

/** 轻量确定性伪随机数生成器（Mulberry32），确保每次灌库产出自然且可复现的波动曲线 */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

function pick<T>(items: readonly T[], rng: () => number): T {
  const index = Math.min(items.length - 1, Math.floor(rng() * items.length))
  return items[index]!
}

function extractNowMs(result: unknown): number {
  const rows = Array.isArray(result)
    ? result
    : typeof result === 'object' &&
        result !== null &&
        'rows' in result &&
        Array.isArray(result.rows)
      ? result.rows
      : []
  const first = rows[0] as { readonly now_ms?: unknown } | undefined
  const value = Number(first?.now_ms)
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('无法从 PostgreSQL 获取基准时间戳 now()')
  }
  return Math.floor(value)
}

interface DemoActor {
  readonly id: string
  readonly username: string
  readonly name: string
  readonly departmentId: string
  readonly status: 'active' | 'disabled'
}

const DEMO_ACTORS: readonly DemoActor[] = [
  {
    id: BASE_IDS.userSuperAdmin,
    username: 'admin',
    name: '系统超管',
    departmentId: BASE_IDS.deptHq,
    status: 'active',
  },
  {
    id: BASE_IDS.userMember,
    username: 'member',
    name: '研发成员',
    departmentId: BASE_IDS.deptRd,
    status: 'active',
  },
  {
    id: DEMO_SEED_IDS.userRdLead,
    username: 'rd_lead',
    name: '研发主管',
    departmentId: BASE_IDS.deptRd,
    status: 'active',
  },
  {
    id: DEMO_SEED_IDS.userOpsLead,
    username: 'ops_lead',
    name: '运营主管',
    departmentId: BASE_IDS.deptOps,
    status: 'active',
  },
  {
    id: DEMO_SEED_IDS.userSecAuditor,
    username: 'sec_auditor',
    name: '安全审计员',
    departmentId: BASE_IDS.deptHq,
    status: 'active',
  },
  {
    id: DEMO_SEED_IDS.userRdBackend,
    username: 'rd_backend',
    name: '后端工程师',
    departmentId: BASE_IDS.deptRd,
    status: 'active',
  },
  {
    id: DEMO_SEED_IDS.userRdFrontend,
    username: 'rd_frontend',
    name: '前端工程师',
    departmentId: BASE_IDS.deptRd,
    status: 'active',
  },
  {
    id: DEMO_SEED_IDS.userOpsSpecialist,
    username: 'ops_specialist',
    name: '运营专员',
    departmentId: BASE_IDS.deptOps,
    status: 'active',
  },
] as const

const AUDIT_TEMPLATES = [
  {
    resourceType: 'user',
    action: 'user:update',
    before: { status: 'active' },
    after: { status: 'active', roleCount: 2 },
  },
  {
    resourceType: 'user',
    action: 'user:create',
    before: null,
    after: { department: 'RD', status: 'active' },
  },
  {
    resourceType: 'role',
    action: 'role:update',
    before: { dataScope: 'DEPT_ONLY' },
    after: { dataScope: 'DEPT_AND_CHILDREN' },
  },
  departmentSeeds.departmentAuditExample,
  {
    resourceType: 'dict_item',
    action: 'dict:item-update',
    before: { label: '待启用' },
    after: { label: '已启用' },
  },
  {
    resourceType: 'param',
    action: 'param:update',
    before: { value: '60' },
    after: { value: '90' },
  },
  {
    resourceType: 'notice',
    action: 'notice:publish',
    before: { status: 'draft' },
    after: { status: 'published' },
  },
  {
    resourceType: 'resource',
    action: 'resource:delete',
    before: { visibility: 'private', sizeKb: 384 },
    after: null,
  },
  // #region template:import-export
  {
    resourceType: 'export_job',
    action: 'export:create',
    before: null,
    after: { format: 'csv', jobType: 'audit_logs' },
  },
  {
    resourceType: 'import_job',
    action: 'import:create',
    before: null,
    after: { jobType: 'users', rows: 45 },
  },
  // #endregion template:import-export
  {
    resourceType: 'session',
    action: 'session:revoke',
    before: { active: true },
    after: { active: false },
  },
  {
    resourceType: 'ops_cache',
    action: 'ops:cache_invalidate',
    before: { authzVer: 3 },
    after: { authzVer: 4 },
  },
] as const satisfies readonly (
  | undefined
  | (AuditEvent & {
      before: Record<string, unknown> | null
      after: Record<string, unknown> | null
    })
)[]

/** 按业务真实权重选择审计模块，确保热门模块 Top 5 呈现清晰的阶梯分布 */
const WEIGHTED_AUDIT_INDICES = [
  0,
  0,
  0,
  1,
  1, // user（最高频）
  4,
  4,
  4,
  4, // dict
  5,
  5,
  5, // param
  2,
  2,
  2, // role
  6,
  6,
  6, // notice
  7,
  7, // resource
  8,
  8, // export
  9, // import
  3,
  3, // department
  10, // session
  11, // ops
] as const

const USER_AGENT_POOL = [
  // 桌面 Web（约 55%）
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  // 移动端（约 25%）
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 15; Pixel 9 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  // 开放 API / CLI（约 13%）
  'Verluma-SDK/1.4.2 (Node.js/26.0)',
  'curl/8.9.1',
  // 其他终端（约 7%）
  'UptimeProbe/2.1 (+https://status.verluma.dev)',
] as const

const OFFICE_IPS = [
  '10.24.8.12',
  '10.24.8.35',
  '10.24.16.41',
  '10.24.16.88',
  '192.168.10.24',
  '192.168.10.57',
  '172.18.4.19',
] as const

export interface SeedDemoShowcaseOptions {
  /** 可选基准时间（UTC 毫秒时间戳）；未传时直接从 PostgreSQL `now()` 读取，确保无裸 Date 依赖 */
  readonly anchorEpochMs?: number
  /** 为演示成员写入 Better Auth 本地密码凭据的 scrypt 哈希（未传时跳过凭据写入） */
  readonly demoPasswordHash?: string
}

/**
 * 严格幂等的演示展示数据生成器：
 * - 全部采用确定性固定 UUID 与 `onConflictDoNothing`，重复执行零副作用；
 * - 覆盖过去 90 天自然波形轨迹（工作日高峰、周末低谷、近 30 天稳步上升），
 *   使 Dashboard 概览看板与系统运维工作台开箱即呈现饱满真实的图表与列表。
 */
export async function seedDemoShowcaseData<TRelations extends AnyRelations = EmptyRelations>(
  db: SeedDb<TRelations>,
  options?: SeedDemoShowcaseOptions,
): Promise<void> {
  const nowMs =
    options?.anchorEpochMs ??
    extractNowMs(
      await db.execute(sql`SELECT (EXTRACT(EPOCH FROM now()) * 1000)::double precision AS now_ms`),
    )
  const rng = createSeededRng(20261127)

  await db.transaction(async (tx) => {
    // 1. 补充演示角色（安全审计员，持有 audit:read 与 ops:read）
    await tx
      .insert(schema.roles)
      .values([
        {
          id: DEMO_SEED_IDS.roleSecurityAuditor,
          code: 'security_auditor',
          name: '安全审计员',
          description: '只读审阅审计日志、登录安全日志、在线会话与系统运维状态',
          dataScope: 'ALL',
          permissions: ['audit:read', 'ops:read', 'session:read', 'notice:read'],
          isSystem: false,
          status: 'active',
        },
      ])
      .onConflictDoNothing()

    // 2. 补充 7 名演示成员（覆盖总公司/研发中心/运营中心，含 1 名停用账号）
    const demoUsers = [
      {
        id: DEMO_SEED_IDS.userRdLead,
        name: '研发主管',
        email: 'rd.lead@verluma.dev',
        emailVerified: true,
        username: 'rd_lead',
        displayUsername: 'rd_lead',
        departmentId: BASE_IDS.deptRd,
        status: 'active' as const,
        isSuperAdmin: false,
        createdAt: instantToDate(Temporal.Instant.fromEpochMilliseconds(nowMs - 82 * MS_PER_DAY)),
      },
      {
        id: DEMO_SEED_IDS.userOpsLead,
        name: '运营主管',
        email: 'ops.lead@verluma.dev',
        emailVerified: true,
        username: 'ops_lead',
        displayUsername: 'ops_lead',
        departmentId: BASE_IDS.deptOps,
        status: 'active' as const,
        isSuperAdmin: false,
        createdAt: instantToDate(Temporal.Instant.fromEpochMilliseconds(nowMs - 76 * MS_PER_DAY)),
      },
      {
        id: DEMO_SEED_IDS.userSecAuditor,
        name: '安全审计员',
        email: 'auditor@verluma.dev',
        emailVerified: true,
        username: 'sec_auditor',
        displayUsername: 'sec_auditor',
        departmentId: BASE_IDS.deptHq,
        status: 'active' as const,
        isSuperAdmin: false,
        createdAt: instantToDate(Temporal.Instant.fromEpochMilliseconds(nowMs - 65 * MS_PER_DAY)),
      },
      {
        id: DEMO_SEED_IDS.userRdBackend,
        name: '后端工程师',
        email: 'backend@verluma.dev',
        emailVerified: true,
        username: 'rd_backend',
        displayUsername: 'rd_backend',
        departmentId: BASE_IDS.deptRd,
        status: 'active' as const,
        isSuperAdmin: false,
        createdAt: instantToDate(Temporal.Instant.fromEpochMilliseconds(nowMs - 48 * MS_PER_DAY)),
      },
      {
        id: DEMO_SEED_IDS.userRdFrontend,
        name: '前端工程师',
        email: 'frontend@verluma.dev',
        emailVerified: true,
        username: 'rd_frontend',
        displayUsername: 'rd_frontend',
        departmentId: BASE_IDS.deptRd,
        status: 'active' as const,
        isSuperAdmin: false,
        createdAt: instantToDate(Temporal.Instant.fromEpochMilliseconds(nowMs - 24 * MS_PER_DAY)),
      },
      {
        id: DEMO_SEED_IDS.userOpsSpecialist,
        name: '运营专员',
        email: 'ops.specialist@verluma.dev',
        emailVerified: true,
        username: 'ops_specialist',
        displayUsername: 'ops_specialist',
        departmentId: BASE_IDS.deptOps,
        status: 'active' as const,
        isSuperAdmin: false,
        createdAt: instantToDate(Temporal.Instant.fromEpochMilliseconds(nowMs - 14 * MS_PER_DAY)),
      },
      {
        id: DEMO_SEED_IDS.userDisabledFormer,
        name: '已停用演示账号',
        email: 'former.ops@verluma.dev',
        emailVerified: true,
        username: 'former_ops',
        displayUsername: 'former_ops',
        departmentId: BASE_IDS.deptOps,
        status: 'disabled' as const,
        isSuperAdmin: false,
        createdAt: instantToDate(Temporal.Instant.fromEpochMilliseconds(nowMs - 88 * MS_PER_DAY)),
      },
    ]

    const inserted = await tx
      .insert(schema.users)
      .values(demoUsers.map(({ departmentId: _departmentId, ...user }) => user))
      .onConflictDoNothing()
      .returning({ id: schema.users.id })
    const insertedIds = new Set(inserted.map((user) => user.id))
    await departmentSeeds.seedMemberships?.(
      tx,
      demoUsers
        .filter((user) => insertedIds.has(user.id))
        .map((user) => ({ userId: user.id, departmentId: user.departmentId })),
    )

    // 补偿设置研发中心与运营中心负责人（仅在原为空时更新）
    await departmentSeeds.seedDepartmentLeader?.(tx, BASE_IDS.deptRd, DEMO_SEED_IDS.userRdLead)
    await departmentSeeds.seedDepartmentLeader?.(tx, BASE_IDS.deptOps, DEMO_SEED_IDS.userOpsLead)

    if (options?.demoPasswordHash) {
      await tx
        .insert(schema.accounts)
        .values(
          demoUsers.map((user, idx) => ({
            id: demoUuid('100b', idx + 1),
            accountId: user.id,
            providerId: 'credential',
            userId: user.id,
            password: options.demoPasswordHash,
          })),
        )
        .onConflictDoNothing()
    }

    await tx
      .insert(schema.userRoles)
      .values([
        { userId: DEMO_SEED_IDS.userRdLead, roleId: BASE_IDS.roleDeptManager },
        { userId: DEMO_SEED_IDS.userOpsLead, roleId: BASE_IDS.roleDeptManager },
        { userId: DEMO_SEED_IDS.userSecAuditor, roleId: DEMO_SEED_IDS.roleSecurityAuditor },
        { userId: DEMO_SEED_IDS.userRdBackend, roleId: BASE_IDS.roleMember },
        { userId: DEMO_SEED_IDS.userRdFrontend, roleId: BASE_IDS.roleMember },
        { userId: DEMO_SEED_IDS.userOpsSpecialist, roleId: BASE_IDS.roleMember },
        { userId: DEMO_SEED_IDS.userDisabledFormer, roleId: BASE_IDS.roleMember },
      ])
      .onConflictDoNothing()

    // 安全红线：演示种子严禁向 session 表写入可认证会话（尤其是超管确定性令牌），
    // 避免与 Better Auth bearer() 组合产生固定后门。在线会话数请由真实登录行为产生。

    // 3. 过去 90 天自然波形审计日志（约 220 条：工作日高峰、周末低谷、近 30 天稳步上升）
    const auditRows: Array<typeof schema.auditLogs.$inferInsert> = []
    let auditSeq = 0
    for (let daysAgo = 89; daysAgo >= 0; daysAgo -= 1) {
      const dayCenterMs = nowMs - daysAgo * MS_PER_DAY
      const dayOfWeek =
        Temporal.Instant.fromEpochMilliseconds(dayCenterMs).toZonedDateTimeISO('UTC').dayOfWeek
      const isWeekend = dayOfWeek >= 6
      // 整体随时间递增（0.55 -> 1.35），近 7 天适度加权，周末自然回落
      const trendFactor = 0.55 + ((89 - daysAgo) / 89) * 0.8 + (daysAgo < 7 ? 0.25 : 0)
      const basePerDay = isWeekend ? 1.15 : 2.95
      const rawCount = Math.max(
        isWeekend ? 0 : 1,
        Math.round(basePerDay * trendFactor * (0.75 + rng() * 0.5)),
      )

      for (let slot = 0; slot < rawCount; slot += 1) {
        auditSeq += 1
        const actor = pick(DEMO_ACTORS, rng)
        const tplIndex = pick(WEIGHTED_AUDIT_INDICES, rng)
        const tpl = AUDIT_TEMPLATES[tplIndex]
        if (!tpl) {
          continue
        }
        const hourOffset = 9 + Math.floor(rng() * 10)
        const minuteOffset = Math.floor(rng() * 60)
        const candidateMs =
          nowMs -
          daysAgo * MS_PER_DAY -
          (18 - hourOffset) * MS_PER_HOUR +
          minuteOffset * MS_PER_MINUTE
        const eventMs = Math.min(nowMs - (slot + 1) * 3 * MS_PER_MINUTE, candidateMs)

        auditRows.push({
          id: demoUuid('1002', auditSeq),
          actorId: actor.id,
          actorName: actor.name,
          departmentId: departmentSeeds.seedMemberships ? actor.departmentId : null,
          action: tpl.action,
          resourceType: tpl.resourceType,
          resourceId: demoUuid('2000', auditSeq),
          traceId: `tr-demo-audit-${String(auditSeq).padStart(4, '0')}`,
          ipAddress: pick(OFFICE_IPS, rng),
          userAgent: pick(USER_AGENT_POOL, rng),
          beforeSnapshot: tpl.before,
          afterSnapshot: tpl.after && { ...tpl.after, seq: auditSeq },
          createdAt: Temporal.Instant.fromEpochMilliseconds(eventMs),
        })
      }
    }
    await tx.insert(schema.auditLogs).values(auditRows).onConflictDoNothing()

    // 5. 过去 90 天登录安全日志（约 175 条：约 92% 成功 + 8% 失败/禁用/锁定，覆盖 4 类终端）
    const loginRows: Array<typeof schema.loginLogs.$inferInsert> = []
    let loginSeq = 0
    for (let daysAgo = 89; daysAgo >= 0; daysAgo -= 1) {
      const dayCenterMs = nowMs - daysAgo * MS_PER_DAY
      const dayOfWeek =
        Temporal.Instant.fromEpochMilliseconds(dayCenterMs).toZonedDateTimeISO('UTC').dayOfWeek
      const isWeekend = dayOfWeek >= 6
      const trendFactor = 0.6 + ((89 - daysAgo) / 89) * 0.72 + (daysAgo < 7 ? 0.2 : 0)
      const basePerDay = isWeekend ? 0.9 : 2.35
      const rawCount = Math.max(
        isWeekend ? 0 : 1,
        Math.round(basePerDay * trendFactor * (0.78 + rng() * 0.44)),
      )

      for (let slot = 0; slot < rawCount; slot += 1) {
        loginSeq += 1
        const actor = pick(DEMO_ACTORS, rng)
        const roll = rng()
        let eventType: LoginLogEvent = 'login_success'
        let status: LoginLogStatus = 'success'
        let failureReason: string | null = null
        let username = actor.username
        let userName: string | null = actor.name
        let userId: string | null = actor.id

        // 保持 92% 左右成功率，且近期成功率略高于前期，形成积极环比与雷达提升
        const failThreshold = daysAgo < 30 ? 0.068 : 0.105
        if (roll < failThreshold) {
          status = 'failed'
          if (roll < failThreshold * 0.28) {
            eventType = 'account_disabled'
            username = 'former_ops'
            userName = '已停用演示账号'
            userId = DEMO_SEED_IDS.userDisabledFormer
            failureReason = '账号已处于禁用状态，拒绝签发会话'
          } else if (roll < failThreshold * 0.45) {
            eventType = 'account_locked'
            failureReason = '连续输错密码达到 5 次阈值，触发 15 分钟临时锁定'
          } else {
            eventType = 'login_failed'
            failureReason = '账号密码校验未通过'
          }
        }

        const minuteSpread = Math.floor(rng() * 14 * 60)
        const candidateMs = nowMs - daysAgo * MS_PER_DAY - minuteSpread * MS_PER_MINUTE
        const eventMs = Math.min(nowMs - (slot + 1) * 5 * MS_PER_MINUTE, candidateMs)

        loginRows.push({
          id: demoUuid('1003', loginSeq),
          userId,
          username,
          userName,
          departmentId: departmentSeeds.seedMemberships ? actor.departmentId : null,
          eventType,
          status,
          failureReason,
          ipAddress: pick(OFFICE_IPS, rng),
          userAgent: pick(USER_AGENT_POOL, rng),
          traceId: `tr-demo-login-${String(loginSeq).padStart(4, '0')}`,
          createdAt: Temporal.Instant.fromEpochMilliseconds(eventMs),
        })
      }
    }
    await tx.insert(schema.loginLogs).values(loginRows).onConflictDoNothing()

    // 6. Webhook 回调事件（30 条：24 processed + 4 failed + 2 received 滞留）
    const webhookProviders = [
      { provider: 'stripe', merchantAccount: 'acct_verluma_main', eventPrefix: 'evt_stripe' },
      { provider: 'wechat_pay', merchantAccount: 'mch_1900088621', eventPrefix: 'wx_notify' },
      { provider: 'github', merchantAccount: 'org_verluma_dev', eventPrefix: 'gh_hook' },
      { provider: 'feishu', merchantAccount: 'cli_a6f2verluma', eventPrefix: 'fs_event' },
    ] as const

    const webhookErrors = [
      '下游账务对账服务响应超时（504 Gateway Timeout），建议核对幂等单号后重放',
      '订单 #ORD-20261124-0891 存在并发状态锁冲突（409 CONFLICT），已停止自动重试',
      '目标商户回调签名密钥刚完成轮换，请确认新密钥生效后手工重放',
      '上游通知渠道返回临时限流（429 Too Many Requests），等待运维触发重放',
    ] as const

    const webhookRows: Array<typeof schema.webhookEvents.$inferInsert> = []
    for (let i = 1; i <= 30; i += 1) {
      const target = webhookProviders[(i - 1) % webhookProviders.length]!
      let status: WebhookEventStatus = 'processed'
      let attempts = 1
      let lastError: string | null = null
      let receivedMs = nowMs - Math.floor((31 - i) * 1.9 * MS_PER_DAY) - (i % 5) * MS_PER_HOUR
      let processedAt: Temporal.Instant | null = Temporal.Instant.fromEpochMilliseconds(
        receivedMs + 1_850,
      )

      if (i >= 25 && i <= 28) {
        status = 'failed'
        attempts = 2 + (i % 3)
        lastError = webhookErrors[i - 25]!
        receivedMs = nowMs - (29 - i) * 9 * MS_PER_HOUR - 25 * MS_PER_MINUTE
        processedAt = null
      } else if (i >= 29) {
        status = 'received'
        attempts = 0
        lastError = null
        receivedMs = nowMs - (31 - i) * 18 * MS_PER_MINUTE
        processedAt = null
      }

      webhookRows.push({
        id: demoUuid('1004', i),
        provider: target.provider,
        merchantAccount: target.merchantAccount,
        eventId: `${target.eventPrefix}_202611_${String(i).padStart(4, '0')}`,
        payload: {
          eventType:
            target.provider === 'stripe'
              ? 'invoice.payment_succeeded'
              : target.provider === 'wechat_pay'
                ? 'TRANSACTION.SUCCESS'
                : target.provider === 'github'
                  ? 'workflow_run.completed'
                  : 'im.message.receive_v1',
          sequence: i,
          amountCents:
            target.provider === 'stripe' || target.provider === 'wechat_pay'
              ? 12800 * i
              : undefined,
          currency:
            target.provider === 'stripe' || target.provider === 'wechat_pay' ? 'CNY' : undefined,
          environment: 'demo',
          orderNo: `ORD-202611-${String(1000 + i)}`,
        },
        status,
        attempts,
        lastError,
        receivedAt: Temporal.Instant.fromEpochMilliseconds(receivedMs),
        processedAt,
      })
    }
    await tx.insert(schema.webhookEvents).values(webhookRows).onConflictDoNothing()

    // #region template:import-export
    await seedDemoExports(tx, nowMs)
    await seedDemoImports(tx, nowMs)
    // #endregion template:import-export

    await seedDemoNotices(tx, nowMs)
    await seedDemoNotifications(tx, nowMs)
  })
}

// #region template:import-export
async function seedDemoExports<TRelations extends AnyRelations>(
  tx: SeedDb<TRelations>,
  nowMs: number,
): Promise<void> {
  // 异步导出任务（10 条：8 succeeded + 1 failed + 1 running）
  const exportTypes: readonly ExportJobType[] = [
    'audit_logs',
    'users',
    'login_logs',
    'dicts',
    'params',
  ]
  const exportRows: Array<typeof schema.exportJobs.$inferInsert> = Array.from(
    { length: 10 },
    (_, idx) => {
      const seq = idx + 1
      const actor = DEMO_ACTORS[idx % 4]!
      const createdMs = nowMs - (10 - idx) * 4.5 * MS_PER_DAY
      const isFailed = seq === 4
      const isRunning = seq === 10
      const status = isFailed ? 'failed' : isRunning ? 'running' : 'succeeded'
      return {
        id: demoUuid('1005', seq),
        ownerId: actor.id,
        departmentId: departmentSeeds.seedMemberships ? actor.departmentId : null,
        jobType: exportTypes[idx % exportTypes.length]!,
        status,
        format: seq % 3 === 0 ? ('xlsx' as const) : ('csv' as const),
        filters: { days: seq % 2 === 0 ? 30 : 7 },
        resourceId: null,
        rowCount: status === 'succeeded' ? 240 + seq * 315 : null,
        errorMessage: isFailed ? '导出时间窗超过单次上限，已中止生成' : null,
        createdAt: Temporal.Instant.fromEpochMilliseconds(createdMs),
        updatedAt: Temporal.Instant.fromEpochMilliseconds(createdMs + 14_000),
        completedAt:
          status === 'running' ? null : Temporal.Instant.fromEpochMilliseconds(createdMs + 14_000),
      }
    },
  )
  await tx.insert(schema.exportJobs).values(exportRows).onConflictDoNothing()
}

async function seedDemoImports<TRelations extends AnyRelations>(
  tx: SeedDb<TRelations>,
  nowMs: number,
): Promise<void> {
  // 异步导入任务（10 条：7 succeeded + 2 partial_failed + 1 failed）
  const importRows: Array<typeof schema.importJobs.$inferInsert> = Array.from(
    { length: 10 },
    (_, idx) => {
      const seq = idx + 1
      const actor = DEMO_ACTORS[idx % 3]!
      const createdMs = nowMs - (10 - idx) * 5.2 * MS_PER_DAY
      const status =
        seq === 3
          ? ('failed' as const)
          : seq === 6 || seq === 9
            ? ('partial_failed' as const)
            : ('succeeded' as const)
      const totalRows = 30 + seq * 12
      const failedRows = status === 'succeeded' ? 0 : status === 'partial_failed' ? 3 : totalRows
      const successRows = Math.max(0, totalRows - failedRows)
      return {
        id: demoUuid('1006', seq),
        ownerId: actor.id,
        departmentId: departmentSeeds.seedMemberships ? actor.departmentId : null,
        jobType: 'users' as const,
        status,
        originalFilename: `成员批量导入_第${seq}批.xlsx`,
        sourceObjectKey: `imports/demo/users-batch-${String(seq).padStart(2, '0')}.xlsx`,
        // 演示导入任务仅展示历史结果，使用固定的演示对象版本。
        sourceVersionId: `demo-version-${seq}`,
        totalRows,
        successRows,
        failedRows,
        errorResourceId: null,
        errorMessage:
          status === 'failed'
            ? '表头缺少必填列「部门编码」，请下载最新模板重新上传'
            : status === 'partial_failed'
              ? '3 行邮箱格式不合法，其余记录已入库'
              : null,
        createdAt: Temporal.Instant.fromEpochMilliseconds(createdMs),
        updatedAt: Temporal.Instant.fromEpochMilliseconds(createdMs + 22_000),
        completedAt: Temporal.Instant.fromEpochMilliseconds(createdMs + 22_000),
      }
    },
  )
  await tx.insert(schema.importJobs).values(importRows).onConflictDoNothing()
}
// #endregion template:import-export

async function seedDemoNotices<TRelations extends AnyRelations>(
  tx: SeedDb<TRelations>,
  nowMs: number,
): Promise<void> {
  // 系统公告（5 条：置顶已发布、维护公告、安全公告、草稿、已撤回）+ 已读回执
  const demoNotices: Array<{
    readonly id: string
    readonly title: string
    readonly content: string
    readonly noticeType: NoticeType
    readonly status: NoticeStatus
    readonly isPinned: boolean
    readonly hoursAgo: number
  }> = [
    {
      id: demoUuid('1007', 1),
      title: 'Verluma 运维工作台正式上线：支持缓存治理与 Webhook 重放',
      content:
        '管理后台现已开放系统运维模块，支持实时查看 Node.js 事件循环与健康探针、按命名空间安全扫描 Redis 缓存以及手工重放失败回调事件。',
      noticeType: 'announcement',
      status: 'published',
      isPinned: true,
      hoursAgo: 4,
    },
    {
      id: demoUuid('1007', 2),
      title: '本周末例行数据库维护窗口预告（02:00 - 02:30）',
      content:
        '将于本周日凌晨执行 PostgreSQL 18 索引维护与统计信息刷新，预计影响极短，异步任务将自动平滑重试。',
      noticeType: 'maintenance',
      status: 'published',
      isPinned: false,
      hoursAgo: 28,
    },
    {
      id: demoUuid('1007', 3),
      title: '安全治理提醒：请管理员尽快开启两步验证（TOTP）',
      content:
        '为提升后台账户安全等级，请拥有系统管理与运维权限的账号在「偏好设置」中绑定两步验证器。',
      noticeType: 'security',
      status: 'published',
      isPinned: false,
      hoursAgo: 76,
    },
    {
      id: demoUuid('1007', 4),
      title: '下季度组织权限年度复核计划（草稿）',
      content: '待各部门主管确认复核时间表后对外发布。',
      noticeType: 'announcement',
      status: 'draft',
      isPinned: false,
      hoursAgo: 120,
    },
    {
      id: demoUuid('1007', 5),
      title: '临时测试回调切换通知（已撤回）',
      content: '历史演练通知，已撤回归档。',
      noticeType: 'maintenance',
      status: 'revoked',
      isPinned: false,
      hoursAgo: 240,
    },
  ]

  await tx
    .insert(schema.notices)
    .values(
      demoNotices.map((item) => {
        const ts = Temporal.Instant.fromEpochMilliseconds(nowMs - item.hoursAgo * MS_PER_HOUR)
        return {
          id: item.id,
          title: item.title,
          content: item.content,
          noticeType: item.noticeType,
          status: item.status,
          targetScope: 'all' as const,
          targetDepartmentIds: [],
          targetRoleIds: [],
          isPinned: item.isPinned,
          publishedAt: item.status === 'published' || item.status === 'revoked' ? ts : null,
          revokedAt:
            item.status === 'revoked'
              ? Temporal.Instant.fromEpochMilliseconds(nowMs - (item.hoursAgo - 2) * MS_PER_HOUR)
              : null,
          publisherId: BASE_IDS.userSuperAdmin,
          createdAt: ts,
          updatedAt: ts,
        }
      }),
    )
    .onConflictDoNothing()

  // 为已发布公告补齐部分已读回执（支撑健康雷达中的通知触达率维度）
  const publishedNoticeIds = [demoUuid('1007', 1), demoUuid('1007', 2), demoUuid('1007', 3)]
  const readReceivers = [
    BASE_IDS.userSuperAdmin,
    BASE_IDS.userMember,
    DEMO_SEED_IDS.userRdLead,
    DEMO_SEED_IDS.userOpsLead,
    DEMO_SEED_IDS.userSecAuditor,
    DEMO_SEED_IDS.userRdBackend,
  ]
  const noticeReadRows: Array<typeof schema.noticeReads.$inferInsert> = []
  for (const noticeId of publishedNoticeIds) {
    for (const userId of readReceivers) {
      noticeReadRows.push({
        noticeId,
        userId,
        readAt: Temporal.Instant.fromEpochMilliseconds(nowMs - 2 * MS_PER_HOUR),
      })
    }
  }
  await tx.insert(schema.noticeReads).values(noticeReadRows).onConflictDoNothing()
}

async function seedDemoNotifications<TRelations extends AnyRelations>(
  tx: SeedDb<TRelations>,
  nowMs: number,
): Promise<void> {
  // 个人站内信（8 条，覆盖已读/未读与 4 个分类）
  const demoNotifications: Array<{
    readonly idx: number
    readonly recipientId: string
    readonly category: NotificationCategory
    readonly title: string
    readonly content: string
    readonly actionUrl: string
    readonly read: boolean
    readonly hoursAgo: number
  }> = [
    {
      idx: 1,
      recipientId: BASE_IDS.userSuperAdmin,
      category: 'security',
      title: '检测到停用账号尝试登录',
      content: '账号 former_ops 在内网出口尝试登录已被自动拦截，请确认是否为误操作。',
      actionUrl: '/system/audit-logs',
      read: false,
      hoursAgo: 2,
    },
    {
      idx: 2,
      recipientId: BASE_IDS.userSuperAdmin,
      category: 'system',
      title: '存在 4 条失败 Webhook 待排查',
      content: 'Stripe / 微信支付等渠道近期产生 4 条失败回调事件，可前往运维台查看载荷并重放。',
      actionUrl: '/system/webhooks',
      read: false,
      hoursAgo: 5,
    },
    {
      idx: 3,
      recipientId: BASE_IDS.userSuperAdmin,
      category: 'export',
      title: '审计日志导出任务已完成',
      content: '共导出 3,075 行审计记录（CSV UTF-8 BOM），可前往导出中心下载。',
      actionUrl: '/system/exports',
      read: true,
      hoursAgo: 18,
    },
    {
      idx: 4,
      recipientId: BASE_IDS.userSuperAdmin,
      category: 'import',
      title: '成员批量导入存在 3 条校验失败',
      content: '成员批量导入_第9批.xlsx 已完成解析，其中 3 行因邮箱格式问题跳过。',
      actionUrl: '/system/exports',
      read: true,
      hoursAgo: 32,
    },
    {
      idx: 5,
      recipientId: DEMO_SEED_IDS.userRdLead,
      category: 'system',
      title: '权限缓存版本号已刷新',
      content: '全局 authz:ver 已递增，各节点主体权限切片已自动失效重建。',
      actionUrl: '/system/ops-monitor',
      read: true,
      hoursAgo: 46,
    },
    {
      idx: 6,
      recipientId: DEMO_SEED_IDS.userOpsLead,
      category: 'export',
      title: '用户清单导出已完成',
      content: '已生成最新部门成员导出报表，请及时下载保存。',
      actionUrl: '/system/exports',
      read: true,
      hoursAgo: 60,
    },
    {
      idx: 7,
      recipientId: DEMO_SEED_IDS.userSecAuditor,
      category: 'security',
      title: '周度安全审计摘要已归档',
      content: '过去 7 天整体登录成功率保持在 93% 以上，无越权访问告警。',
      actionUrl: '/system/audit-logs',
      read: true,
      hoursAgo: 84,
    },
    {
      idx: 8,
      recipientId: BASE_IDS.userMember,
      category: 'system',
      title: '欢迎使用 Verluma 管理平台',
      content: '您可以从顶部导航快速访问概览看板与系统通知中心。',
      actionUrl: '/',
      read: true,
      hoursAgo: 96,
    },
  ]

  await tx
    .insert(schema.userNotifications)
    .values(
      demoNotifications.map((item) => {
        const ts = Temporal.Instant.fromEpochMilliseconds(nowMs - item.hoursAgo * MS_PER_HOUR)
        return {
          id: demoUuid('1008', item.idx),
          recipientId: item.recipientId,
          category: item.category,
          title: item.title,
          content: item.content,
          actionUrl: item.actionUrl,
          meta: { source: 'demo_seed' },
          createdAt: ts,
          readAt: item.read
            ? Temporal.Instant.fromEpochMilliseconds(
                nowMs - Math.max(0, item.hoursAgo - 1) * MS_PER_HOUR,
              )
            : null,
        }
      }),
    )
    .onConflictDoNothing()
}
