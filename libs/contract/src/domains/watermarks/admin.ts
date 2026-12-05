import { audited } from '#core/audit'
import { adminProcedure, contractRoute } from '#core/meta'

import {
  IssueWatermarkInputSchema,
  IssueWatermarkOutputSchema,
  ListWatermarkRecordsInputSchema,
  ListWatermarkRecordsOutputSchema,
  LookupWatermarkInputSchema,
  ReportWatermarkTamperInputSchema,
  ReportWatermarkTamperOutputSchema,
  WatermarkTraceDetailSchema,
} from './schema.ts'

export const contract = {
  issue: adminProcedure('self')
    .meta(
      contractRoute({
        method: 'POST',
        path: '/watermarks/issue',
        summary: '为当前登录用户与页面路径签发短追踪码及服务端盲水印图块（零 PII）',
        tags: ['安全治理'],
      }),
    )
    .input(IssueWatermarkInputSchema)
    .output(IssueWatermarkOutputSchema),

  reportTamper: audited(
    adminProcedure('self')
      .meta(
        contractRoute({
          method: 'POST',
          path: '/watermarks/tamper-reports',
          summary: '上报前端水印被篡改/隐藏/删除告警并限频写入审计日志',
          tags: ['安全治理'],
        }),
      )
      .input(ReportWatermarkTamperInputSchema)
      .output(ReportWatermarkTamperOutputSchema),
    { resource: 'watermark_record', action: 'watermark:tamper-report' },
  ),

  lookup: adminProcedure('watermark:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/watermarks/lookup',
        summary: '按追踪码、4 字节盲水印载荷 ID 或导出文件 SHA-256 反查泄漏操作者上下文',
        tags: ['安全治理'],
      }),
    )
    .input(LookupWatermarkInputSchema)
    .output(WatermarkTraceDetailSchema),

  list: adminProcedure('watermark:read')
    .meta(
      contractRoute({
        method: 'GET',
        path: '/watermarks',
        summary: '分页查询水印签发与溯源记录列表',
        tags: ['安全治理'],
      }),
    )
    .input(ListWatermarkRecordsInputSchema)
    .output(ListWatermarkRecordsOutputSchema),
}
