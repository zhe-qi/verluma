import { expect, it } from 'vitest'

import { getAuditMeta } from '#core/audit'
import { getAccessMeta, getOpenAPIMeta } from '#core/meta'

import { contract } from './admin.ts'
import { permissions } from './permissions.ts'
import {
  ContextCreateDocumentInputSchema,
  ContextEntrySchema,
  ContextManifestSchema,
  ContextTraceInputSchema,
  ContextInspectInputSchema,
  ContextOpenInputSchema,
  ContextReaderCatalogInputSchema,
  ContextReaderCatalogSchema,
  ContextRequestSchema,
  ContextRevokeInputSchema,
  ContextSubmitInputSchema,
  ContextSubmitOutputSchema,
  ContextViewSchema,
} from './schema.ts'

const id = '62421117-1b95-4746-93ae-2524cca047af'
const request = { version: 1, task: 'lookup', query: ' 导出 ' }
const submit = { documentId: id, requestKey: id, title: ' 制度 ', body: '  例外\r\n正文 📖\n' }

it('查询与复读不进入 URL 或业务审计，管理操作独立授权并审计', () => {
  expect(permissions['context:read'].mutating).toBe(false)
  expect(permissions['context:write'].mutating).toBe(true)
  for (const procedure of Object.values(contract)) {
    expect(getOpenAPIMeta(procedure)?.method).toBe('POST')
    expect(getAccessMeta(procedure)).toMatchObject({ scope: 'admin', freshIdentity: true })
  }
  for (const procedure of [contract.resolve, contract.open, contract.readerCatalog]) {
    expect(getAccessMeta(procedure)).toMatchObject({ permission: 'context:read' })
    expect(getAuditMeta(procedure)).toBeUndefined()
  }
  for (const [operation, action] of [
    ['createDocument', 'create-document'],
    ['submit', 'submit'],
    ['setEnabled', 'set-enabled'],
    ['revoke', 'revoke'],
  ] as const) {
    expect(getAccessMeta(contract[operation])).toMatchObject({ permission: 'context:write' })
    expect(getAuditMeta(contract[operation])).toEqual({
      resource: 'context_document',
      action: 'context-engine:' + action,
    })
  }
})

it('读者目录只允许服务端游标，限制标题、分类和单页大小，不返回管理信息', () => {
  expect(ContextReaderCatalogInputSchema.parse({})).toEqual({})
  expect(ContextReaderCatalogInputSchema.parse({ cursor: id })).toEqual({ cursor: id })
  for (const input of [{ cursor: '第一页' }, { after: id }, { collectionId: id }, { limit: 10 }]) {
    expect(ContextReaderCatalogInputSchema.safeParse(input).success).toBe(false)
  }
  const item = { title: '操作手册', category: '文本', ref: '引用', revision: id }
  const page = { cursor: id, items: [item] }
  expect(ContextReaderCatalogSchema.parse(page)).toEqual(page)
  for (const patch of [
    { total: 1 },
    { items: Array.from({ length: 6 }, () => item) },
    { items: [{ ...item, title: '甲'.repeat(201) }] },
    { items: [{ ...item, category: '内部资料' }] },
    { items: [{ ...item, collectionName: '集合名' }] },
  ]) {
    expect(ContextReaderCatalogSchema.safeParse({ ...page, ...patch }).success).toBe(false)
  }
})

it('构建检查须有管理权限，按文档和构建配对，显式请求分块', () => {
  expect(getAccessMeta(contract.inspect)).toMatchObject({
    permission: 'context:write',
    freshIdentity: true,
  })
  expect(getAuditMeta(contract.inspect)).toBeUndefined()
  const input = { documentId: id, buildId: id }
  expect(ContextInspectInputSchema.safeParse(input).success).toBe(false)
  expect(
    ContextInspectInputSchema.safeParse({ ...input, includeChunks: true, role: 'reader' }).success,
  ).toBe(false)
})

it('v1 仅接受当前任务、可选集合及正整数预算', () => {
  expect(ContextRequestSchema.parse(request)).toEqual({ ...request, query: '导出' })
  expect(
    ContextRequestSchema.safeParse({
      ...request,
      task: 'explainExport',
      collectionIds: [id],
      maxInputTokens: 1,
    }).success,
  ).toBe(true)
  for (const patch of [
    { version: 2 },
    { task: 'history' },
    { query: ' ' },
    { query: 'a'.repeat(4097) },
    { actorId: id },
    { tenantId: id },
    { workspaceId: id },
    { at: 'now' },
    { model: 'x' },
    { collectionIds: [] },
    { collectionIds: Array(33).fill(id) },
    { collectionIds: ['x'] },
    { maxInputTokens: 0 },
    { maxInputTokens: 0.1 },
  ]) {
    expect(ContextRequestSchema.safeParse({ ...request, ...patch }).success).toBe(false)
  }
})

