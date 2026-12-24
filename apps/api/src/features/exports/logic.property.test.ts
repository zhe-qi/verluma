import { getTableColumns, getTableName, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import * as fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createPgliteTestHarness, type PgliteTestHarness } from '#testing/pglite-harness'
import {
  USER_EXPORT_COLUMNS,
  EXPORT_FILE_FORMATS,
  EXPORT_JOB_STATUSES,
  EXPORT_JOB_TYPES,
  PARAM_VALUE_TYPES,
  type ExportJobType,
} from '@verluma/contract'
import { auditLogs, dictTypes, users, params, loginLogs } from '@verluma/db/schema'

import {
  evaluateExportJobDownload,
  exportHeaders,
  parseExportFilters,
  toExportJob,
} from './logic.ts'
import { exportProjectionSql } from './repo.ts'

const JOB_TYPES = EXPORT_JOB_TYPES
const JOB_STATUSES = EXPORT_JOB_STATUSES
const JOB_FORMATS = EXPORT_FILE_FORMATS

const ALLOWED_FILTER_KEYS: Record<ExportJobType, readonly string[]> = {
  dicts: ['status', 'keyword'],
  params: ['valueType', 'isPublic', 'keyword'],
  audit_logs: ['action', 'resourceType', 'traceId', 'keyword'],
  login_logs: ['eventType', 'status', 'keyword'],
  users: ['departmentId', 'status', 'keyword'],
}

const instantArb = fc
  .integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 })
  .map((epochMilliseconds) => Temporal.Instant.fromEpochMilliseconds(epochMilliseconds))

const rawFiltersArb = fc.option(fc.dictionary(fc.string(), fc.anything()), { nil: null })

// PostgreSQL 支持的常用日历区间。DTO 时间属性仍使用 Temporal 全范围。
const databaseInstant = fc
  .integer({ min: 0, max: 4_102_444_800_000 })
  .map((ms) => Temporal.Instant.fromEpochMilliseconds(ms))
const dictsRowArb = fc.record({
  code: fc.string(),
  name: fc.string(),
  status: fc.string(),
  sortOrder: fc.integer(),
  createdAt: databaseInstant,
})

const paramsRowArb = fc.record({
  key: fc.string(),
  name: fc.string(),
  value: fc.string(),
  valueType: fc.string(),
  isPublic: fc.boolean(),
})

const auditLogsRowArb = fc.record({
  actorName: fc.string(),
  action: fc.string(),
  resourceType: fc.string(),
  resourceId: fc.option(fc.string(), { nil: null }),
  traceId: fc.string(),
  createdAt: databaseInstant,
})

const usersRowArb = fc.record({
  name: fc.string(),
  email: fc.string(),
  username: fc.option(fc.string(), { nil: null }),
  status: fc.string(),
  createdAt: databaseInstant,
})

const loginLogsRowArb = fc.record({
  username: fc.string(),
  userName: fc.option(fc.string(), { nil: null }),
  eventType: fc.string(),
  status: fc.string(),
  failureReason: fc.option(fc.string(), { nil: null }),
  ipAddress: fc.option(fc.string(), { nil: null }),
  traceId: fc.string(),
  createdAt: databaseInstant,
})

const datasetArb = fc.oneof(
  fc.record({
    kind: fc.constant('dicts' as const),
    rows: fc.array(dictsRowArb, { maxLength: 5 }),
  }),
  fc.record({
    kind: fc.constant('params' as const),
    rows: fc.array(paramsRowArb, { maxLength: 5 }),
  }),
  fc.record({
    kind: fc.constant('audit_logs' as const),
    rows: fc.array(auditLogsRowArb, { maxLength: 5 }),
  }),
  fc.record({
    kind: fc.constant('users' as const),
    rows: fc.array(usersRowArb, { maxLength: 5 }),
  }),
  fc.record({
    kind: fc.constant('login_logs' as const),
    rows: fc.array(loginLogsRowArb, { maxLength: 5 }),
  }),
)

const exportJobRowArb = fc.record({
  stage: fc.constant('done' as const),
  attempts: fc.nat(),
  deadlineAt: fc.constant(null),
  approvalId: fc.option(fc.uuid(), { nil: null }),
  id: fc.uuid(),
  ownerId: fc.uuid(),
  departmentId: fc.option(fc.uuid(), { nil: null }),
  jobType: fc.constantFrom(...JOB_TYPES),
  format: fc.constantFrom(...JOB_FORMATS),
  status: fc.constantFrom(...JOB_STATUSES),
  filters: rawFiltersArb,
  resourceId: fc.option(fc.uuid(), { nil: null }),
  rowCount: fc.option(fc.nat(), { nil: null }),
  errorCode: fc.constant(null),
  errorMessage: fc.option(fc.string(), { nil: null }),
  completedAt: fc.option(instantArb, { nil: null }),
  createdAt: instantArb,
  updatedAt: instantArb,
})

