import { describe, expect, it } from 'vitest'

import { EXPORT_JOB_STATUSES } from '@verluma/contract/enums'

import { evaluateExportJobDownload, exportJobSourcesFor, parseExportFilters } from './logic.ts'

describe('exports 纯函数核心', () => {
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
