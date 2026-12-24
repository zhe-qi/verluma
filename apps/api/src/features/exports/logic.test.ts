import { describe, expect, it } from 'vitest'

import { EXPORT_JOB_STATUSES } from '@verluma/contract/enums'

import {
  canDownloadExport,
  evaluateExportJobDownload,
  exportJobSourcesFor,
  parseExportFilters,
  recordExportScope,
} from './logic.ts'

describe('exports 纯函数核心', () => {
  it('按操作导出只接受有版本的有效范围，旧快照与空集即使当前拥有全部范围也不能重签', () => {
    const all = { kind: 'ALL' } as const
    const job = { jobType: 'users', filters: recordExportScope(null, all) } as const
    expect(canDownloadExport(job, all)).toBe(true)
    expect(canDownloadExport({ ...job, filters: { _exportScope: all } }, all)).toBe(false)
    expect(canDownloadExport({ ...job, filters: null }, all)).toBe(false)
    expect(canDownloadExport(job, { kind: 'NONE' })).toBe(false)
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
})
