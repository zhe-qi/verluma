import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  EXPORT_FILE_FORMATS,
  EXPORT_JOB_STATUSES,
  EXPORT_JOB_TYPES,
  PARAM_VALUE_TYPES,
  type ExportJobStatus,
  type ExportJobType,
} from '@verluma/contract'

import {
  buildUtf8BomCsv,
  evaluateExportJobDownload,
  exportJobSourcesFor,
  formatExportDataset,
  parseExportFilters,
  toExportJob,
  type ExportDataset,
} from './logic.ts'

const decodeCsv = (bytes: Uint8Array): string =>
  new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)

const JOB_TYPES = EXPORT_JOB_TYPES
const JOB_STATUSES = EXPORT_JOB_STATUSES
const JOB_FORMATS = EXPORT_FILE_FORMATS

const JOB_TRANSITIONS: Record<ExportJobStatus, readonly ExportJobStatus[]> = {
  pending: ['running'],
  running: ['pending', 'succeeded', 'failed'],
  succeeded: [],
  failed: [],
}

const ALLOWED_FILTER_KEYS: Record<ExportJobType, readonly string[]> = {
  dicts: ['status', 'keyword'],
  params: ['valueType', 'isPublic', 'keyword'],
  audit_logs: ['action', 'resourceType', 'traceId', 'keyword'],
  login_logs: ['eventType', 'status', 'keyword'],
  users: ['departmentId', 'status', 'keyword'],
}

const FORMULA_PREFIXES = ['=', '+', '-', '@'] as const
const LEADING_WHITESPACE = ['', ' ', '\t', '\n'] as const
const SAFE_CELL = fc.stringMatching(/^[A-Za-z0-9 ]{0,20}$/)
const FORMULA_CELL = fc
  .tuple(
    fc.constantFrom(...LEADING_WHITESPACE),
    fc.constantFrom(...FORMULA_PREFIXES),
    fc.stringMatching(/^[A-Za-z0-9 ()]{0,20}$/),
  )
  .map(([whitespace, prefix, rest]) => `${whitespace}${prefix}${rest}`)

const instantArb = fc
  .integer({ min: -8_640_000_000_000_000, max: 8_640_000_000_000_000 })
  .map((epochMilliseconds) => Temporal.Instant.fromEpochMilliseconds(epochMilliseconds))

const rawFiltersArb = fc.option(fc.dictionary(fc.string(), fc.anything()), { nil: null })

const dictsRowArb = fc.record({
  code: fc.string(),
  name: fc.string(),
  status: fc.string(),
  sortOrder: fc.integer(),
  createdAt: instantArb,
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
  createdAt: instantArb,
})

const usersRowArb = fc.record({
  name: fc.string(),
  email: fc.string(),
  username: fc.option(fc.string(), { nil: null }),
  status: fc.string(),
  createdAt: instantArb,
})

const loginLogsRowArb = fc.record({
  username: fc.string(),
  userName: fc.option(fc.string(), { nil: null }),
  eventType: fc.string(),
  status: fc.string(),
  failureReason: fc.option(fc.string(), { nil: null }),
  ipAddress: fc.option(fc.string(), { nil: null }),
  traceId: fc.string(),
  createdAt: instantArb,
})

const datasetArb: fc.Arbitrary<ExportDataset> = fc.oneof(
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
  id: fc.uuid(),
  ownerId: fc.uuid(),
  departmentId: fc.option(fc.uuid(), { nil: null }),
  jobType: fc.constantFrom(...JOB_TYPES),
  format: fc.constantFrom(...JOB_FORMATS),
  status: fc.constantFrom(...JOB_STATUSES),
  filters: rawFiltersArb,
  resourceId: fc.option(fc.uuid(), { nil: null }),
  watermarkRecordId: fc.option(fc.uuid(), { nil: null }),
  traceCode: fc.option(fc.stringMatching(/^WM-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/), {
    nil: null,
  }),
  rowCount: fc.option(fc.nat(), { nil: null }),
  errorMessage: fc.option(fc.string(), { nil: null }),
  completedAt: fc.option(instantArb, { nil: null }),
  createdAt: instantArb,
  updatedAt: instantArb,
})