describe('exports logic（property-based）', () => {
  it('仅 succeeded 且已登记产物资源时 ready，其余一律 not_ready 并回带原状态', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom(...JOB_STATUSES),
        fc.option(fc.string(), { nil: null }),
        (status, resourceId) => {
          const expected =
            status === 'succeeded' && resourceId !== null
              ? ({ kind: 'ready', resourceId } as const)
              : ({ kind: 'not_ready', from: status, to: 'succeeded' } as const)
          expect(evaluateExportJobDownload({ status, resourceId })).toEqual(expected)
        },
      ),
    )
  })

  it('parseExportFilters 仅保留业务类型白名单字段，未知字段被剥离', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...JOB_TYPES), rawFiltersArb, (jobType, rawFilters) => {
        const parsed = parseExportFilters(jobType, rawFilters)
        expect(parsed.kind).toBe(jobType)
        for (const key of Object.keys(parsed.filter)) {
          expect(ALLOWED_FILTER_KEYS[jobType]).toContain(key)
        }
      }),
    )
  })

  it('keyword 统一 trim，空白串与超长串归一为 undefined', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...JOB_TYPES), fc.string(), (jobType, keyword) => {
        const parsed = parseExportFilters(jobType, { keyword })
        const trimmed = keyword.trim()
        const expected = trimmed.length === 0 || trimmed.length > 128 ? undefined : trimmed
        expect(parsed.filter.keyword).toBe(expected)
      }),
    )
  })

  it('params valueType 合法枚举原样保留', async () => {
    await fc.assert(
      fc.property(fc.constantFrom(...PARAM_VALUE_TYPES), (valueType) => {
        const parsed = parseExportFilters('params', { valueType })
        if (parsed.kind !== 'params') {
          throw new Error('parseExportFilters 返回了错误的业务类型')
        }
        expect(parsed.filter.valueType).toBe(valueType)
      }),
    )
  })

  it('toExportJob 将 Temporal 统一转 ISO 8601，null 保持 null 且字段直通', async () => {
    await fc.assert(
      fc.property(exportJobRowArb, (row) => {
        const job = toExportJob(row)
        expect(job.id).toBe(row.id)
        expect(job.ownerId).toBe(row.ownerId)
        expect(job.approvalId).toBe(row.approvalId)
        expect(job.departmentId).toBe(row.departmentId)
        expect(job.status).toBe(row.status)
        expect(job.filters).toEqual(row.filters)
        expect(job.completedAt).toBe(row.completedAt === null ? null : row.completedAt.toString())
        expect(job.createdAt).toBe(row.createdAt.toString())
        expect(job.updatedAt).toBe(row.updatedAt.toString())
      }),
    )
  })
})
describe('导出 SQL 投影与表头', () => {
  let harness: PgliteTestHarness
  beforeAll(async () => {
    harness = await createPgliteTestHarness()
  })
  afterAll(() => harness.close())
  const tables = { users, dicts: dictTypes, params, audit_logs: auditLogs, login_logs: loginLogs }

  // 仅在测试中用同名 CTE 输入任意行，执行与实际游标完全相同的列、脱敏、空值和排序表达式。
  async function projected({
    kind,
    rows,
  }: {
    kind: ExportJobType
    rows: readonly Record<string, unknown>[]
  }) {
    const table = tables[kind]
    const fields = Object.entries(getTableColumns(table)).map(([key, column]) => {
      const value = sql`(source.row ->> ${key}::text)`
      const expression =
        key === 'createdAt'
          ? sql`${value}::timestamptz`
          : key === 'isPublic'
            ? sql`${value}::boolean`
            : value
      return sql`${expression} as ${sql.identifier(column.name)}`
    })
    const query = new PgDialect().sqlToQuery(sql`
      with ${sql.identifier(getTableName(table))} as (
        select ${sql.join(fields, sql`,`)} from jsonb_array_elements(${JSON.stringify(rows)}::jsonb) source(row)
      )
      select ${exportProjectionSql(parseExportFilters(kind, {}), { kind: 'ALL' }, USER_EXPORT_COLUMNS)}`)
    const actual = await harness.pg.query<{ cells: string[] }>(query.sql, query.params)
    return { headers: exportHeaders(kind), rows: actual.rows.map((r) => r.cells) }
  }

  const at = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000)

  it('dicts 生成中文表头并序列化排序号与创建时间', async () => {
    expect(
      await projected({
        kind: 'dicts',
        rows: [{ code: 'sys.sex', name: '性别', status: 'active', sortOrder: 3, createdAt: at }],
      }),
    ).toEqual({
      headers: ['编码', '名称', '状态', '排序号', '创建时间'],
      rows: [['sys.sex', '性别', 'active', '3', at.toString()]],
    })
  })

  it('params 对私有参数值脱敏为 [PRIVATE]，公开参数原样输出', async () => {
    const formatted = await projected({
      kind: 'params',
      rows: [
        {
          key: 'site.name',
          name: '站点名',
          value: 'Verluma',
          valueType: 'string',
          isPublic: true,
        },
        {
          key: 'secret.key',
          name: '密钥',
          value: 'top-secret',
          valueType: 'string',
          isPublic: false,
        },
      ],
    })

    expect(formatted.headers).toEqual(['参数键', '参数名', '值', '值类型', '公开'])
    expect(formatted.rows[1]).toEqual(['site.name', '站点名', 'Verluma', 'string', '是'])
    expect(formatted.rows[0]).toEqual(['secret.key', '密钥', '[PRIVATE]', 'string', '否'])
  })

  it('audit_logs 缺失资源ID回填空串并序列化操作时间', async () => {
    expect(
      await projected({
        kind: 'audit_logs',
        rows: [
          {
            actorName: '管理员',
            action: 'user:create',
            resourceType: 'user',
            resourceId: null,
            traceId: 'trace-1',
            createdAt: at,
          },
        ],
      }),
    ).toEqual({
      headers: ['操作人', '动作', '资源类型', '资源ID', '追踪ID', '操作时间'],
      rows: [['管理员', 'user:create', 'user', '', 'trace-1', at.toString()]],
    })
  })

  it('users 缺失用户名回填空串并序列化创建时间', async () => {
    expect(
      await projected({
        kind: 'users',
        rows: [
          {
            name: '研发成员',
            email: 'member@verluma.dev',
            username: null,
            status: 'active',
            createdAt: at,
          },
        ],
      }),
    ).toEqual({
      headers: ['姓名', '邮箱', '用户名', '状态', '创建时间'],
      rows: [['研发成员', 'member@verluma.dev', '', 'active', at.toString()]],
    })
  })
  it('冻结投影 产出的每行单元格数与表头列数严格一致', async () => {
    await fc.assert(
      fc.asyncProperty(datasetArb, async (dataset) => {
        const { headers, rows } = await projected(dataset)
        expect(headers.length).toBeGreaterThan(0)
        for (const row of rows) {
          expect(row.length).toBe(headers.length)
        }
      }),
    )
  })

  it('login_logs 缺失可选字段恒回填空串，时间统一转 ISO 8601', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(loginLogsRowArb, { maxLength: 5 }), async (rows) => {
        rows.sort((a, b) => Temporal.Instant.compare(b.createdAt, a.createdAt))
        const formatted = await projected({ kind: 'login_logs', rows })
        expect(formatted.headers).toEqual([
          '登录账号',
          '用户姓名',
          '事件类型',
          '结果',
          '失败原因',
          'IP地址',
          '追踪ID',
          '时间',
        ])
        rows.forEach((source, index) => {
          expect(formatted.rows[index]).toEqual([
            source.username,
            source.userName ?? '',
            source.eventType,
            source.status,
            source.failureReason ?? '',
            source.ipAddress ?? '',
            source.traceId,
            source.createdAt.toString(),
          ])
        })
      }),
    )
  })

  it('params 中 isPublic === false 的值恒被脱敏为 [PRIVATE]，公开值原样输出', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(paramsRowArb, { maxLength: 8 }), async (rows) => {
        const formatted = await projected({ kind: 'params', rows })
        expect(formatted.headers).toEqual(['参数键', '参数名', '值', '值类型', '公开'])
        const expected = rows
          .map((r) =>
            JSON.stringify([
              r.key,
              r.name,
              r.isPublic ? r.value : '[PRIVATE]',
              r.valueType,
              r.isPublic ? '是' : '否',
            ]),
          )
          .sort()
        expect(formatted.rows.map((row) => JSON.stringify(row)).sort()).toEqual(expected)
        rows.forEach((source) => {
          const row =
            formatted.rows.find(
              (r) =>
                r[0] === source.key &&
                r[1] === source.name &&
                r[4] === (source.isPublic ? '是' : '否') &&
                r[2] === (source.isPublic ? source.value : '[PRIVATE]'),
            ) ?? []
          const expectedCell = source.isPublic ? source.value : '[PRIVATE]'
          expect(row[2]).toBe(expectedCell)
          // 私有值原文绝不能被回填到单元格（除非原文本身即为脱敏占位符）
          expect(source.isPublic || source.value === '[PRIVATE]' || row[2] !== source.value).toBe(
            true,
          )
        })
      }),
    )
  })
})
