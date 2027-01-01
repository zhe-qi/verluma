import { audited } from '#core/audit'
import { pickOrpcErrors } from '#core/errors'
import { adminProcedure, contractRoute } from '#core/meta'

import {
  ContextFilePartSchema,
  ContextFilePartReceiptSchema,
  ContextUploadSchema,
  ContextRebuildSchema,
  ContextCatalogInputSchema,
  ContextCatalogSchema,
  ContextReaderCatalogInputSchema,
  ContextReaderCatalogSchema,
  ContextVersionsInputSchema,
  ContextVersionsSchema,
  ContextAudienceSchema,
  ContextAudiencesSchema,
  ContextAssessmentInputSchema,
  ContextAssessmentSchema,
  ContextEvidenceOpenSchema,
  ContextEvidenceSchema,
  ContextAvailabilitySchema,
  ContextCreateDocumentInputSchema,
  ContextCreateDocumentOutputSchema,
  ContextEntrySchema,
  ContextTraceInputSchema,
  ContextTraceOutputSchema,
  ContextInspectInputSchema,
  ContextInspectOutputSchema,
  ContextOpenInputSchema,
  ContextRequestSchema,
  ContextRevokeInputSchema,
  ContextRevokeOutputSchema,
  ContextSubmitInputSchema,
  ContextSubmitOutputSchema,
  ContextViewSchema,
} from './schema.ts'

const readErrors = pickOrpcErrors(['UNPROCESSABLE_ENTITY'])
const writeErrors = pickOrpcErrors(['UNPROCESSABLE_ENTITY', 'OPTIMISTIC_LOCK_CONFLICT'])