describe('exports logic（property-based）', () => {
  it('buildUtf8BomCsv 恒带 UTF-8 BOM 且以 CRLF 结尾', () => {
    fc.assert(
      fc.property(fc.array(fc.array(SAFE_CELL), { maxLength: 5 }), (rows) => {
        const csv = buildUtf8BomCsv(['a', 'b'], rows)
        expect([...csv.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
        expect(decodeCsv(csv).endsWith('\r\n')).toBe(true)
      }),
    )
  })

  it('safe 单元格按 RFC 4180 逐行逐列无损往返', () => {
    fc.assert(
      fc.property(fc.array(fc.array(SAFE_CELL, { maxLength: 3 }), { maxLength: 5 }), (rows) => {
        const lines = decodeCsv(buildUtf8BomCsv(['h'], rows))
          .replace(/^\uFEFF/, '')
          .split('\r\n')
        expect(lines.pop()).toBe('')
        expect(lines).toEqual(['h', ...rows.map((row) => row.join(','))])
      }),
    )
  })

  it('任何公式注入载荷都会被前置单引号中和', () => {
    fc.assert(
      fc.property(FORMULA_CELL, (cell) => {
        const csv = decodeCsv(buildUtf8BomCsv(['h'], [[cell]]))
        expect(csv).toContain(`'${cell}`)
      }),
    )
  })

  it('中和保持幂等：已加前导单引号的载荷与原载荷序列化结果一致', () => {
    fc.assert(
      fc.property(FORMULA_CELL, (cell) => {
        expect(decodeCsv(buildUtf8BomCsv(['h'], [[cell]]))).toBe(
          decodeCsv(buildUtf8BomCsv(['h'], [[`'${cell}`]])),
        )
      }),
    )
  })

  it('exportJobSourcesFor 与跃迁真值表互为逆关系', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...JOB_STATUSES),
        fc.constantFrom(...JOB_STATUSES),
        (from, to) => {
          expect(exportJobSourcesFor(to).includes(from)).toBe(JOB_TRANSITIONS[from].includes(to))
        },
      ),
    )
  })

  it('仅 succeeded 且已登记产物资源时 ready，其余一律 not_ready 并回带原状态', () => {
    fc.assert(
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

  it('parseExportFilters 仅保留业务类型白名单字段，未知字段被剥离', () => {
    fc.assert(
      fc.property(fc.constantFrom(...JOB_TYPES), rawFiltersArb, (jobType, rawFilters) => {
        const parsed = parseExportFilters(jobType, rawFilters)
        expect(parsed.kind).toBe(jobType)
        for (const key of Object.keys(parsed.filter)) {
          expect(ALLOWED_FILTER_KEYS[jobType]).toContain(key)
        }
      }),
    )
  })

  it('keyword 统一 trim，空白串与超长串归一为 undefined', () => {
    fc.assert(
      fc.property(fc.constantFrom(...JOB_TYPES), fc.string(), (jobType, keyword) => {
        const parsed = parseExportFilters(jobType, { keyword })
        const trimmed = keyword.trim()
        const expected = trimmed.length === 0 || trimmed.length > 128 ? undefined : trimmed
        expect(parsed.filter.keyword).toBe(expected)
      }),
    )
  })

  it('params valueType 合法枚举原样保留', () => {
    fc.assert(
      fc.property(fc.constantFrom(...PARAM_VALUE_TYPES), (valueType) => {
        const parsed = parseExportFilters('params', { valueType })
        if (parsed.kind !== 'params') {
          throw new Error('parseExportFilters 返回了错误的业务类型')
        }
        expect(parsed.filter.valueType).toBe(valueType)
      }),
    )
  })

  it('toExportJob 将 Temporal 统一转 ISO 8601，null 保持 null 且字段直通', () => {
    fc.assert(
      fc.property(exportJobRowArb, (row) => {
        const job = toExportJob(row)
        expect(job.id).toBe(row.id)
        expect(job.ownerId).toBe(row.ownerId)
        expect(job.departmentId).toBe(row.departmentId)
        expect(job.status).toBe(row.status)
        expect(job.filters).toEqual(row.filters)
        expect(job.completedAt).toBe(row.completedAt === null ? null : row.completedAt.toString())
        expect(job.createdAt).toBe(row.createdAt.toString())
        expect(job.updatedAt).toBe(row.updatedAt.toString())
      }),
    )
  })

  it('formatExportDataset 产出的每行单元格数与表头列数严格一致', () => {
    fc.assert(
      fc.property(datasetArb, (dataset) => {
        const { headers, rows } = formatExportDataset(dataset)
        expect(headers.length).toBeGreaterThan(0)
        for (const row of rows) {
          expect(row.length).toBe(headers.length)
        }
      }),
    )
  })

  it('login_logs 缺失可选字段恒回填空串，时间统一转 ISO 8601', () => {
    fc.assert(
      fc.property(fc.array(loginLogsRowArb, { maxLength: 5 }), (rows) => {
        const formatted = formatExportDataset({ kind: 'login_logs', rows })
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

  it('params 中 isPublic === false 的值恒被脱敏为 [PRIVATE]，公开值原样输出', () => {
    fc.assert(
      fc.property(fc.array(paramsRowArb, { maxLength: 8 }), (rows) => {
        const formatted = formatExportDataset({ kind: 'params', rows })
        expect(formatted.headers).toEqual(['参数键', '参数名', '值', '值类型', '公开'])
        rows.forEach((source, index) => {
          const row = formatted.rows[index] ?? []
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