it('建档须二选一，修订保留原文，幂等键与撤销目标必须有效', () => {
  expect(ContextCreateDocumentInputSchema.parse({ collectionName: ' 文档 ' })).toEqual({
    collectionName: '文档',
  })
  expect(ContextCreateDocumentInputSchema.parse({ collectionId: id })).toEqual({ collectionId: id })
  for (const value of [
    {},
    { collectionName: ' ' },
    { collectionName: 'a'.repeat(201) },
    { collectionId: id, collectionName: '新建' },
    { collectionId: id, audience: 'all' },
  ]) {
    expect(ContextCreateDocumentInputSchema.safeParse(value).success).toBe(false)
  }
  expect(ContextSubmitInputSchema.parse(submit)).toEqual({ ...submit, title: '制度' })
  expect(
    ContextSubmitInputSchema.safeParse({
      ...submit,
      title: 'a'.repeat(200),
      body: 'a'.repeat(32_768),
    }).success,
  ).toBe(true)
  for (const patch of [
    { requestKey: 'x' },
    { title: ' ' },
    { title: 'a'.repeat(201) },
    { body: '\t ' },
    { body: 'a'.repeat(32_769) },
    { revisionId: id },
  ]) {
    expect(ContextSubmitInputSchema.safeParse({ ...submit, ...patch }).success).toBe(false)
  }
  expect(ContextRevokeInputSchema.safeParse({ documentId: id }).success).toBe(false)
  expect(
    ContextSubmitOutputSchema.parse({
      revisionId: id,
      buildId: id,
      created: true,
      publishSeq: '9007199254740993',
    }).publishSeq,
  ).toBe('9007199254740993')
})

it.each(['a\0b', 'a\ud800', '\udc00b'])('拒绝数据库无法原样保存的字符 %j', (value) => {
  expect(ContextRequestSchema.safeParse({ ...request, query: value }).success).toBe(false)
  expect(ContextCreateDocumentInputSchema.safeParse({ collectionName: value }).success).toBe(false)
  expect(ContextSubmitInputSchema.safeParse({ ...submit, body: value }).success).toBe(false)
  expect(ContextSubmitInputSchema.safeParse({ ...submit, title: value }).success).toBe(false)
})

it('引用不透明，只交付文档精确范围，覆盖结果须指向当前条目且不推断个人状态', () => {
  const ref = 'opaque:abc/def+ghi=='
  expect(ContextOpenInputSchema.parse({ ref })).toEqual({ ref })
  expect(ContextOpenInputSchema.safeParse({ ref: 'x'.repeat(513) }).success).toBe(false)
  expect(ContextOpenInputSchema.safeParse({ ref, revision: 'other' }).success).toBe(false)
  const anchor = {
    kind: 'span',
    headingPath: [],
    startLine: 1,
    endLine: 1,
    startOffset: 0,
    endOffset: 6,
  }
  const citation = { ref, revision: '1', location: '第 1 行', precision: 'exact', anchor }
  const entry = { id: 'a', text: '正文', basis: { kind: 'document' }, citations: [citation] }
  for (const patch of [
    { precision: 'approximate' },
    { anchor: { ...anchor, startLine: 2 } },
    { anchor: { ...anchor, startOffset: 6 } },
    { sourceId: id },
  ]) {
    expect(
      ContextEntrySchema.safeParse({ ...entry, citations: [{ ...citation, ...patch }] }).success,
    ).toBe(false)
  }
  const document = { needId: 'document', result: { status: 'supported', entryIds: ['a'] } }
  const selfExport = { needId: 'selfExport', result: { status: 'gap', reason: 'notChecked' } }
  const view = {
    version: 1,
    runId: id,
    degraded: false,
    entries: [entry],
    coverage: [document, selfExport],
  }
  expect(ContextViewSchema.parse(view)).toEqual(view)
  for (const patch of [
    { entries: [] },
    { entries: [entry, entry] },
    { coverage: [document, document] },
    { coverage: [document, { ...selfExport, result: document.result }] },
    { manifest: {} },
  ]) {
    expect(ContextViewSchema.safeParse({ ...view, ...patch }).success).toBe(false)
  }
})

it('调试只读且要求管理权限，清单不能带正文或任意字段', () => {
  expect(getAccessMeta(contract.trace)).toMatchObject({
    permission: 'context:write',
    freshIdentity: true,
  })
  expect(getAuditMeta(contract.trace)).toBeUndefined()
  expect(ContextTraceInputSchema.safeParse({ request, replayId: id, actor: id }).success).toBe(
    false,
  )
  const manifest = {
    version: 1,
    backend: 'postgres-v2',
    segment: 'icu-v2',
    reranker: 'none',
    assembly: 'ranked',
    meter: 'utf8-v1',
    bytes: 64,
    retried: false,
    stages: [],
    decisions: [],
  }
  expect(ContextManifestSchema.safeParse(manifest).success).toBe(true)
  expect(ContextManifestSchema.safeParse({ ...manifest, body: '不能进入清单' }).success).toBe(false)
})

it('同候选对比要求双组预算、不同配置和独立于回放的请求', () => {
  const compare = { left: 'ranked', right: 'layered', rightBytes: 131072 }
  const pair = { request: { ...request, maxInputTokens: 131072 }, compare }
  expect(ContextTraceInputSchema.safeParse(pair).success).toBe(true)
  for (const input of [
    { ...pair, replayId: id },
    { request, compare },
    { ...pair, request: { ...request, maxInputTokens: 131073 } },
    ...[{ right: 'ranked' }, { rightBytes: 0 }, { rightBytes: 131073 }, { left: 'custom' }].map(
      (patch) => ({ ...pair, compare: { ...compare, ...patch } }),
    ),
  ]) {
    expect(ContextTraceInputSchema.safeParse(input).success).toBe(false)
  }
})