export const contract = {
  readerCatalog: adminProcedure('context:read', { freshIdentity: true })
    .errors(readErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/context-engine/reader-catalog',
        summary: '分页浏览当前可读、已发布且生效的文档，复读和翻页时重新核验权限与版本',
        tags: ['上下文引擎'],
      }),
    )
    .input(ContextReaderCatalogInputSchema)
    .output(ContextReaderCatalogSchema),

  readEvidence: adminProcedure('context:read', { freshIdentity: true })
    .errors(readErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/context-engine/evidence',
        summary: '按当前身份重新核验并打开证据原文',
        tags: ['上下文引擎'],
      }),
    )
    .input(ContextEvidenceOpenSchema)
    .output(ContextEvidenceSchema),

  assess: adminProcedure('context:read', { freshIdentity: true })
    .errors(readErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/context-engine/assess',
        summary: '按任务和预算选择证据并复核覆盖与缺口',
        tags: ['上下文引擎'],
      }),
    )
    .input(ContextAssessmentInputSchema)
    .output(ContextAssessmentSchema),

  setAudience: audited(
    adminProcedure('context:share', { freshIdentity: true })
      .errors(writeErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/context-engine/audience',
          summary: '核对管理范围和已有受众版本后，调整集合或文档受众',
          tags: ['上下文引擎'],
        }),
      )
      .input(ContextAudienceSchema)
      .output(ContextAudiencesSchema),
    { resource: 'context_document', action: 'context-engine:set-audience' },
  ),

  versions: adminProcedure('context:write', { freshIdentity: true })
    .errors(readErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/context-engine/versions',
        summary: '列出管理范围内的修订、构建与发布历史',
        tags: ['上下文引擎'],
      }),
    )
    .input(ContextVersionsInputSchema)
    .output(ContextVersionsSchema),

  catalog: adminProcedure('context:write', { freshIdentity: true })
    .errors(readErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/context-engine/catalog',
        summary: '浏览管理范围内的文档，标题另按当前阅读权限与受众过滤',
        tags: ['上下文引擎'],
      }),
    )
    .input(ContextCatalogInputSchema)
    .output(ContextCatalogSchema),

  rebuild: audited(
    adminProcedure('context:write', { freshIdentity: true })
      .errors(writeErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/context-engine/rebuild',
          summary: '核对最新请求和有效修订，按原配置重建或回滚到历史版本',
          tags: ['上下文引擎'],
        }),
      )
      .input(ContextRebuildSchema)
      .output(ContextSubmitOutputSchema),
    { resource: 'context_document', action: 'context-engine:rebuild' },
  ),

  upload: audited(
    adminProcedure('context:write', { freshIdentity: true })
      .errors(writeErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/context-engine/files',
          summary: '校验并解析文件，按请求键幂等提交不可变原件和定位',
          tags: ['上下文引擎'],
        }),
      )
      .input(ContextUploadSchema)
      .output(ContextSubmitOutputSchema),
    { resource: 'context_document', action: 'context-engine:upload' },
  ),

  stageFile: adminProcedure('context:write', { freshIdentity: true })
    .errors(readErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/context-engine/files/parts',
        summary: '暂存绑定当前会话和上传摘要的一个分片，十分钟后过期',
        tags: ['上下文引擎'],
      }),
    )
    .input(ContextFilePartSchema)
    .output(ContextFilePartReceiptSchema),

  resolve: adminProcedure('context:read', { freshIdentity: true })
    .errors(readErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/context-engine/resolve',
        summary: '检索当前可见文档，解释导出条件时仅提供制度依据，不核验个人状态',
        tags: ['上下文引擎'],
      }),
    )
    .input(ContextRequestSchema)
    .output(ContextViewSchema),

  open: adminProcedure('context:read', { freshIdentity: true })
    .errors(readErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/context-engine/open',
        summary: '复核当前受众和原修订后读取引用条目',
        tags: ['上下文引擎'],
      }),
    )
    .input(ContextOpenInputSchema)
    .output(ContextEntrySchema),

  trace: adminProcedure('context:write', { freshIdentity: true })
    .errors(readErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/context-engine/trace',
        summary: '复核阅读资格后调试检索、对比同批候选的组装方案或一次性回放已授权的编译快照',
        tags: ['上下文引擎'],
      }),
    )
    .input(ContextTraceInputSchema)
    .output(ContextTraceOutputSchema),

  inspect: adminProcedure('context:write', { freshIdentity: true })
    .errors(readErrors)
    .meta(
      contractRoute({
        method: 'POST',
        path: '/context-engine/inspect',
        summary: '查看管理范围内的构建阶段，读取当前分块另需阅读权限和受众资格',
        tags: ['上下文引擎'],
      }),
    )
    .input(ContextInspectInputSchema)
    .output(ContextInspectOutputSchema),

  createDocument: audited(
    adminProcedure('context:write', { freshIdentity: true })
      .errors(writeErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/context-engine/documents',
          summary: '在已有集合或新建的全员集合中创建空文档',
          tags: ['上下文引擎'],
        }),
      )
      .input(ContextCreateDocumentInputSchema)
      .output(ContextCreateDocumentOutputSchema),
    { resource: 'context_document', action: 'context-engine:create-document' },
  ),

  submit: audited(
    adminProcedure('context:write', { freshIdentity: true })
      .errors(writeErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/context-engine/submit',
          summary: '按请求键幂等提交文档修订',
          tags: ['上下文引擎'],
        }),
      )
      .input(ContextSubmitInputSchema)
      .output(ContextSubmitOutputSchema),
    { resource: 'context_document', action: 'context-engine:submit' },
  ),

  setEnabled: audited(
    adminProcedure('context:write', { freshIdentity: true })
      .errors(writeErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/context-engine/availability',
          summary: '停用或恢复文档，恢复不改变修订撤销和有效期',
          tags: ['上下文引擎'],
        }),
      )
      .input(ContextAvailabilitySchema)
      .output(ContextAvailabilitySchema),
    { resource: 'context_document', action: 'context-engine:set-enabled' },
  ),

  revoke: audited(
    adminProcedure('context:write', { freshIdentity: true })
      .errors(writeErrors)
      .meta(
        contractRoute({
          method: 'POST',
          path: '/context-engine/revoke',
          summary: '按文档和修订 ID 撤销修订',
          tags: ['上下文引擎'],
        }),
      )
      .input(ContextRevokeInputSchema)
      .output(ContextRevokeOutputSchema),
    { resource: 'context_document', action: 'context-engine:revoke' },
  ),
}
