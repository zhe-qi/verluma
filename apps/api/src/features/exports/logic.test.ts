import { describe, expect, it } from 'vitest'

import { EXPORT_JOB_STATUSES } from '@verluma/contract/enums'

import {
  buildUtf8BomCsv,
  evaluateExportJobDownload,
  exportJobSourcesFor,
  formatExportDataset,
  parseExportFilters,
} from './logic.ts'

const decodeCsv = (bytes: Uint8Array): string =>
  new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)

describe('exports 纯函数核心', () => {
  it('CSV 带 UTF-8 BOM 且中和公式注入', () => {
    const csv = buildUtf8BomCsv(['标题'], [['=SUM(A1:A2)']])

    expect([...csv.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(decodeCsv(csv)).toContain("'=SUM(A1:A2)")
  })

  it('穷举导出状态的前置状态：领取、完成、失败与重试', () => {
    const sources = {
      pending: ['running'],
      running: ['pending'],
      succeeded: ['running'],
      failed: ['running'],
    } as const
    for (const target of EXPORT_JOB_STATUSES) {
      expect(exportJobSourcesFor(target)).toEqual(sources[target])
    }
  })

  it('仅 succeeded 且已登记产物资源时返回 ready 决策，否则返回 not_ready 冲突上下文', () => {
    expect(evaluateExportJobDownload({ status: 'succeeded', resourceId: 'res-1' })).toEqual({
      kind: 'ready',
      resourceId: 'res-1',
    })
    expect(evaluateExportJobDownload({ status: 'succeeded', resourceId: null })).toEqual({
      kind: 'not_ready',
      from: 'succeeded',
      to: 'succeeded',
    })
    expect(evaluateExportJobDownload({ status: 'running', resourceId: 'res-1' })).toEqual({
      kind: 'not_ready',
      from: 'running',
      to: 'succeeded',
    })
  })

  it('parseExportFilters 按业务类型白名单清洗筛选条件，未知与非法字段安全剥离', () => {
    expect(
      parseExportFilters('params', {
        isPublic: true,
        valueType: 'string',
        keyword: '  site  ',
        injected: 'DROP TABLE',
      }),
    ).toEqual({
      kind: 'params',
      filter: { isPublic: true, valueType: 'string', keyword: 'site' },
    })

    expect(
      parseExportFilters('users', {
        departmentId: 'not-a-uuid',
        status: 'invalid',
        keyword: 'admin',
      }),
    ).toEqual({
      kind: 'users',
      filter: { departmentId: undefined, status: undefined, keyword: 'admin' },
    })
  })

  describe('formatExportDataset 原始投影 → 中文表头与单元格', () => {
    const at = Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000)

    it('dicts 生成中文表头并序列化排序号与创建时间', () => {
      expect(
        formatExportDataset({
          kind: 'dicts',
          rows: [{ code: 'sys.sex', name: '性别', status: 'active', sortOrder: 3, createdAt: at }],
        }),
      ).toEqual({
        headers: ['编码', '名称', '状态', '排序号', '创建时间'],
        rows: [['sys.sex', '性别', 'active', '3', at.toString()]],
      })
    })

    it('params 对私有参数值脱敏为 [PRIVATE]，公开参数原样输出', () => {
      const formatted = formatExportDataset({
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
      expect(formatted.rows[0]).toEqual(['site.name', '站点名', 'Verluma', 'string', '是'])
      expect(formatted.rows[1]).toEqual(['secret.key', '密钥', '[PRIVATE]', 'string', '否'])
    })

    it('audit_logs 缺失资源ID回填空串并序列化操作时间', () => {
      expect(
        formatExportDataset({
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

    it('users 缺失用户名回填空串并序列化创建时间', () => {
      expect(
        formatExportDataset({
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
  })
})
