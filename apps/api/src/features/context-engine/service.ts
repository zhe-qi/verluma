import { hash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { BigDecimal, Clock, Effect } from 'effect'
import { z } from 'zod'

import { AuditService, withAuditActor } from '#infra/audit.layer'
import { fileBuild, fileSplitterVersion, upgradeFileSpec } from '#infra/context-engine/chunking'
import {
  authorizedExtraction,
  authorizedRetrieval,
  verifiedRetrievalUsage,
  type ModelResult,
  charge,
  maximumCharge,
  money,
  ModelCallError,
  verifiedExtractionUsage,
  type CallUsage,
} from '#infra/context-engine/models'
import { parseContextFile } from '#infra/context-engine/parse'
import { scoreRetrieval } from '#infra/context-engine/retrieval'
import { encodeVectors } from '#infra/context-engine/vector-space'
import { DbService } from '#infra/db.layer'
import { HatchetService } from '#infra/hatchet.layer'
import { recordWorkflowIntents } from '#infra/outbox'
import { RedisService } from '#infra/redis.layer'
import { SessionStoreService } from '#infra/session-store'
import {
  assembleAssessment,
  assessmentLimits,
  evidenceRules,
  globalTask,
  links,
  modelInput,
  verifyExtracts,
  type AssessmentFrame,
  type AssessmentWork,
  type EvidenceOption,
} from '#shared/context-engine/assembly'
import { dialogueWindows, focusDialogue } from '#shared/context-engine/dialogue'
import { postingFormat } from '#shared/context-engine/postings'
import { judgeStatements, prepareStatements } from '#shared/context-engine/statements'
import { calculateRows, enumerateRows } from '#shared/context-engine/statistics'
import type { ReviewProof } from '#shared/creation-binding'
import { currentInstant } from '#shared/current-instant'
import { assertDataScopeAccess } from '#shared/data-scope/access'
import { createRowAccessCheck, resolveDataScope } from '#shared/data-scope/plan'
import { AppError, appError } from '#shared/errors'
import { CurrentRequestContext, type AuthenticatedUser } from '#shared/request-context'
import { tupleKey } from '#shared/tuple-key'
import {
  ContextAssessmentInputSchema,
  ContextAssessmentSchema,
  ContextEvidenceSchema,
  ContextEvidenceOpenSchema,
  ContextAsOfSchema,
  type ContextEvidence,
  type ContextAssessmentInput,
  type ContextAssessment,
  type ContextEvidenceOpen,
  type ContextEntry,
  IsoDateTimeSchema,
  ContextRequestSchema,
  ContextOpenInputSchema,
  ContextReaderCatalogInputSchema,
  ContextFileFormatSchema,
  ContextFilePartSchema,
  ContextUploadSchema,
  UuidSchema,
  contextReaderPageSize,
  contextPartBytes,
  contextPartsUnavailable,
  type ContextCatalog,
  type ContextCatalogInput,
  type ContextReaderCatalog,
  type ContextReaderCatalogInput,
  type ContextAudience,
  type ContextAudiences,
  type ContextVersionsInput,
  type ContextFileFormat,
  type ContextFilePart,
  type ContextUpload,
  type ContextRebuild,
  type ContextInspectInput,
  type ContextInspectOutput,
  type ContextAvailability,
  type ContextRequest,
  ContextManifestSchema,
  type ContextManifest,
  ContextTraceInputSchema,
  type ContextTraceInput,
  type ContextTraceOutput,
  type ContextOpenInput,
  type ContextSubmitInput,
  type ContextRevokeInput,
  type ContextCreateDocumentInput,
} from '@verluma/contract'
import { CurrentWideEvent } from '@verluma/runtime'

import { hasDepartmentScope } from '../../composition/scope-mode.gen.ts'
import {
  compileContext,
  englishQuestion,
  inputSize,
  projectEntry,
  planSearch,
  planRetrieval,
  rankRetrieval,
  rerankWidth,
  features,
  planRelated,
  rankRelated,
  type Passage,
  locates,
} from './logic.ts'
import {
  ContextDatabase,
  ContextBackend,
  ContextAssembly,
  ContextModels,
  freshReader,
  type IndependentContext,
  type ExternalWindow,
  withRequest,
  lockDocument,
  refreshActor,
  switchRole,
  withContextTransaction,
  withPublicationLock,
} from './ports.ts'
import {
  type BuildSpec,
  type UploadSource,
  type ChunkKey,
  type VerifiedUnit,
  makeContextRepository,
  catalogRepo,
  sourceRepo,
} from './repo.ts'
import { contextBuildTask } from './tasks.ts'

const unavailable = () => appError('UNPROCESSABLE_ENTITY', { reason: '资料不可用，请重新检索' })

export const createDocument = Effect.fn('context-engine.createDocument')(function* (
  input: ContextCreateDocumentInput,
) {
  return yield* withRequest(
    'context:write',
    Effect.fnUntraced(function* (actor, { db }) {
      yield* assertDataScopeAccess(actor, 'context:write', {
        ownerId: actor.id,
        departmentId: actor.departmentId,
        resourceLabel: '文档',
      })
      const repo = sourceRepo(db)
      yield* switchRole('source')
      const space = yield* repo.workspace()
      let collectionId = input.collectionId
      if (collectionId) {
        const [collection] = yield* repo.collection(space.id, collectionId)
        if (!collection) {
          return yield* appError('DATA_SCOPE_DENIED', { resource: '集合' })
        }
        yield* assertDataScopeAccess(actor, 'context:write', {
          ...collection,
          resourceLabel: '集合',
        })
      } else if (input.collectionName) {
        collectionId = (yield* repo.createCollection(space.id, actor, input.collectionName)).id
      } else {
        return yield* appError('VALIDATION_ERROR')
      }
      const document = yield* repo.createDocument(space.id, actor, collectionId)
      yield* repo.enable(space.id, document.id)
      yield* switchRole('app')
      yield* (yield* AuditService).record('context_document', {
        action: 'context-engine:create-document',
        resourceId: document.id,
        afterSnapshot: { collectionId, newCollection: !!input.collectionName },
      })
      return { collectionId, documentId: document.id }
    }),
  )
})

const manageDocument = Effect.fnUntraced(function* (documentId: string) {
  const row = yield* lockDocument(documentId)
  // 等待文档锁期间可能已撤权。新快照复核身份和管理归属，受众不能授予编辑权。
  const actor = yield* refreshActor('context:write')
  yield* assertDataScopeAccess(actor, 'context:write', { ...row, resourceLabel: '文档' })
  return { actor, ...row }
})

interface Submission {
  documentId: string
  requestKey: string
  fingerprint: string
  legacy?: string
}

function submission(
  input: Pick<ContextSubmitInput, 'documentId' | 'requestKey'>,
  payload: readonly unknown[],
  legacy?: string,
): Submission {
  return {
    documentId: input.documentId,
    requestKey: input.requestKey,
    fingerprint: input.requestKey + ':' + hash('sha256', JSON.stringify(payload)),
    legacy,
  }
}

const checkSubmission = Effect.fnUntraced(function* (
  repo: ReturnType<typeof sourceRepo>,
  request: Submission,
) {
  const access = yield* manageDocument(request.documentId)
  yield* switchRole('intake')
  const rows = yield* repo.previous(
    access.workspaceId,
    access.actor.id,
    request.documentId,
    request.requestKey,
    request.fingerprint,
    request.legacy,
  )
  if (rows.length > 1 || (rows[0] && !rows[0].matches)) {
    return yield* appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '构建请求键' })
  }
  if (!rows[0] && !access.enabled) {
    return yield* unavailable()
  }
  const previous = rows[0]
  return {
    ...access,
    previous: previous && {
      revisionId: previous.revisionId,
      buildId: previous.buildId,
      publishSeq: previous.publishSeq,
      created: false,
    },
  }
})

type BuildInput =
  | {
      action: 'submit' | 'upload'
      input: ContextSubmitInput
      spec: BuildSpec
      source?: UploadSource
    }
  | { action: 'rebuild'; input: ContextRebuild }

function enqueue(request: Submission, operation: BuildInput) {
  return withRequest(
    'context:write',
    Effect.fnUntraced(function* (_, { db, wakeup }) {
      const repo = sourceRepo(db)
      const { actor, workspaceId: w, previous } = yield* checkSubmission(repo, request)
      if (previous) {
        return previous
      }
      let spec: BuildSpec
      let revisionId: string
      if (operation.action === 'rebuild') {
        const [original] = yield* repo.rebuild(w, operation.input)
        if (!original) {
          return yield* unavailable()
        }
        if (!original.matches) {
          return yield* appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '文档版本' })
        }
        spec = upgradeFileSpec(original)
        revisionId = original.revisionId
        yield* switchRole('reader')
        if (!(yield* repo.valid(w, request.documentId, revisionId)).length) {
          return yield* unavailable()
        }
      } else {
        const { validFrom, validTo } = operation.input
        const now = yield* currentInstant
        if (
          (validFrom && Temporal.Instant.compare(validFrom, now) > 0) ||
          (validTo && Temporal.Instant.compare(now, validTo) >= 0)
        ) {
          return yield* appError('UNPROCESSABLE_ENTITY', { reason: '提交时修订须已生效且未过期' })
        }
        yield* switchRole('source')
        revisionId = (yield* repo.append(w, operation.input, operation.source)).id
        spec = operation.spec
      }
      yield* switchRole('intake')
      const build = yield* repo.request(
        w,
        actor.id,
        request.documentId,
        request.fingerprint,
        revisionId,
        spec,
      )
      if (!build.created) {
        return yield* appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '构建请求键' })
      }
      yield* switchRole('app')
      const [enqueued] = yield* recordWorkflowIntents(
        db,
        yield* HatchetService,
        contextBuildTask,
        [
          {
            subjectId: build.buildId,
            dedupeKey: tupleKey(w, build.buildId),
            input: { workspaceId: w, buildId: build.buildId },
          },
        ],
        undefined,
        wakeup,
      )
      if (!enqueued) {
        return yield* appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '构建队列' })
      }
      const result = { revisionId, ...build }
      yield* (yield* AuditService)
        .record('context_document', {
          action: `context-engine:${operation.action}`,
          resourceId: request.documentId,
          afterSnapshot: result,
        })
        .pipe(withAuditActor(actor))
      return result
    }),
  )
}

export const submitRevision = Effect.fn('context-engine.submit')(function* (
  input: ContextSubmitInput,
) {
  const configSha256 = hash('sha256', JSON.stringify([input.title, input.body]))
  const { validFrom, validTo } = input
  const request = submission(
    input,
    ['text', configSha256, validFrom, validTo],
    !validFrom && !validTo ? configSha256 : undefined,
  )
  // 短文本走固定的本机 UTF-8 路径，保留原始字节。重试仍按提交载荷兼容旧文本请求键。
  const bytes = Buffer.from(input.body)
  const parsed = yield* Effect.tryPromise({
    try: (signal) => parseContextFile('md', bytes, signal),
    catch: () => appError('VALIDATION_ERROR'),
  })
  const spec = yield* Effect.try({
    try: () => fileBuild(input.title, input.body, parsed.sourceMap, parsed.sourceSha256),
    catch: unavailable,
  })
  return yield* enqueue(request, {
    action: 'submit',
    input,
    spec,
    source: { base64: bytes.toString('base64'), sourceMap: parsed.sourceMap },
  })
})

export function rebuild(input: ContextRebuild) {
  return enqueue(submission(input, ['rebuild', input.buildId, input.expectedBuildId]), {
    action: 'rebuild',
    input,
  }).pipe(Effect.withSpan('context-engine.rebuild'))
}

// 只允许当前登录会话为自己管理的文档暂存分片。短时占用有界，终稿入库前重算完整摘要。
const partKey = (
  who: string,
  input: Pick<ContextFilePart, 'requestKey' | 'documentId' | 'sha256' | 'size'>,
  index: number,
) =>
  'context:upload:' +
  digest([who, input.documentId, input.requestKey, input.sha256, input.size, index])
export const stageFile = Effect.fn('context-engine.stageFile')(function* (input: ContextFilePart) {
  if (!ContextFilePartSchema.safeParse(input).success) {
    return yield* appError('VALIDATION_ERROR')
  }
  const access = yield* withRequest('context:write', () => manageDocument(input.documentId))
  if (!access.enabled) {
    return yield* unavailable()
  }
  const who = owner(yield* CurrentRequestContext)
  const redis = yield* RedisService
  const window = Math.floor((yield* Clock.currentTimeMillis) / 600_000)
  const count = yield* redis.incrWithExpire(
    'context:parts:' + digest([access.actor.id, window]),
    600,
  )
  if (count > 128) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '暂存分片已达上限，请稍后重试' })
  }
  yield* redis.set(partKey(who, input, input.index), input.base64, 600)
  return { index: input.index }
})

export const upload = Effect.fn('context-engine.upload')(function* (input: ContextUpload) {
  if (!ContextUploadSchema.safeParse(input).success) {
    return yield* appError('VALIDATION_ERROR')
  }
  const { documentId, requestKey, title, format, validFrom, validTo } = input
  const direct = 'base64' in input ? Buffer.from(input.base64, 'base64') : undefined
  const request = submission(input, [
    'file',
    title,
    format,
    direct?.byteLength ?? ('size' in input ? input.size : 0),
    'sha256' in input ? input.sha256 : hash('sha256', direct!, 'hex'),
    validFrom,
    validTo,
  ])
  // 先核对权限，解析与外部服务探测都在事务外，落库前再核验。
  const { previous, parser } = yield* withRequest('context:write', (_, runtime) =>
    checkSubmission(sourceRepo(runtime.db), request).pipe(
      Effect.map(({ previous }) => ({ previous, parser: runtime.parser })),
    ),
  )
  if (previous) {
    return previous
  }
  const redis = yield* RedisService
  const who = owner(yield* CurrentRequestContext)
  const keys =
    'size' in input
      ? Array.from({ length: Math.ceil(input.size / contextPartBytes) }, (_, i) =>
          partKey(who, input, i),
        )
      : []
  const bytes =
    direct ??
    Buffer.concat((yield* redis.mget(...keys)).map((part) => Buffer.from(part ?? '', 'base64')))
  if (
    'sha256' in input &&
    (bytes.length !== input.size || hash('sha256', bytes) !== input.sha256)
  ) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: contextPartsUnavailable })
  }
  const parsed = yield* Effect.tryPromise({
    try: (signal) => parseContextFile(format, bytes, signal, parser),
    catch: () =>
      appError('UNPROCESSABLE_ENTITY', { reason: '文件无法解析，请检查格式、大小或解析组件' }),
  })
  const { body, sourceMap, sourceSha256 } = parsed
  const spec = yield* Effect.try({
    try: () => fileBuild(title, body, sourceMap, sourceSha256),
    catch: unavailable,
  })
  const result = yield* enqueue(request, {
    action: 'upload',
    input: { documentId, requestKey, title, body, validFrom, validTo },
    spec,
    source: { base64: bytes.toString('base64'), sourceMap },
  })
  if (keys.length) {
    // 业务事务已提交，清理失败由 TTL 回收，重试仍按已提交回执返回。
    yield* redis.del(...keys).pipe(Effect.catch(() => Effect.void))
  }
  return result
})

const sharing = ['context:share', 'context:write'] as const

function optionalActor(action: 'context:read' | 'context:share') {
  return refreshActor(action).pipe(
    Effect.catch((error) =>
      error.code === 'FORBIDDEN' ? Effect.succeed(undefined) : Effect.fail(error),
    ),
  )
}

export function catalog(input: ContextCatalogInput) {
  return withRequest(
    'context:write',
    Effect.fnUntraced(function* (actor, { db, parser }) {
      const repo = catalogRepo(db)
      yield* switchRole('source')
      // 集合名和标题由不同的数据库角色授权。先按管理范围取有界批次，再仅匹配已脱敏的投影。
      const keyword = input.keyword?.toLowerCase()
      const scan = keyword ? 512 : input.limit
      const page = yield* repo.list(resolveDataScope(actor, 'context:write'), {
        ...input,
        limit: scan,
      })
      const items = page.slice(0, scan)
      if (!items[0]) {
        return { parser, rows: [] }
      }
      const reader = yield* optionalActor('context:read')
      yield* switchRole('reader')
      const status = yield* repo.status(
        items[0].workspaceId,
        items.map((item) => item.documentId),
        reader && !hasDepartmentScope ? { ...reader, departmentIds: [] } : reader,
      )
      const states = new Map(status.map((row) => [row.documentId, row]))
      const rows: ContextCatalog['rows'] = []
      for (const { documentId, collectionId, collectionName } of items) {
        const row = states.get(documentId)
        if (
          row &&
          (!keyword ||
            row.title?.toLowerCase().includes(keyword) ||
            collectionName?.toLowerCase().includes(keyword))
        ) {
          if (rows.length === input.limit) {
            return { parser, rows, next: rows.at(-1)?.documentId }
          }
          rows.push({ ...row, collectionId, collectionName })
        }
      }
      return {
        parser,
        rows,
        next: page.length > scan ? items.at(-1)?.documentId : undefined,
      }
    }),
  ).pipe(
    Effect.flatMap(({ parser, ...page }) =>
      Effect.gen(function* () {
        // 先结束授权读取事务，避免在网络探测期间占用数据库连接。
        const available = parser?.refresh
          ? yield* Effect.tryPromise((signal) => parser.refresh!(signal)).pipe(
              Effect.catch(() => Effect.succeed([])),
            )
          : (parser?.formats ?? [])
        const formats = [...new Set<ContextFileFormat>(['txt', 'md', ...available])]
        return { ...page, formats }
      }),
    ),
    Effect.withSpan('context-engine.catalog'),
  )
}

type Access = Effect.Success<ReturnType<ReturnType<typeof catalogRepo>['access']>>[number]

function audiences(documentId: string, row: Access): ContextAudiences {
  const collection: ContextAudiences['collection'] =
    row.collectionMode === 'all'
      ? { mode: 'all' }
      : { mode: row.collectionMode, ids: row.collectionIds }
  const document: ContextAudiences['document'] =
    row.documentMode === 'inherit'
      ? { mode: 'inherit' }
      : { mode: row.documentMode, ids: row.documentIds }
  return {
    collection,
    document,
    version: digest([
      row.collectionId,
      row.collectionEpoch,
      collection,
      documentId,
      row.documentEpoch,
      document,
    ]),
  }
}

export function versions(input: ContextVersionsInput) {
  return withRequest(
    'context:write',
    Effect.fnUntraced(function* (_, { db }) {
      const { documentId } = input
      const doc = yield* manageDocument(documentId)
      const repo = catalogRepo(db)
      const actor = yield* optionalActor('context:share')
      let access: ContextAudiences | undefined
      if (actor && createRowAccessCheck(actor, sharing)(doc)) {
        yield* switchRole('source')
        const [row] = yield* repo.access(doc.workspaceId, documentId)
        if (row && createRowAccessCheck(actor, sharing)(row)) {
          access = audiences(documentId, row)
        }
      }
      yield* switchRole('reader')
      const [latest] = yield* repo.latest(doc.workspaceId, documentId)
      const rows = yield* repo.versions(doc.workspaceId, input)
      return {
        documentId,
        latestBuildId: latest?.id ?? null,
        audiences: access,
        rows: rows.slice(0, input.limit),
        next: rows.length > input.limit ? rows[input.limit - 1]?.publishSeq : undefined,
      }
    }),
  ).pipe(Effect.withSpan('context-engine.versions'))
}

export function setAudience(input: ContextAudience) {
  return withRequest(
    'context:share',
    Effect.fnUntraced(function* (_, { db }) {
      const { documentId, level, audience } = input
      const doc = yield* manageDocument(documentId)
      const repo = catalogRepo(db)
      yield* switchRole('source')
      // 锁定集合后另取快照，避免等待期间另一请求已经更换了目标集合。
      yield* repo.access(doc.workspaceId, documentId, true)
      const actor = yield* refreshActor('context:share')
      yield* refreshActor('context:write')
      yield* assertDataScopeAccess(actor, sharing, { ...doc, resourceLabel: '文档' })
      if ('ids' in audience) {
        if (audience.mode === 'departments' && !hasDepartmentScope) {
          return yield* appError('UNPROCESSABLE_ENTITY', { reason: '当前未启用部门受众' })
        }
        if ((yield* repo.targets(audience.mode, audience.ids)).length !== audience.ids.length) {
          return yield* appError('UNPROCESSABLE_ENTITY', { reason: '受众包含不可用的目标' })
        }
      }
      yield* switchRole('source')
      const [row] = yield* repo.access(doc.workspaceId, documentId)
      if (!row) {
        return yield* unavailable()
      }
      yield* assertDataScopeAccess(actor, sharing, { ...row, resourceLabel: '集合' })
      if (
        level === 'collection' &&
        (yield* repo.outsideScope(
          doc.workspaceId,
          row.collectionId,
          resolveDataScope(actor, sharing),
        )).length
      ) {
        return yield* appError('DATA_SCOPE_DENIED', { resource: '集合内的文档' })
      }
      const current = audiences(documentId, row)
      if (current.version !== input.expected) {
        return yield* appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '阅读受众' })
      }
      yield* repo.update(doc.workspaceId, row.collectionId, input)
      const [after] = yield* repo.access(doc.workspaceId, documentId)
      if (!after) {
        return yield* unavailable()
      }
      const result = audiences(documentId, after)
      yield* switchRole('app')
      yield* (yield* AuditService)
        .record('context_document', {
          action: 'context-engine:set-audience',
          resourceId: documentId,
          beforeSnapshot: { collectionId: row.collectionId, level, audience: current[level] },
          afterSnapshot: { collectionId: row.collectionId, level, audience: result[level] },
        })
        .pipe(withAuditActor(actor))
      return result
    }),
  ).pipe(Effect.withSpan('context-engine.setAudience'))
}

export const setDocumentEnabled = Effect.fn('context-engine.setEnabled')(function* (
  input: ContextAvailability,
) {
  return yield* withRequest(
    'context:write',
    Effect.fnUntraced(function* (_, { db }) {
      const { actor, workspaceId, enabled } = yield* manageDocument(input.documentId)
      if (enabled !== input.enabled) {
        yield* switchRole('source')
        yield* sourceRepo(db).enable(workspaceId, input.documentId, input.enabled)
        yield* switchRole('app')
        yield* (yield* AuditService)
          .record('context_document', {
            action: 'context-engine:set-enabled',
            resourceId: input.documentId,
            beforeSnapshot: { enabled },
            afterSnapshot: { enabled: input.enabled },
          })
          .pipe(withAuditActor(actor))
      }
      return input
    }),
  )
})

export const revokeRevision = Effect.fn('context-engine.revoke')(function* (
  input: ContextRevokeInput,
) {
  return yield* withRequest(
    'context:write',
    Effect.fnUntraced(function* (_, { db }) {
      const { actor, workspaceId } = yield* manageDocument(input.documentId)
      yield* switchRole('revoker')
      const [changed] = yield* sourceRepo(db).revoke(
        workspaceId,
        input.documentId,
        input.revisionId,
      )
      if (changed) {
        yield* switchRole('app')
        yield* (yield* AuditService)
          .record('context_document', {
            action: 'context-engine:revoke',
            resourceId: input.documentId,
            beforeSnapshot: { revisionId: changed.id, revoked: false },
            afterSnapshot: { revisionId: changed.id, revoked: true },
          })
          .pipe(withAuditActor(actor))
      }
      return { revoked: !!changed }
    }),
  )
})

type Repository = Effect.Success<ReturnType<typeof makeContextRepository>>
const authorizeRead = Effect.fnUntraced(function* (
  repo: Repository,
  actor: AuthenticatedUser,
  requested?: readonly string[],
) {
  yield* switchRole('reader')
  const roleIds = [...new Set(actor.roles.map((role) => role.id))]
  const departmentIds = hasDepartmentScope ? (actor.departmentIds ?? []) : []
  const [scope] = yield* repo.scope(roleIds, departmentIds, requested)
  if (requested && scope?.collectionIds.length !== new Set(requested).size) {
    return yield* appError('DATA_SCOPE_DENIED', { resource: '集合' })
  }
  return {
    subjectId: actor.id,
    authority: digest([
      owner(yield* CurrentRequestContext),
      actor.isSuperAdmin,
      actor.departmentId,
      actor.roles.map(digest).sort(),
    ]),
    workspaceId: scope?.workspaceId ?? null,
    collectionIds: scope?.collectionIds ?? [],
    roleIds,
    departmentIds,
  }
})

// 引用只是定位信息。无论是否经过本入口签发，打开时都要复核完整键、受众和修订。
const reference = z.tuple([
  UuidSchema,
  UuidSchema,
  UuidSchema,
  UuidSchema,
  z.int().positive(),
  z.int().nonnegative(),
  UuidSchema,
])
function encodeRef(unit: ChunkKey & { id: string }) {
  const key = [
    unit.workspace_id,
    unit.document_id,
    unit.revision_id,
    unit.build_id,
    unit.attempt,
    unit.ordinal,
    unit.id,
  ]
  return Buffer.from(JSON.stringify(key)).toString('base64url')
}
function entry(unit: VerifiedUnit) {
  return projectEntry(unit, encodeRef(unit))
}
const readRequest = Effect.fnUntraced(function* <A, E, R>(
  requested: readonly string[] | undefined,
  run: (
    repo: Repository,
    scope: Effect.Success<ReturnType<typeof authorizeRead>>,
  ) => Effect.Effect<A, E, R>,
  isolationLevel?: 'repeatable read',
) {
  return yield* withContextTransaction(
    ({ db }) =>
      Effect.gen(function* () {
        const actor = yield* refreshActor('context:read')
        // 身份锁等待可能跨越资料生效边界。以取得锁后的数据库时间核对。
        const repo = yield* makeContextRepository(db)
        const scope = yield* authorizeRead(repo, actor, requested)
        return yield* run(repo, scope)
      }).pipe(Effect.provide(SessionStoreService.layer, { local: true })),
    isolationLevel,
  )
})

export const inspectBuild = Effect.fn('context-engine.inspect')(function* (
  input: ContextInspectInput,
) {
  return yield* withRequest(
    'context:write',
    Effect.fnUntraced(function* (_, { db }) {
      const { documentId, buildId } = input
      if (input.pdfSha256 !== undefined && !input.includeChunks) {
        return yield* unavailable()
      }
      const { workspaceId, enabled } = yield* manageDocument(documentId)
      const repo = yield* makeContextRepository(db)
      yield* switchRole('intake')
      const desired = yield* sourceRepo(db).desired(workspaceId, documentId, buildId)
      yield* switchRole('reader')
      const [metadata] = yield* repo.inspect(workspaceId, documentId, buildId)
      if (!metadata) {
        return yield* unavailable()
      }
      const { current, withdrawn, revisionId, parse, index } = metadata
      const state =
        !enabled || withdrawn
          ? 'withdrawn'
          : current
            ? 'current'
            : desired.length
              ? 'requested'
              : 'superseded'
      const result: ContextInspectOutput = { revisionId, state, parse, index, chunks: [] }
      const policy = (yield* ContextDatabase)?.retrieval
      const space = policy?.vectors
      const [status] = yield* repo.indexState(
        workspaceId,
        documentId,
        buildId,
        index.attempt,
        space,
      )
      if (status) {
        const { format, chunks, ready, uncertain, failed, requests, tokens, elapsedMs, costCny } =
          status
        const allowed = state === 'current' && (space?.provider === 'bge' || status.allowed)
        result.search = {
          terms: format === null ? 'pending' : format === postingFormat ? 'ready' : 'outdated',
          chunks,
          tantivy: !!policy?.disk,
          vector: space
            ? {
                provider: space.provider,
                model: space.model,
                version: space.version,
                dimensions: space.dimensions,
                mode: space.mode,
                allowed,
                ready: allowed ? ready : 0,
                pending: allowed ? Math.max(0, chunks - ready) : 0,
                uncertain,
                failed,
                requests,
                tokens,
                elapsedMs,
                costCny,
              }
            : undefined,
        }
      }
      if (input.includeChunks) {
        const reader = yield* refreshActor('context:read')
        const scope = yield* authorizeRead(repo, reader)
        const limit = input.limit ?? 10
        const rows = yield* repo.inspectedChunks(
          scope,
          documentId,
          buildId,
          input.after ?? -1,
          limit,
        )
        if (state !== 'current' || !rows.length) {
          return yield* unavailable()
        }
        if (input.pdfSha256 !== undefined) {
          // 与构建时相同的指纹绑定原件摘要、正文、标题和原始映射。API 角色始终不能读取原件。
          const [pdf] = yield* repo.pdfProjection(scope, documentId, buildId, revisionId)
          yield* switchRole('intake')
          const [spec] = yield* sourceRepo(db).pdfFingerprint(
            workspaceId,
            documentId,
            buildId,
            revisionId,
          )
          const version = spec?.splitterVersion
          if (!pdf || !spec || (version !== fileSplitterVersion && version !== 'structure-v3')) {
            return yield* unavailable()
          }
          const digest = input.pdfSha256
          const verified = yield* Effect.try({
            try: () => fileBuild(pdf.title, pdf.body, pdf.sourceMap, digest, version),
            catch: unavailable,
          })
          result.pdfMatches =
            verified.parserVersion === spec.parserVersion &&
            verified.configSha256 === spec.configSha256
        }
        let remaining = 512 * 1024
        for (const group of Map.groupBy(rows, (row) => row.ordinal).values()) {
          const chunks = group.map((row) => ({ ordinal: row.ordinal, entry: entry(row) }))
          const bytes = Buffer.byteLength(JSON.stringify(chunks))
          if (bytes > remaining || result.chunks.length + chunks.length > limit) {
            if (!result.chunks.length) {
              const { ordinal, anchor } = group[0]!
              result.oversized = {
                ordinal,
                startOffset: anchor.start_offset,
                endOffset: anchor.end_offset,
              }
              if (rows.at(-1)!.ordinal > ordinal) {
                result.next = ordinal
              }
              break
            }
            result.next = result.chunks.at(-1)!.ordinal
            break
          }
          remaining -= bytes
          result.chunks.push(...chunks)
        }
      }
      return result
    }),
  )
})

// 共享状态仅存签发时的版本键、指纹和无正文清单。回放原编译，不重跑检索或模型。
const snapshotSchema = z.strictObject({
  owner: z.string(),
  expires: z.int(),
  input: z.string(),
  entries: z.string(),
  output: z.string(),
  keys: z
    .array(
      z.strictObject({
        workspace_id: UuidSchema,
        document_id: UuidSchema,
        revision_id: UuidSchema,
        build_id: UuidSchema,
        attempt: z.int().positive(),
        ordinal: z.int().nonnegative(),
      }),
    )
    .min(1)
    .max(16),
  manifest: ContextManifestSchema,
})
function replayOnce(snapshot: z.infer<typeof snapshotSchema>) {
  let used = false
  return Effect.fn('context-engine.replay')(function* (request: ContextRequest) {
    const parsed = ContextRequestSchema.safeParse(request)
    const context = yield* CurrentRequestContext
    const now = yield* Clock.currentTimeMillis
    if (
      used ||
      !parsed.success ||
      snapshot.owner !== owner(context) ||
      snapshot.input !== digest(parsed.data) ||
      now >= snapshot.expires
    ) {
      return yield* unavailable()
    }
    used = true
    const input = parsed.data
    // 以当前时点重新取权限、可见集合和完整版本键。不能仅复核上轮放得下的条目。
    const rows = yield* readRequest(input.collectionIds, (repo, scope) =>
      repo.deliver(scope, snapshot.keys),
    )
    const candidates = rows.map(entry)
    if (snapshot.entries !== digest(candidates)) {
      return yield* unavailable()
    }
    const segment = (yield* ContextDatabase)?.segment
    if (snapshot.manifest.segment !== (segment ? 'jieba-v2' : 'icu-v2')) {
      return yield* unavailable()
    }
    const view = compileContext(
      input,
      randomUUID(),
      candidates,
      false,
      snapshot.manifest.assembly === 'layered' ? planSearch(input.query, segment) : undefined,
    )
    if (
      !view ||
      snapshot.output !== digest([view.entries, view.coverage]) ||
      (yield* Clock.currentTimeMillis) >= snapshot.expires
    ) {
      return yield* unavailable()
    }
    return view
  })
}

function sameChunk(row: ChunkKey, key: ChunkKey) {
  return (
    row.workspace_id === key.workspace_id &&
    row.document_id === key.document_id &&
    row.revision_id === key.revision_id &&
    row.build_id === key.build_id &&
    row.attempt === key.attempt &&
    row.ordinal === key.ordinal
  )
}

const digest = (value: unknown) => hash('sha256', JSON.stringify(value))
const owner = (context: typeof CurrentRequestContext.Service) =>
  digest([context?.user?.id, context?.sessionId, context?.user?.departmentId, context?.authMode])

type RetrievalBill = {
  input: ContextAssessmentInput
  work: AssessmentWork
  calls: ContextAssessment['meter']['calls']
  outstanding: bigint
  sources?: NonNullable<ContextManifest['retrieval']>['sources']
  gap?: 'unavailable' | 'externalDisabled' | 'budget' | 'time'
}

function usageTotal(calls: RetrievalBill['calls']) {
  return calls.reduce((sum, item) => sum + charge(item.purpose, item), 0n)
}

// 缩小精排池与真正派发使用同一预留规则，过去的调用和未决费用不能重复使用。
export function fitsRetrieval(
  bill: Omit<RetrievalBill, 'work'>,
  purpose: 'embed' | 'rerank',
  count: number,
  bytes: number,
) {
  const budget = bill.input.budget
  const limit = BigDecimal.scale(BigDecimal.fromStringUnsafe(budget?.maxCostCny ?? '0'), 8).value
  const used = bill.calls.reduce((n, r) => n + r.input + r.output, 0)
  const available = assessmentLimits(bill.input, used)
  return (
    !bill.outstanding &&
    !bill.gap &&
    usageTotal(bill.calls) + maximumCharge(purpose, count) <= limit &&
    bytes + 128 * count <= available.tokens &&
    bytes <= available.bytes
  )
}

function paidRetrieval<A>(
  bill: RetrievalBill,
  purpose: 'embed' | 'rerank',
  count: number,
  bytes: number,
  deadline: number | undefined,
  send: (signal: AbortSignal) => Promise<ModelResult<A>>,
) {
  return Effect.gen(function* () {
    const maximum = maximumCharge(purpose, count)
    const budget = bill.input.budget
    const used = bill.calls.reduce((n, r) => n + r.input + r.output, 0)
    const remaining = Math.floor((deadline ?? performance.now() + 60000) - performance.now())
    if (remaining < 1 || !fitsRetrieval(bill, purpose, count, bytes)) {
      bill.gap ??= remaining < 1 ? 'time' : 'budget'
      return undefined
    }
    const result = yield* Effect.tryPromise({
      try: (signal) => {
        bill.work.modelDispatched = true
        return send(signal)
      },
      catch: (e) => (e instanceof ModelCallError ? e : ('unavailable' as const)),
    }).pipe(
      Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.fail('time' as const) }),
      Effect.result,
    )
    const failure = result._tag === 'Failure' ? result.failure : undefined
    const usage =
      result._tag === 'Success'
        ? result.success.usage
        : failure instanceof ModelCallError
          ? failure.usage
          : undefined
    if (verifiedRetrievalUsage(purpose, count, usage)) {
      bill.calls.push({ ...usage, inputBytes: bytes })
      if (
        result._tag === 'Success' &&
        used + usage.input + usage.output <= (budget?.maxTokens ?? 131072)
      ) {
        return result.success.value
      }
    } else if (!(
      failure instanceof ModelCallError &&
      failure.outstandingCny === '0' &&
      !failure.usage
    )) {
      bill.outstanding += maximum
    }
    bill.gap = failure === 'time' ? 'time' : 'unavailable'
    return undefined
  })
}

type SearchBatch = {
  snapshot: readonly (ChunkKey & { title: string; content: string })[]
  external: boolean
  lexical?: number[]
  dense?: number[]
  changed?: boolean
}
const candidateId = (k: ChunkKey) =>
  [k.workspace_id, k.document_id, k.revision_id, k.build_id, k.attempt, k.ordinal].join('/')

export const resolveWithPlan = Effect.fn('context-engine.resolve')(function* (
  request: ContextRequest,
  capture = false,
  options: {
    resilient?: boolean
    deadlineMs?: number
    maxCandidates?: number
    bill?: RetrievalBill
    lexicalOnly?: boolean
    assembly?: ContextManifest['assembly']
  } = {},
) {
  const parsed = ContextRequestSchema.safeParse(request)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR')
  }
  const input = parsed.data
  const runtime = yield* ContextDatabase
  const started = performance.now()
  const { resilient = false, deadlineMs = resilient ? 15_000 : undefined, maxCandidates } = options
  const deadline = deadlineMs === undefined ? undefined : started + deadlineMs
  const canPlan = (deadline ?? Infinity) > started && (maxCandidates ?? Infinity) >= 1
  // 留出最后一次核权和原文复读的时间。预算只控制新增工作，不能跳过安全检查。
  const optionalDeadline =
    deadline === undefined ? undefined : deadline - Math.min(50, (deadline - started) * 0.1)
  const bill = options.bill
  // 云检索只授权原问。补查保留本地词法路径，任何阶段都不能另选向量空间或精排模型。
  const local = runtime?.retrieval
  const policy =
    local && (bill || options.lexicalOnly)
      ? { ...local, dense: undefined, rerank: undefined }
      : local
  const space = options.lexicalOnly ? undefined : policy?.vectors
  const models = yield* ContextModels
  const sources: NonNullable<NonNullable<ContextManifest['retrieval']>['sources']> = {
    lexical: 0,
    disk: 0,
    vector: 0,
    warmed: 0,
    strategy: 'none',
  }
  const stages: ContextManifest['stages'] = []
  const planned = yield* Effect.try({
    try: () =>
      planRetrieval(input.query, {
        segment: canPlan ? runtime?.segment : undefined,
        resilient: canPlan && resilient,
        rewrite: policy?.rewrite,
      }),
    catch: () => 'unavailable' as const,
  }).pipe(Effect.result)
  const retrieval =
    planned._tag === 'Success' ? planned.success : planRetrieval(input.query, { resilient })
  const plan = retrieval.original
  let fallback = false
  let scored = 0
  let validFromAt: string | undefined
  const shortlist = Effect.fnUntraced(function* (
    repo: Repository,
    scope: Effect.Success<ReturnType<typeof authorizeRead>>,
  ) {
    validFromAt ??= repo.at
    const remaining = maxCandidates === undefined ? Infinity : Math.floor(maxCandidates) - scored
    if (!(remaining > 0) || (deadline !== undefined && !(deadline > performance.now()))) {
      stages.push({ stage: 'search', elapsedMs: 0, status: 'budget' })
      return undefined
    }
    if (planned._tag === 'Failure') {
      stages.push({ stage: 'search', elapsedMs: 0, status: planned.failure })
      if (!resilient) {
        return undefined
      }
      fallback = true
    }
    if (policy?.search || policy?.dense) {
      const capacity = Math.min(remaining, policy.capacity)
      if (Number.isSafeInteger(capacity) && capacity > 0) {
        const snapshot = yield* repo.shortlist(scope, undefined, capacity)
        if (snapshot.length <= capacity) {
          return { snapshot, external: true }
        }
      }
      // 不允许对任意前缀建索引。超出单次容量时，改用同一授权范围内的完整词法预选。
      stages.push({
        stage: 'search',
        elapsedMs: 0,
        status: remaining < policy.capacity ? 'budget' : 'capacity',
      })
      if (!resilient) {
        return undefined
      }
      fallback = true
    }
    const snapshot = yield* repo.shortlist(scope, retrieval, Math.min(96, remaining))
    return { snapshot, external: false }
  })
  // 评分和外部调用可能跨越有效期。每次重读先取得身份锁，再重新采样数据库时间。
  const collect = Effect.fnUntraced(function* () {
    const base: SearchBatch | undefined = yield* readRequest(input.collectionIds, shortlist)
    if (!base) {
      return undefined
    }
    sources.lexical += base.snapshot.length
    const disk = policy?.disk
    const cloud = !!bill?.input.cloudRetrieval
    const eligible =
      space?.provider === 'bge'
        ? !cloud
        : cloud && space && authorizedRetrieval(models) && !!models?.embed
    if (cloud && !eligible) {
      bill.gap = 'externalDisabled'
      fallback = true
    }
    if (!disk && !eligible) {
      return base
    }
    const limit = Math.min(96, Math.floor(maxCandidates ?? 96) - scored)
    if (limit < 1) {
      return undefined
    }
    const rows = yield* readRequest(input.collectionIds, (repo, scope) => repo.groups(scope))
    if (!rows.length) {
      return { ...base, snapshot: [] }
    }
    let total = 0
    const groups = rows.map((row) => {
      const start = total
      total += row.count ?? 0
      const key = digest([
        'tantivy-v3',
        row.workspace_id,
        row.document_id,
        row.revision_id,
        row.build_id,
        row.attempt,
        row.receipt,
        row.count,
      ])
      return { key, count: row.count ?? 0, start, row }
    })
    const keyAt = (position: number): ChunkKey => {
      if (!Number.isSafeInteger(position) || position < 0 || position >= total) {
        throw new Error('候选序号无效')
      }
      let left = 0
      let right = groups.length
      while (left + 1 < right) {
        const mid = Math.floor((left + right) / 2)
        if (groups[mid]!.start <= position) {
          left = mid
        } else {
          right = mid
        }
      }
      const { row, start } = groups[left]!
      return {
        workspace_id: row.workspace_id,
        build_id: row.build_id,
        document_id: row.document_id,
        revision_id: row.revision_id,
        attempt: row.attempt,
        ordinal: position - start,
      }
    }
    const read = (keys: readonly ChunkKey[]) =>
      readRequest(input.collectionIds, (repo, scope) => repo.candidates(scope, keys))
    const fromDisk = Effect.fnUntraced(function* () {
      if (!disk) {
        return undefined
      }
      const start = performance.now()
      if (groups.some((g) => !g.count)) {
        fallback = true
        stages.push({ stage: 'search', elapsedMs: 0, status: 'unavailable' })
        return undefined
      }
      const outcome = yield* disk
        .recall(
          {
            query: input.query,
            limit,
            deadline: optionalDeadline,
            groups: groups.map(({ key, count }) => ({ key, count })),
          },
          (positions) =>
            Effect.gen(function* () {
              const keys = positions.map(keyAt)
              const items = yield* read(keys)
              if (items.length !== keys.length || items.some((k, i) => !sameChunk(k, keys[i]!))) {
                return yield* Effect.fail('changed' as const)
              }
              return items.map((k) => k.title + '\n' + k.content)
            }),
        )
        .pipe(Effect.result)
      const elapsedMs = Math.round(performance.now() - start)
      if (outcome._tag === 'Failure') {
        if (typeof outcome.failure !== 'string') {
          return yield* Effect.fail(outcome.failure)
        }
        stages.push({ stage: 'search', elapsedMs, status: outcome.failure })
        fallback = true
        return undefined
      }
      const { hits, added } = outcome.success
      sources.warmed += added
      sources.disk += hits.length
      stages.push({ stage: 'search', elapsedMs, status: 'ok' })
      return hits.map((hit) => ({ ...keyAt(hit.position), score: hit.score }))
    })
    const fromVectors = Effect.fnUntraced(function* () {
      if (!eligible || !space) {
        return undefined
      }
      const start = performance.now()
      const stop = (status: 'unavailable' | 'budget' | 'timeout') => {
        fallback = true
        if (bill) {
          bill.gap ??= status === 'timeout' ? 'time' : status
        }
        stages.push({ stage: 'dense', status, elapsedMs: Math.round(performance.now() - start) })
        return undefined
      }
      if (cloud && !rows.some((r) => r.allowed && r.count)) {
        bill.gap = 'externalDisabled'
        return stop('unavailable')
      }
      const [ready] = yield* readRequest(input.collectionIds, (repo, scope) =>
        repo.vectorAvailable(scope, space),
      )
      if (!ready?.ready) {
        return stop('unavailable')
      }
      const encode = (signal: AbortSignal) =>
        encodeVectors(space, models, 'query', [input.query], signal)
      const remaining = Math.floor(
        (optionalDeadline ?? performance.now() + 60000) - performance.now(),
      )
      if (remaining <= 0) {
        return stop('budget')
      }
      const vector =
        space.provider === 'siliconflow' && bill
          ? yield* paidRetrieval(
              bill,
              'embed',
              1,
              Buffer.byteLength(input.query),
              optionalDeadline,
              async (signal) => {
                const output = await encode(signal)
                return { value: output.vectors[0]!, usage: output.usage! }
              },
            )
          : yield* Effect.tryPromise({
              try: async (signal) => (await encode(signal)).vectors[0],
              catch: () => undefined,
            }).pipe(
              Effect.timeoutOrElse({
                duration: remaining,
                orElse: () => Effect.succeed(undefined),
              }),
              Effect.catch(() => Effect.succeed(undefined)),
            )
      if (!vector) {
        return stop(
          bill?.gap === 'budget' ? 'budget' : bill?.gap === 'time' ? 'timeout' : 'unavailable',
        )
      }
      if (optionalDeadline !== undefined && performance.now() >= optionalDeadline) {
        return stop('timeout')
      }
      const ann = ready.ann && space.mode !== 'exact' && (space.mode === 'hnsw' || total >= 5000)
      const target = Math.min(64, limit)
      const lookup = (approximate: boolean) =>
        readRequest(input.collectionIds, (repo, scope) =>
          repo.vectorHits(scope, space, vector, target, approximate),
        )
      let found = yield* lookup(ann)
      sources.strategy = ann ? 'hnsw' : space.mode === 'hnsw' ? 'exactFallback' : 'exact'
      if (
        ann &&
        found.length < target &&
        (optionalDeadline === undefined || performance.now() < optionalDeadline)
      ) {
        found = yield* lookup(false)
        sources.strategy = 'exactFallback'
      }
      sources.vector += found.length
      stages.push({
        stage: 'dense',
        status: 'ok',
        elapsedMs: Math.round(performance.now() - start),
      })
      return found
    })
    const [lexical, dense] = yield* Effect.all([fromDisk(), fromVectors()], { concurrency: 2 })
    if (!lexical?.length && !dense?.length) {
      return base
    }
    const pool = new Map<string, ChunkKey>()
    // 轮转各路完整身份，保留相同正文的不同源。索引只决定读取顺序。
    for (let i = 0; i < limit && pool.size < limit; i++) {
      for (const route of [base.snapshot, lexical, dense]) {
        const key = route?.[i]
        if (key) {
          pool.set(candidateId(key), key)
        }
        if (pool.size >= limit) {
          break
        }
      }
    }
    const keys = [...pool.values()]
    const snapshot = yield* read(keys)
    if (snapshot.length !== keys.length || snapshot.some((k, i) => !sameChunk(k, keys[i]!))) {
      return { ...base, snapshot: [], changed: true }
    }
    const scores = (
      route: readonly (ChunkKey & { score: number })[] | undefined,
      missing: number,
    ) => {
      if (!route?.length) {
        return undefined
      }
      const values = new Map(route.map((hit) => [candidateId(hit), hit.score]))
      return snapshot.map((k) => values.get(candidateId(k)) ?? missing)
    }
    return {
      snapshot,
      external: false,
      lexical: scores(lexical, 0),
      dense: scores(dense, -2),
    } satisfies SearchBatch
  })
  const initial: SearchBatch | undefined = yield* collect()
  stages.unshift({
    stage: 'scope',
    elapsedMs: Math.round(performance.now() - started),
    status: 'ok',
  })
  const score = Effect.fnUntraced(function* (
    stage: 'search' | 'rerank' | 'dense',
    adapter: NonNullable<NonNullable<typeof policy>['search']>,
    documents: string[],
  ) {
    const start = performance.now()
    const outcome = yield* scoreRetrieval(adapter, input.query, documents, optionalDeadline).pipe(
      Effect.result,
    )
    stages.push({
      stage,
      elapsedMs: Math.round(performance.now() - start),
      status: outcome._tag === 'Success' ? 'ok' : outcome.failure,
    })
    return outcome._tag === 'Success' ? outcome.success : undefined
  })
  // 只在授权快照中排序。子进程不持有连接和主体锁，也不能返回新的证据键或正文。
  const search = Effect.fn('context-engine.search')(function* (batch: NonNullable<typeof initial>) {
    if (deadline !== undefined && performance.now() >= deadline) {
      stages.push({ stage: 'search', elapsedMs: 0, status: 'budget' })
      return undefined
    }
    const { snapshot, external } = batch
    scored += snapshot.length
    const backend = external ? policy?.search : undefined
    const dense = external ? policy?.dense : undefined
    const [legacyScores, legacyVectors] = yield* Effect.all(
      [
        backend && snapshot.length
          ? score(
              'search',
              backend,
              snapshot.map((d) => d.title + '\n' + d.content),
            )
          : Effect.succeed(undefined),
        dense && snapshot.length
          ? score(
              'dense',
              dense,
              snapshot.map((d) => d.content),
            )
          : Effect.succeed(undefined),
      ],
      { concurrency: 2 },
    )
    const scores = batch.lexical ?? legacyScores
    const vectors = batch.dense ?? legacyVectors
    if (snapshot.length && ((backend && !scores) || (dense && !vectors))) {
      if (!resilient) {
        return undefined
      }
      fallback = true
    }
    const start = performance.now()
    let ranked = rankRetrieval(retrieval, snapshot, {
      protect: resilient,
      lexicalScores: scores,
      vectorScores: vectors,
      minScore: policy?.minScore,
      fusion: policy?.fusion,
      lexicalWeight: policy?.lexicalWeight,
    })
    // 适配器成功但零命中时先复用当前已核权的候选，不重新外发、不放宽编号。
    if (
      resilient &&
      scores &&
      !ranked.length &&
      snapshot.length &&
      (optionalDeadline === undefined || performance.now() < optionalDeadline)
    ) {
      ranked = rankRetrieval(retrieval, snapshot, { protect: true })
      fallback = true
    }
    if (!scores) {
      stages.push({
        stage: 'search',
        elapsedMs: Math.round(performance.now() - start),
        status: 'ok',
      })
    }
    const keys = ranked.map((r) => r.item)
    const base = { ranked, keys, reranked: undefined, changed: !!batch.changed }
    const remote =
      bill?.input.cloudRetrieval === 'qwen-rerank' &&
      space?.provider === 'siliconflow' &&
      authorizedRetrieval(models)
    if (!policy?.rerank && !remote) {
      return base
    }
    const width = rerankWidth(retrieval.needs.length, ranked, policy?.capacity ?? 16)
    let count = 0
    let bytes = 0
    for (const item of keys.slice(0, width)) {
      const total = bytes + Buffer.byteLength(input.query) + Buffer.byteLength(item.content)
      if (remote && !fitsRetrieval(bill, 'rerank', count + 1, total)) {
        break
      }
      bytes = total
      count++
    }
    const first = keys.slice(0, count)
    if (first.length < 2) {
      if (remote && width >= 2) {
        bill.gap ??= 'budget'
        fallback = true
        stages.push({ stage: 'rerank', status: 'budget', elapsedMs: 0 })
      }
      return base
    }
    const current = yield* readRequest(input.collectionIds, (repo, scope) =>
      repo.candidates(scope, first),
    )
    if (current.length !== first.length || current.some((r, i) => !sameChunk(r, first[i]!))) {
      return { ...base, changed: true }
    }
    const passages = current.map((r) => r.content)
    let reranked: readonly number[] | undefined
    if (remote) {
      const started = performance.now()
      if (!models?.rerank || current.some((r) => !r.allowed)) {
        bill.gap = 'externalDisabled'
      } else {
        reranked = yield* paidRetrieval(
          bill,
          'rerank',
          first.length,
          passages.reduce(
            (sum, p) => sum + Buffer.byteLength(p) + Buffer.byteLength(input.query),
            0,
          ),
          optionalDeadline,
          (signal) => models.rerank!(input.query, passages, signal),
        )
      }
      if (reranked?.length !== first.length || !reranked.every(Number.isFinite)) {
        reranked = undefined
      }
      stages.push({
        stage: 'rerank',
        elapsedMs: Math.round(performance.now() - started),
        status: reranked ? 'ok' : 'unavailable',
      })
    } else if (policy?.rerank) {
      reranked = yield* score('rerank', policy.rerank, passages)
    }
    if (!reranked) {
      if (!resilient) {
        return undefined
      }
      fallback = true
      return base
    }
    const reordered = first
      .map((item, i) => ({ item, value: reranked[i]! }))
      .sort((a, b) => b.value - a.value)
    return {
      ...base,
      keys: [...reordered.map((r) => r.item), ...keys.slice(first.length)],
      reranked,
    }
  })
  const attempt = Effect.fnUntraced(function* (batch: typeof initial) {
    const ranking = batch ? yield* search(batch) : undefined
    const keys = ranking?.keys ?? []
    // 即使组件失败或返回空列表也要重新核权，撤权优先于降级。
    const start = performance.now()
    // 一次查询不向未来移动业务起点。重试可见换版，但新生效条款要到下次请求才适用。
    const delivered = yield* readRequest(input.collectionIds, (repo, scope) =>
      repo.deliver(scope, keys),
    )
    const rows = delivered.filter(
      (row) =>
        !row.valid_from ||
        (validFromAt && Temporal.Instant.compare(row.valid_from, validFromAt) <= 0),
    )
    const stale =
      Boolean(ranking?.changed) || keys.some((key) => !rows.some((row) => sameChunk(row, key)))
    stages.push({
      stage: 'verify',
      elapsedMs: Math.round(performance.now() - start),
      status: stale ? 'changed' : 'ok',
    })
    return { rows, ranking, stale }
  })
  const first = yield* attempt(initial)
  const final = first.stale ? yield* attempt(yield* collect()) : first
  const degraded = first.stale || !final.ranking || fallback
  const candidates = final.stale ? [] : final.rows.map(entry)
  const assembly = options.assembly ?? policy?.assembly ?? 'ranked'
  const compiledAt = performance.now()
  const result = compileContext(
    input,
    randomUUID(),
    candidates,
    degraded,
    assembly === 'layered' ? plan : undefined,
  )
  if (result && !final.ranking && stages.some((stage) => stage.status === 'budget')) {
    const document = result.coverage.find((need) => need.needId === 'document')
    if (document) {
      document.result = { status: 'gap', reason: 'budget' }
    }
  }
  stages.push({
    stage: 'compile',
    elapsedMs: Math.round(performance.now() - compiledAt),
    status: result ? 'ok' : 'budget',
  })
  const event = yield* CurrentWideEvent
  const manifest: ContextManifest = {
    version: 1,
    backend: policy?.search || policy?.disk ? (policy.backend ?? 'adapter') : 'postgres-v2',
    reranker: bill?.calls.some((c) => c.purpose === 'rerank')
      ? 'qwen3-8b'
      : policy?.rerank
        ? (policy.reranker ?? 'adapter')
        : 'none',
    segment: canPlan && runtime?.segment && planned._tag === 'Success' ? 'jieba-v2' : 'icu-v2',
    retrieval: {
      needs: retrieval.needs.length,
      rewrites: retrieval.rewrites.length,
      candidates: scored,
      ...(policy?.disk || space ? { sources } : {}),
      fusion: final.ranking?.ranked.some((r) => r.fusionScore !== undefined)
        ? (policy?.fusion ?? 'rrf')
        : 'none',
      fallback,
    },
    stages,
    retried: first.stale,
    assembly,
    meter: 'utf8-v1',
    bytes: result ? inputSize(input.query, result.entries) : 0,
    decisions: candidates.map((item, index) => {
      const ranking = final.ranking!
      const rank = ranking.ranked.findIndex((row) => sameChunk(row.item, final.rows[index]!))
      const delivered = result?.entries.find((e) => e.id === item.id)
      return {
        rank: ranking.ranked[rank]?.rank,
        denseRank: ranking.ranked[rank]?.denseRank,
        denseScore: ranking.ranked[rank]?.denseScore,
        fusionRank: ranking.ranked[rank]?.fusionScore === undefined ? undefined : rank + 1,
        fusionScore: ranking.ranked[rank]?.fusionScore,
        score: ranking.ranked[rank]?.score,
        rerankScore: ranking.reranked?.[rank],
        position: index + 1,
        delivered: delivered && result ? result.entries.indexOf(delivered) + 1 : undefined,
        level: !delivered ? 'budget' : delivered === item ? 'full' : 'summary',
      }
    }),
  }
  if (bill) {
    bill.sources = sources
  }
  event?.addFields({
    contextRunId: result?.runId,
    contextPolicy: manifest.segment,
    contextBackend: manifest.backend,
    contextReranker: manifest.reranker,
    contextAssembly: manifest.assembly,
    contextMeter: manifest.meter,
    contextInputBytes: manifest.bytes,
    contextDegraded: degraded,
    contextRetrieval: manifest.retrieval,
    contextStages: stages,
    ...(policy?.traceDecisions && { contextDecisions: manifest.decisions }),
    contextRetried: first.stale,
    contextCompile: result ? 'ok' : 'budget',
  })
  if (!result) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '输入预算不足以容纳问题' })
  }
  const snapshot =
    capture && !degraded && candidates.length
      ? {
          owner: owner(yield* CurrentRequestContext),
          expires: (yield* Clock.currentTimeMillis) + 60_000,
          input: digest(input),
          entries: digest(candidates),
          output: digest([result.entries, result.coverage]),
          keys: final.ranking!.keys.map(
            ({ workspace_id, document_id, revision_id, build_id, attempt, ordinal }) => ({
              workspace_id,
              document_id,
              revision_id,
              build_id,
              attempt,
              ordinal,
            }),
          ),
          manifest,
        }
      : undefined
  return {
    view: result,
    candidates,
    plan,
    manifest,
    snapshot,
    replay: snapshot ? replayOnce(snapshot) : undefined,
  }
})

// 调试仅在当前读者的查询上增加排序信息，不借用管理者身份扩大阅读集合。
export const traceQuery = Effect.fn('context-engine.trace')(function* (input: ContextTraceInput) {
  const authorize = () => withRequest('context:write', () => refreshActor('context:read'))
  yield* authorize()
  const parsed = ContextTraceInputSchema.safeParse(input)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR')
  }
  const { request, replayId, compare } = parsed.data
  if (compare) {
    const minimum = inputSize(request.query, [])
    if (minimum > compare.rightBytes || minimum > request.maxInputTokens!) {
      return yield* appError('UNPROCESSABLE_ENTITY', { reason: '输入预算不足以容纳问题' })
    }
    // 两组共用核权后的候选和排名，只重复本地组装。对比不发放回放票据。
    const { view, manifest, candidates, plan } = yield* resolveWithPlan(request, false, {
      assembly: compare.left,
    })
    const start = performance.now()
    const second = compileContext(
      { ...request, maxInputTokens: compare.rightBytes },
      randomUUID(),
      candidates,
      view.degraded,
      compare.right === 'layered' ? plan : undefined,
    )
    if (!second) {
      return yield* appError('UNPROCESSABLE_ENTITY', { reason: '输入预算不足以容纳问题' })
    }
    const elapsedMs = Math.round(performance.now() - start)
    // 未召回候选时保留检索阶段报告的预算缺口。
    if (!candidates.length) {
      second.coverage = view.coverage
    }
    const comparison: ContextTraceOutput['comparison'] = {
      view: second,
      manifest: {
        ...manifest,
        assembly: compare.right,
        bytes: inputSize(request.query, second.entries),
        stages: manifest.stages.map((stage) =>
          stage.stage === 'compile' ? { ...stage, elapsedMs } : stage,
        ),
        decisions: manifest.decisions.map((decision, index) => {
          const item = candidates[index]!
          const delivered = second.entries.findIndex((entry) => entry.id === item.id)
          return {
            ...decision,
            delivered: delivered < 0 ? undefined : delivered + 1,
            level:
              delivered < 0 ? 'budget' : second.entries[delivered] === item ? 'full' : 'summary',
          }
        }),
      },
    }
    yield* authorize()
    return { view, manifest, comparison, replayed: false, replayId: undefined }
  }
  const state = yield* RedisService
  const principal = owner(yield* CurrentRequestContext)
  const key = (id: string) => 'context:replay:' + digest([principal, id, request])
  if (replayId) {
    const raw = yield* state.getDel(key(replayId))
    if (!raw) {
      return yield* unavailable()
    }
    const snapshot = yield* Effect.try({
      try: () => snapshotSchema.parse(JSON.parse(raw)),
      catch: unavailable,
    })
    const view = yield* replayOnce(snapshot)(request)
    yield* authorize()
    return { view, manifest: snapshot.manifest, replayed: true }
  }
  const { view, manifest, snapshot } = yield* resolveWithPlan(request, true)
  const id = snapshot ? randomUUID() : undefined
  if (id && snapshot) {
    yield* state.set(key(id), JSON.stringify(snapshot), 60)
  }
  yield* authorize()
  return { view, manifest, replayId: id, replayed: false }
})

export function resolve(request: ContextRequest) {
  return resolveWithPlan(request).pipe(Effect.map(({ view }) => view))
}

export const open = Effect.fn('context-engine.open')(function* (input: ContextOpenInput) {
  const parsed = ContextOpenInputSchema.safeParse(input)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR')
  }
  const [workspace_id, document_id, revision_id, build_id, attempt, ordinal, id] =
    yield* Effect.try({
      try: () =>
        reference.parse(JSON.parse(Buffer.from(parsed.data.ref, 'base64url').toString('utf8'))),
      catch: unavailable,
    })
  return yield* readRequest(
    undefined,
    Effect.fnUntraced(function* (repo, scope) {
      const rows = yield* repo.deliver(scope, [
        { workspace_id, document_id, revision_id, build_id, attempt, ordinal },
      ])
      const unit = rows.find((u) => u.id === id)
      if (!unit) {
        return yield* unavailable()
      }
      return entry(unit)
    }),
  )
})

// v2 的引用只负责定位。携带历史时刻也不携带任何授权，打开时再次读取当前受众。
const scopedRef = z.union([
  z.strictObject({ key: reference, when: ContextAsOfSchema }),
  z.strictObject({ key: reference, turn: z.int().min(0).max(15) }),
])
function decodeRef(ref: string) {
  const raw: unknown = JSON.parse(Buffer.from(ref, 'base64url').toString('utf8'))
  const parsed = Array.isArray(raw) ? { key: reference.parse(raw) } : scopedRef.parse(raw)
  const { key } = parsed
  const when = 'when' in parsed ? parsed.when : undefined
  const turn = 'turn' in parsed ? parsed.turn : undefined
  const [workspace_id, document_id, revision_id, build_id, attempt, ordinal, id] = key
  return {
    when,
    turn,
    key: { workspace_id, document_id, revision_id, build_id, attempt, ordinal, id },
  }
}

function portable(item: ContextEntry, when?: ContextAssessmentInput['asOf']): ContextEvidence {
  const first = item.citations[0]!
  const { key } = decodeRef(first.ref)
  const ref = when
    ? Buffer.from(
        JSON.stringify({
          key: JSON.parse(Buffer.from(first.ref, 'base64url').toString('utf8')),
          when,
        }),
      ).toString('base64url')
    : first.ref
  const locations = item.citations.map(({ anchor, source, location }) => ({
    label: location,
    headingPath: anchor.headingPath,
    kind: source?.regions.some((r) => r.kind === 'cells')
      ? ('cells' as const)
      : source?.regions.some((r) => r.kind === 'page')
        ? ('page' as const)
        : ('text' as const),
    range: {
      first: anchor.startLine,
      last: anchor.endLine,
      fromByte: anchor.startOffset,
      toByte: anchor.endOffset,
    },
    ...(source && { source }),
  }))
  return {
    ref,
    documentKey: key.workspace_id + '/' + key.document_id,
    revision: first.revision,
    source: 'document',
    title: first.anchor.headingPath[0] ?? first.location,
    text: item.text,
    locations,
    precision: 'exact',
    reviewRequired: locations.some((l) => l.source?.reviewRequired),
    ...(item.basis.validFrom && { validFrom: item.basis.validFrom }),
    ...(item.basis.validTo && { validTo: item.basis.validTo }),
  }
}

function reopen(row: VerifiedUnit, ref: ReturnType<typeof decodeRef>) {
  const item = portable(entry(row), ref.when)
  return ref.turn === undefined ? item : dialogueWindows(item)?.[ref.turn]
}

type Scope = Effect.Success<ReturnType<typeof authorizeRead>>
function assessmentKey(input: ContextAssessmentInput) {
  return digest([
    input.task,
    input.query,
    input.aspects,
    input.measure,
    input.selection,
    input.asOf,
  ])
}

const snapshotOf = Effect.fnUntraced(function* (
  repo: Repository,
  scope: Scope,
  input: ContextAssessmentInput | { key: string; asOf?: never },
) {
  const { asOf } = input
  if (asOf?.knownAt && Temporal.Instant.compare(asOf.knownAt, repo.at) > 0) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '不能查询未来尚未知晓的信息' })
  }
  const [current] = yield* repo.snapshot(scope, asOf)
  if (!current) {
    return yield* unavailable()
  }
  const frame: AssessmentFrame = {
    subject: scope.subjectId,
    validAt: asOf?.validAt ?? repo.at,
    knownAt: asOf?.knownAt ?? repo.at,
    generation: digest([
      evidenceRules,
      (yield* ContextAssembly)?.statements?.version,
      scope.subjectId,
      scope.authority,
      scope.workspaceId,
      scope.collectionIds,
      scope.roleIds.toSorted(),
      scope.departmentIds.toSorted(),
      'key' in input ? input.key : assessmentKey(input),
      current.stamp,
    ]),
    ...(!asOf && current.recheckAt && { recheckAt: current.recheckAt }),
  }
  return { frame, missing: current.missing }
})

function readerCategory(
  format: ContextFileFormat,
): ContextReaderCatalog['items'][number]['category'] {
  switch (format) {
    case 'txt':
    case 'md':
      return '文本'
    case 'csv':
    case 'xlsx':
      return '表格'
    case 'png':
    case 'jpeg':
      return '图片'
    case 'pdf':
    case 'docx':
      return '文档'
    case 'pptx':
      return '演示文稿'
  }
}

const readerPosition = z.strictObject({
  generation: z.string().length(64),
  after: UuidSchema.optional(),
  next: UuidSchema,
  expires: z.int().positive(),
})

export const readerCatalog = Effect.fn('context-engine.readerCatalog')(function* (
  input: ContextReaderCatalogInput = {},
) {
  const parsed = ContextReaderCatalogInputSchema.safeParse(input)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR')
  }
  const store = yield* Effect.serviceOption(RedisService)
  if (store._tag === 'None' || (yield* ContextBackend)) {
    return yield* unavailable()
  }
  const session = owner(yield* CurrentRequestContext)
  const key = (id: string) => 'context:reader:' + digest([session, id])
  const cursor = parsed.data.cursor ?? randomUUID()
  let position: z.infer<typeof readerPosition> | undefined
  if (parsed.data.cursor) {
    const raw = yield* store.value.get(key(cursor))
    if (!raw) {
      return yield* unavailable()
    }
    position = yield* Effect.try({
      try: () => readerPosition.parse(JSON.parse(raw)),
      catch: unavailable,
    })
    if (position.expires <= (yield* Clock.currentTimeMillis)) {
      return yield* unavailable()
    }
  }
  const request = { key: 'reader-catalog-v1' }
  const { generation, rows } = yield* readRequest(
    undefined,
    Effect.fnUntraced(function* (repo, scope) {
      const { frame, missing } = yield* snapshotOf(repo, scope, request)
      if (missing || (position && position.generation !== frame.generation)) {
        return yield* unavailable()
      }
      const rows = yield* repo.readerPage(scope, position?.after, contextReaderPageSize + 1)
      return { generation: frame.generation, rows }
    }),
    'repeatable read',
  )
  const page = rows.slice(0, contextReaderPageSize)
  const items: ContextReaderCatalog['items'] = []
  for (const row of page) {
    const format = ContextFileFormatSchema.safeParse(row.format ?? 'txt')
    if (!format.success || !row.id || row.ordinal === null || row.title.length > 200) {
      return yield* unavailable()
    }
    items.push({
      title: row.title.replaceAll(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim() || '未命名文档',
      category: readerCategory(format.data),
      ref: encodeRef({ ...row, id: row.id, ordinal: row.ordinal }),
      revision: row.revision_id,
    })
  }
  // 只暂存位置和代次。本页和后续页共用首屏到期时间，复读同页不写入标题或续期。
  const now = yield* Clock.currentTimeMillis
  if (!position) {
    position = { generation, next: randomUUID(), expires: now + 600_000 }
    yield* store.value.set(key(cursor), JSON.stringify(position), 600)
  }
  const { expires } = position
  const nextCursor = rows.length > page.length ? position.next : undefined
  if (nextCursor && now < expires) {
    const after = page.at(-1)!.document_id
    const saved = yield* store.value.getOrSetJson(
      key(nextCursor),
      readerPosition,
      { ttlSeconds: Math.ceil((expires - now) / 1000) },
      Effect.sync(() => ({ generation, after, next: randomUUID(), expires })),
    )
    if (saved?.after !== after || saved.generation !== generation || saved.expires !== expires) {
      return yield* unavailable()
    }
  }
  // 交付前另开读已提交事务，覆盖首次快照及暂存凭据期间的换版、撤权和有效期边界。
  const { frame, missing } = yield* readRequest(undefined, (repo, scope) =>
    snapshotOf(repo, scope, request),
  )
  if (
    missing ||
    frame.generation !== generation ||
    (frame.recheckAt && Temporal.Instant.compare(frame.recheckAt, yield* currentInstant) <= 0) ||
    (yield* Clock.currentTimeMillis) >= expires
  ) {
    return yield* unavailable()
  }
  return { cursor, items, ...(nextCursor && { nextCursor }) }
})

// 仅服务端保存。key 绑定实际检索，review 另绑定任务目标、核对主题和所选原文。
// 业务时间随调用推进，不纳入代次，否则即使没有变更也无法复核同一个当前查询。
const stepStamp = z.strictObject({
  key: z.string().length(64),
  review: z.string().length(64),
  recheckAt: IsoDateTimeSchema.optional(),
})
// 原文绑定、反例或操作规范的判定规则改变时同步换版，旧凭据不得沿用。
const stepGeneration = (stamp: z.infer<typeof stepStamp>, source: string) =>
  digest(['step-review-v5', stamp.key, stamp.review, stamp.recheckAt, source])

export function stepProof(
  input: ContextAssessmentInput,
  result: ContextAssessment,
  review: string,
) {
  const stamp = { key: assessmentKey(input), review, recheckAt: result.recheckAt }
  return { generation: stepGeneration(stamp, result.generation), proof: JSON.stringify(stamp) }
}

/** 只读可见集合和当前发布清单，不读取原文、重跑检索或调用外部系统。 */
export const validateStep = Effect.fn('context-engine.validateStep')(function* (
  input: ReviewProof & { lock: boolean },
) {
  const stamp = yield* Effect.try(() => stepStamp.parse(JSON.parse(input.proof))).pipe(
    Effect.option,
  )
  if (stamp._tag === 'None' || (yield* ContextBackend)) {
    return false
  }
  const check = Effect.fnUntraced(function* (repo: Repository, scope: Scope) {
    const { frame, missing } = yield* snapshotOf(repo, scope, { key: stamp.value.key })
    return (
      !missing &&
      (!stamp.value.recheckAt ||
        Temporal.Instant.compare(stamp.value.recheckAt, yield* currentInstant) > 0) &&
      stepGeneration(stamp.value, frame.generation) === input.generation
    )
  })
  if (!input.lock) {
    return yield* readRequest(undefined, check)
  }
  return yield* withPublicationLock(
    Effect.fnUntraced(function* (workspaceId) {
      const actor = yield* refreshActor('context:read')
      const repo = yield* makeContextRepository(yield* DbService)
      const scope = yield* authorizeRead(repo, actor)
      return scope.workspaceId === workspaceId && (yield* check(repo, scope))
    }),
  )
})

// 只保存本次业务清单的进度。每次续查在新快照内重新读取并核验全部已见原文，不接受客户端累计值。
const scanProgress = z.strictObject({
  generation: z.string().length(64),
  processed: z.int().positive().max(1023),
})
const batchKey = Effect.fnUntraced(function* (input: ContextAssessmentInput, id: string) {
  const ownerKey = owner(yield* CurrentRequestContext)
  return (
    'context:batch:' +
    digest([
      ownerKey,
      id,
      input.task,
      input.query,
      input.collectionIds,
      input.aspects,
      input.measure,
      input.selection,
      input.asOf,
    ])
  )
})
const previousBatch = Effect.fnUntraced(function* (
  input: ContextAssessmentInput,
  frame: AssessmentFrame,
) {
  if (!input.cursor) {
    return 0
  }
  const service = yield* Effect.serviceOption(RedisService)
  if (service._tag === 'None') {
    return yield* unavailable()
  }
  const raw = yield* service.value.get(yield* batchKey(input, input.cursor))
  if (!raw) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '续查凭据已失效，请重新查询' })
  }
  const progress = yield* Effect.try({
    try: () => scanProgress.parse(JSON.parse(raw)),
    catch: unavailable,
  })
  return progress.generation === frame.generation ? progress.processed : undefined
})

const continueScan = Effect.fnUntraced(function* (
  input: ContextAssessmentInput,
  packet: ContextAssessment,
  processed: number,
  deadline: number,
) {
  const inventory = packet.inventory
  if (packet.next !== 'continueBatch') {
    return
  }
  packet.next = 'verify'
  // 若连本批原文都无法装入，续查只会重复同一批，应调整预算或缩小集合。
  if (
    !inventory ||
    !inventory.processed ||
    inventory.processed !== processed ||
    inventory.processed >= inventory.visible ||
    inventory.processed >= 1024 ||
    input.generate ||
    performance.now() >= deadline ||
    packet.gaps.some((gap) => gap !== 'budget' && gap !== 'notExhaustive')
  ) {
    return
  }
  const service = yield* Effect.serviceOption(RedisService)
  if (service._tag === 'None') {
    return
  }
  const id = randomUUID()
  const state = { generation: packet.generation, processed }
  const saved = yield* service.value
    .set(yield* batchKey(input, id), JSON.stringify(state), 600)
    .pipe(Effect.result)
  if (saved._tag === 'Success') {
    packet.continuation = id
    packet.next = 'continueBatch'
  } else {
    packet.meter.fallback = true
    packet.gaps.push('unavailable')
  }
})

const scanOptions = Effect.fnUntraced(function* (input: ContextAssessmentInput, capacity: number) {
  return yield* readRequest(
    input.collectionIds,
    Effect.fnUntraced(function* (repo, scope) {
      const [inventory] = yield* repo.inventory(scope, input.asOf)
      if (!inventory) {
        return yield* unavailable()
      }
      const data = yield* repo.scan(scope, input.asOf, capacity)
      const { frame } = yield* snapshotOf(repo, scope, input)
      return { inventory, rows: data.map(entry), generation: frame.generation }
    }),
    'repeatable read',
  )
})

function optionFor(item: ContextEvidence, plans: ReturnType<typeof planSearch>[]): EvidenceOption {
  const matches: number[] = []
  const literal: number[] = []
  for (const [index, plan] of plans.entries()) {
    const hit = features(plan, { title: item.title, content: item.text })
    if (!hit.exact) {
      continue
    }
    const found = locates(plan, { title: item.title, content: item.text })
    if (found || hit.literal || hit.words.length || hit.pairs.length >= 2) {
      matches.push(index)
      if (found) {
        literal.push(index)
      }
    }
  }
  return { item, matches, literal, follows: links(item.text) }
}

function assessmentWork(input: ContextAssessmentInput): AssessmentWork {
  const { needs, original } = planRetrieval(input.query)
  const parts = needs.map((part) => {
    if (part.query !== original.query || needs.length === 1) {
      return part.query
    }
    // 共同谓词的显式比较只移除其他对象，保留原问题的行为、否定和条件。
    const keep = new Set(part.codes)
    return part.query
      .replace(/(?:--|\/)?[a-zA-Z0-9]+(?:[_.:/-]+[a-zA-Z0-9]+)*/gu, (token) =>
        original.codes.includes(token) && !keep.has(token) ? '' : token,
      )
      .trim()
  })
  const aspects = [...new Set([...parts, ...(input.aspects ?? [])])]
  return {
    runId: randomUUID(),
    aspects: aspects.slice(0, 4),
    trace: [],
    gaps: aspects.length > 4 ? ['partialScope'] : [],
    candidates: 0,
    fallback: false,
  }
}

type Reason = ContextAssessment['trace'][number]['reason']
const builtInOptions = Effect.fnUntraced(function* (
  input: ContextAssessmentInput,
  work: AssessmentWork,
  deadline: number,
  missing: boolean,
  initial: AssessmentFrame,
  bill?: RetrievalBill,
) {
  const global = globalTask(input.task)
  const budget = input.budget
  const capacity = budget?.candidates ?? (global || input.asOf ? 512 : 192)
  const rounds = budget?.rounds ?? 3
  const plans = work.aspects.map((aspect) => planSearch(aspect))
  const options = new Map<string, EvidenceOption>()
  const add = (candidate: ContextEntry, related = false) => {
    if (options.has(candidate.id)) {
      return
    }
    const item = portable(candidate, input.asOf)
    if (item.text.length > 1_048_576 || item.locations.length > 128) {
      work.gaps.push('budget')
      return
    }
    const option = optionFor(item, plans)
    if (related) {
      option.background = true
      option.literal = []
    }
    options.set(candidate.id, option)
  }
  const supplement = Effect.fnUntraced(function* (existing?: ContextEntry[]) {
    const recovery =
      input.task === 'lookup' &&
      !existing &&
      !options.size &&
      !work.statement &&
      !work.gaps.length &&
      work.aspects.length === 1
    if (
      !recovery &&
      input.task !== 'multiHop' &&
      input.task !== 'diagnose' &&
      input.task !== 'resume'
    ) {
      return
    }
    const seed = [...options.values()]
      .filter((o) => !o.item.reviewRequired && o.item.precision === 'exact')
      .map(({ item }) => ({ title: item.title, content: item.text }))
    const plan = planRelated(planSearch(input.query), seed, recovery)
    if (!plan) {
      return
    }
    const start = performance.now()
    const remaining = capacity - work.candidates
    if (start >= deadline || work.trace.length >= rounds || (!existing && remaining <= 0)) {
      work.gaps.push(start >= deadline ? 'time' : 'budget')
      return
    }
    const before = options.size
    work.fallback ||= recovery
    // 短父块可能令相邻块以共同标题或重复编号占满配额。先找跨修订依据，再用同源块补空位。
    const seen = new Set([...options.values()].map((o) => o.item.revision))
    const related = <T extends Passage>(candidates: T[], revision: (item: T) => string) => {
      const { other = [], same = [] } = Object.groupBy(candidates, (row) =>
        seen.has(revision(row)) ? 'same' : 'other',
      )
      return [...rankRelated(plan, other), ...rankRelated(plan, same)].slice(0, 4)
    }
    let examined = 0
    if (existing) {
      // 回溯复用当前批次的历史可见原文，不能在今天的索引中补查历史命中。
      const other = existing
        .filter((it) => !options.has(it.id))
        .map((item) => ({
          item,
          title: item.citations[0]!.anchor.headingPath.join(' '),
          content: item.text,
        }))
      for (const row of related(other, (row) => row.item.citations[0]!.revision)) {
        add(row.item, true)
      }
    } else {
      const rows = yield* readRequest(
        input.collectionIds,
        Effect.fnUntraced(function* (repo, scope) {
          const candidates = yield* repo.shortlist(scope, plan, Math.min(64, remaining), [
            ...options.keys(),
          ])
          examined = candidates.length
          if (performance.now() >= deadline) {
            work.gaps.push('time')
            return []
          }
          const selected = related(candidates, (row) => row.revision_id)
          if (!selected.length) {
            return []
          }
          const units = yield* repo.deliver(scope, selected)
          if (selected.some((key) => !units.some((row) => sameChunk(row, key)))) {
            work.gaps.push('sourceChanged')
            return []
          }
          return units
        }),
      )
      for (const row of rows) {
        add(entry(row), true)
      }
      work.candidates += examined
    }
    work.trace.push({
      reason: 'related',
      candidates: examined,
      added: options.size - before,
      elapsedMs: Math.round(performance.now() - start),
    })
  })
  if (missing) {
    work.gaps.push('unavailable')
  }
  if (deadline <= performance.now()) {
    work.gaps.push('time')
    return []
  }
  if (global || input.asOf) {
    const start = performance.now()
    const previous = yield* previousBatch(input, initial)
    if (previous === undefined) {
      work.gaps.push('sourceChanged')
      return []
    }
    const { inventory, rows, generation } = yield* scanOptions(
      input,
      Math.min(1024, previous + capacity),
    )
    if (generation !== initial.generation) {
      work.gaps.push('sourceChanged')
      return []
    }
    work.candidates = Math.max(0, rows.length - previous)
    if (rows.length < inventory.visible) {
      work.gaps.push('budget')
    }
    if (inventory.incomplete) {
      work.gaps.push('unavailable')
    }
    if (global) {
      for (const item of rows) {
        add(item)
      }
      work.inventory = {
        visible: inventory.visible,
        processed: rows.length,
        complete: !inventory.incomplete && !missing && rows.length === inventory.visible,
      }
    } else {
      const passages = rows.map((item) => ({
        item,
        title: item.citations[0]!.anchor.headingPath.join(' '),
        content: item.text,
      }))
      for (const hit of rankRetrieval(planRetrieval(input.query), passages)) {
        add(hit.item.item)
      }
    }
    work.trace.push({
      reason: 'inventory',
      candidates: work.candidates,
      added: Math.max(0, options.size - previous),
      elapsedMs: Math.round(performance.now() - start),
    })
    yield* supplement(rows)
    return [...options.values()]
  }
  const pending: { reason: Reason; query: string; needId?: string }[] = [
    { reason: 'query', query: input.query },
    ...(input.aspects ?? []).map((query) => ({ reason: 'aspect' as const, query })),
    ...(work.statement?.needs ?? []).flatMap((need) =>
      need.query ? [{ reason: 'aspect' as const, query: need.query, needId: need.id }] : [],
    ),
  ]
  const searched = new Set<string>()
  const required = ({ query, needId }: (typeof pending)[number]) => {
    if (searched.has(query)) {
      return false
    }
    if (!needId || !work.statement) {
      return ![...options.values()].some((o) => o.item.title === query)
    }
    const results = judgeStatements(
      work.statement,
      initial,
      [...options.values()].map(({ item }, n) => ({ item, id: 'E' + (n + 1) })),
    )
    return results?.find((r) => r.needId === needId)?.state !== 'supported'
  }
  while (pending.length && work.trace.length < rounds) {
    const task = pending.shift()!
    const { query, reason } = task
    if (!required(task)) {
      continue
    }
    const started = performance.now()
    const remaining = Math.floor(deadline - started)
    if (remaining < 1 || work.candidates >= capacity) {
      work.gaps.push(remaining < 1 ? 'time' : 'budget')
      break
    }
    searched.add(query)
    const { manifest, candidates } = yield* resolveWithPlan(
      {
        version: 1,
        task: 'lookup',
        collectionIds: input.collectionIds,
        query,
      },
      false,
      {
        resilient: true,
        deadlineMs: remaining,
        // 已知还有独立的待查方面时平分本轮可用名额，未花完的份额留给后续轮次。
        maxCandidates: Math.ceil(
          (capacity - work.candidates) /
            Math.min(
              rounds - work.trace.length,
              1 + pending.filter((p) => p.reason === 'aspect' && !searched.has(p.query)).length,
            ),
        ),
        bill: reason === 'query' ? bill : undefined,
        lexicalOnly: !!bill && reason !== 'query',
      },
    )
    work.fallback ||= !!manifest.retrieval?.fallback
    const spent = manifest.retrieval?.candidates ?? candidates.length
    work.candidates += spent
    if (
      !candidates.length &&
      manifest.stages.some((s) => s.status === 'budget' || s.status === 'changed')
    ) {
      work.gaps.push(
        manifest.stages.some((s) => s.status === 'changed') ? 'sourceChanged' : 'budget',
      )
    }
    const before = options.size
    for (const item of candidates) {
      add(item)
    }
    const added = options.size - before
    work.trace.push({
      reason,
      candidates: spent,
      added,
      elapsedMs: Math.round(performance.now() - started),
    })
    if (!added) {
      continue
    }
    for (const candidate of [...options.values()].slice(before, before + 4)) {
      if (candidate.matches.length || reason === 'reference') {
        for (const title of candidate.follows ?? []) {
          if (!searched.has(title) && !pending.some((p) => p.query === title)) {
            pending.push({ query: title, reason: 'reference' })
          }
        }
      }
    }
    if (
      reason === 'query' &&
      (input.task === 'explainExport' || /例外|可否|能否|豁免|除外/u.test(query))
    ) {
      const topic = plans[0]!
      const base = topic.codes.length ? topic.codes : topic.words.slice(0, 2)
      if (base.length) {
        pending.push({
          reason: 'exceptions',
          query: [...base, '例外', '豁免', '禁止'].join(' ').slice(0, 4096),
        })
      }
    }
  }
  if (pending.some(required)) {
    work.gaps.push('budget')
  }
  yield* supplement()
  const found = [...options.values()]
  if (
    (input.task === 'lookup' || input.task === 'multiHop') &&
    !work.statement &&
    plans.length === 1 &&
    !plans[0]!.codes.length &&
    englishQuestion(input.query)
  ) {
    return focusDialogue(input.query, found, (item) => optionFor(item, plans).matches)
  }
  return found
})

const checkDelivery = Effect.fnUntraced(function* (
  input: ContextAssessmentInput,
  packet: ContextAssessment,
) {
  const refs = packet.evidence.map(({ item }) => decodeRef(item.ref))
  // 同一原块的多个轮次共用一次完整键复读，每个交付片段仍独立核对。
  const unique = new Map<string, number>()
  const keys: (ChunkKey & { id: string })[] = []
  const positions = refs.map(({ key }) => {
    const identity = JSON.stringify(key)
    const index = unique.get(identity)
    if (index !== undefined) {
      return index
    }
    unique.set(identity, keys.length)
    return keys.push(key) - 1
  })
  return yield* readRequest(
    input.collectionIds,
    Effect.fnUntraced(function* (repo, scope) {
      const rows = keys.length ? yield* repo.verify(scope, input.asOf, keys) : []
      const [inventory] = packet.inventory ? yield* repo.inventory(scope, input.asOf) : []
      // 交付时使用读已提交。若身份锁等待前就固定快照，会漏掉等待期间已提交的撤销。
      // 以最后一条语句重新核对含发布、策略序号的清单，拒绝部分复读和中途换版。
      const { frame } = yield* snapshotOf(repo, scope, input)
      const sameInventory =
        !packet.inventory ||
        (inventory?.visible === packet.inventory.visible &&
          (!packet.inventory.complete ||
            (!inventory.incomplete && keys.length === inventory.visible)))
      const liveUntil = frame.recheckAt
      const parents = rows.map((row) => portable(entry(row), input.asOf))
      const windows = new Map<number, ContextEvidence[]>()
      const current =
        sameInventory &&
        (!liveUntil || Temporal.Instant.compare(liveUntil, yield* currentInstant) > 0) &&
        frame.generation === packet.generation &&
        rows.length === keys.length &&
        refs.every(({ turn }, index) => {
          const pos = positions[index]!
          const parent = parents[pos]!
          if (turn !== undefined && !windows.has(pos)) {
            windows.set(pos, dialogueWindows(parent) ?? [])
          }
          const item = turn === undefined ? parent : windows.get(pos)?.[turn]
          return item !== undefined && digest(item) === digest(packet.evidence[index]!.item)
        })
      return { frame, current, egress: current && !!rows.length && rows.every((r) => r.egress) }
    }),
  )
})

function expirePacket(
  input: ContextAssessmentInput,
  work: AssessmentWork,
  packet: ContextAssessment,
  frame: AssessmentFrame,
) {
  const result = assembleAssessment(
    input,
    frame,
    { ...work, gaps: ['sourceChanged'], inventory: undefined },
    [],
  )
  result.meter = { ...packet.meter, fallback: true }
  return result
}

const generateSelected = Effect.fnUntraced(function* (
  input: ContextAssessmentInput,
  work: AssessmentWork,
  packet: ContextAssessment,
  deadline: number,
) {
  const provider = yield* ContextModels
  const generate = provider?.generate
  const fallback = (gap: ContextAssessment['gaps'][number]) => {
    packet.meter.fallback = true
    if (!packet.gaps.includes(gap)) {
      packet.gaps.push(gap)
    }
    return packet
  }
  if (
    !generate ||
    !authorizedExtraction(provider) ||
    packet.blocked ||
    packet.extracts.length !== packet.evidence.length ||
    !packet.extracts.length
  ) {
    return fallback('externalDisabled')
  }
  const allowed = BigDecimal.scale(
    BigDecimal.fromStringUnsafe(input.budget?.maxCostCny ?? '0'),
    8,
  ).value
  if (packet.meter.outstandingCny) {
    return fallback('unavailable')
  }
  let spent = usageTotal(packet.meter.calls)
  let usedTokens = packet.meter.calls.reduce((sum, c) => sum + c.input + c.output, 0)
  const maximum = maximumCharge('generate', 1)
  const limit = input.budget?.maxTokens ?? 131072
  const unknown = () => {
    packet.meter.outstandingCny = money(maximum)
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const repair = attempt === 1
    const prompt = modelInput(input, packet.evidence, repair)
    const inputBytes = Buffer.byteLength(prompt)
    // 生成使用固定远端协议，不能用替换的低估分词器释放预算。另预留消息包装空间。
    if (
      allowed - spent < maximum ||
      inputBytes > Math.min(input.budget?.maxBytes ?? 65536, 131072) ||
      usedTokens + inputBytes + 128 + packet.meter.reservedTokens > limit
    ) {
      return fallback('budget')
    }
    const record = (usage: CallUsage) => {
      if (!verifiedExtractionUsage(usage)) {
        unknown()
        return false
      }
      packet.meter.calls.push({ ...usage, inputBytes, repair })
      spent += charge('generate', usage)
      usedTokens += usage.input + usage.output
      packet.meter.costCny = money(spent)
      return true
    }
    const check = yield* checkDelivery(input, packet).pipe(
      Effect.mapError((error) => modelDispatch(error, input.generate, !!work.modelDispatched)),
    )
    if (!check.current) {
      return expirePacket(input, work, packet, check.frame)
    }
    if (!check.egress) {
      return fallback('externalDisabled')
    }
    const remaining = Math.floor(deadline - performance.now())
    if (remaining < 1) {
      return fallback('time')
    }
    const response = yield* Effect.tryPromise({
      try: (signal) => {
        work.modelDispatched = true
        return generate(prompt, signal)
      },
      catch: (error) => (error instanceof ModelCallError ? error : ('unavailable' as const)),
    }).pipe(
      Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.fail('time' as const) }),
      Effect.result,
    )
    if (response._tag === 'Failure') {
      const failure = response.failure
      if (failure instanceof ModelCallError) {
        if (failure.usage) {
          record(failure.usage)
          return fallback('invalidAnswer')
        }
        if (failure.outstandingCny !== '0') {
          unknown()
        }
        return fallback('unavailable')
      }
      unknown()
      return fallback(failure)
    }
    if (!record(response.success.usage)) {
      return fallback('invalidAnswer')
    }
    if (
      spent > allowed ||
      usedTokens + (input.budget?.historyTokens ?? 0) + (input.budget?.toolTokens ?? 0) > limit
    ) {
      return fallback('budget')
    }
    const extracts = verifyExtracts(response.success.value, packet.evidence)
    if (extracts) {
      packet.extracts = extracts
      return packet
    }
  }
  return fallback('invalidAnswer')
})

// 独立适配器接收最小身份。调用期间不占用数据库事务，失败不会静默切换到另一个知识库。
function outside<T>(deadline: number, call: (signal: AbortSignal) => Promise<T>) {
  const remaining = Math.floor(deadline - performance.now())
  if (remaining < 1) {
    return Effect.fail(unavailable())
  }
  return Effect.tryPromise({ try: call, catch: unavailable }).pipe(
    Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.fail(unavailable()) }),
  )
}

const sourceId = z.string().trim().min(1).max(128)
const independentRef = z.strictObject({
  id: sourceId,
  ref: z.string().min(1).max(4096),
  revision: z.string().min(1).max(256),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  when: ContextAsOfSchema.optional(),
})
function sourceRef(id: string, item: ContextEvidence, when?: ContextAssessmentInput['asOf']) {
  const identity = { id, ref: item.ref, revision: item.revision, digest: digest(item), when }
  return 'external.' + Buffer.from(JSON.stringify(identity)).toString('base64url')
}

const externalSnapshot = Effect.fnUntraced(function* (
  backend: IndependentContext,
  input: ContextAssessmentInput,
  deadline: number,
) {
  if (!sourceId.safeParse(backend.id).success || backend.id.trim() !== backend.id) {
    return yield* unavailable()
  }
  const reader = yield* freshReader()
  const now = (yield* currentInstant).toString()
  if (input.asOf?.knownAt && Temporal.Instant.compare(input.asOf.knownAt, now) > 0) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '不能查询未来尚未知晓的信息' })
  }
  const stamp = yield* outside(deadline, (signal) => backend.snapshot(reader, input, signal))
  if (digest(reader) !== digest(yield* freshReader())) {
    return yield* unavailable()
  }
  const parsed = z
    .strictObject({
      generation: z.string().min(1).max(256),
      recheckAt: IsoDateTimeSchema.optional(),
      inventory: z
        .strictObject({
          visible: z.int().nonnegative(),
          digest: z.string().regex(/^[a-f0-9]{64}$/u),
        })
        .optional(),
    })
    .safeParse(stamp)
  if (!parsed.success) {
    return yield* unavailable()
  }
  const { inventory, generation, recheckAt } = parsed.data
  const frame: AssessmentFrame = {
    subject: reader.userId,
    validAt: input.asOf?.validAt ?? now,
    knownAt: input.asOf?.knownAt ?? now,
    recheckAt,
    generation: digest([
      evidenceRules,
      backend.kind === 'source' ? (yield* ContextAssembly)?.statements?.version : null,
      backend.id,
      backend.kind,
      backend.kind === 'engine' ? backend.rules : null,
      owner(yield* CurrentRequestContext),
      reader,
      input.collectionIds,
      input.asOf,
      input.task,
      input.query,
      input.aspects,
      input.measure,
      input.selection,
      generation,
      inventory,
    ]),
  }
  const { validAt, knownAt } = frame
  const window: ExternalWindow = { generation, validAt, knownAt, binding: digest([frame, input]) }
  return { reader, frame, window, inventory }
})

const readIndependent = Effect.fnUntraced(function* (
  backend: IndependentContext,
  refs: readonly string[],
  deadline: number,
  asOf?: ContextAssessmentInput['asOf'],
  window?: ExternalWindow,
) {
  const reader = yield* freshReader()
  const now = (yield* currentInstant).toString()
  if (asOf?.knownAt && Temporal.Instant.compare(asOf.knownAt, now) > 0) {
    return yield* unavailable()
  }
  const binding = digest([backend.id, reader, refs, asOf, window])
  const response = yield* outside(deadline, (signal) =>
    backend.read(reader, refs, signal, { binding, asOf, window }),
  )
  if (!withinResponseLimit(response, 4_194_304)) {
    return yield* unavailable()
  }
  const parsed = z
    .strictObject({
      binding: z.literal(binding),
      items: z.array(ContextEvidenceSchema).length(refs.length),
    })
    .safeParse(response)
  const current = yield* freshReader()
  const at = asOf?.validAt ?? (yield* currentInstant).toString()
  if (
    !parsed.success ||
    digest(reader) !== digest(current) ||
    parsed.data.items.some(
      (item, index) =>
        item.ref !== refs[index] ||
        (item.validFrom && Temporal.Instant.compare(item.validFrom, at) > 0) ||
        (item.validTo && Temporal.Instant.compare(item.validTo, at) <= 0),
    )
  ) {
    return yield* unavailable()
  }
  return parsed.data.items
})

// 元数据、区域和结构化明细不进入模型，必须独立限制序列化后的交付尺寸。
function withinResponseLimit(value: unknown, bytes: number) {
  try {
    return Buffer.byteLength(JSON.stringify(value)) <= bytes
  } catch {
    return false
  }
}

function matchesInventory(refs: readonly string[], inventory: { visible: number; digest: string }) {
  return refs.length === inventory.visible && digest(refs.toSorted()) === inventory.digest
}

// 独立引擎负责需求推理，宿主核对预算、原生版本和清单。确定性统计必须用本轮原文重新计算。
function verifyIndependent(
  input: ContextAssessmentInput,
  packet: ContextAssessment,
  capacity: number,
  inventory?: { visible: number; digest: string },
) {
  const delivered = packet.evidence
  const bytes = Buffer.byteLength(modelInput(input, delivered))
  const reserved =
    (input.budget?.outputTokens ?? 0) +
    (input.budget?.historyTokens ?? 0) +
    (input.budget?.toolTokens ?? 0)
  const global = globalTask(input.task)
  if (
    !withinResponseLimit(delivered, 4_194_304) ||
    packet.task !== input.task ||
    packet.meter.candidates > capacity ||
    packet.meter.candidates < delivered.length ||
    packet.meter.rounds > (input.budget?.rounds ?? 3) ||
    packet.meter.calls.length ||
    packet.meter.costCny !== '0' ||
    (packet.meter.outstandingCny !== undefined && packet.meter.outstandingCny !== '0') ||
    bytes > (input.budget?.maxBytes ?? 65536) ||
    bytes + reserved > (input.budget?.maxTokens ?? 131072) ||
    (packet.inventory &&
      (!global ||
        !inventory ||
        packet.inventory.visible !== inventory.visible ||
        (packet.inventory.complete &&
          !matchesInventory(
            delivered.map(({ item }) => item.ref),
            inventory,
          )))) ||
    (packet.status === 'evidence' &&
      ((global && !packet.inventory?.complete) ||
        packet.decisions.some((d) => !['supported', 'refuted'].includes(d.state)) ||
        delivered.some(({ item }) => item.reviewRequired || item.precision !== 'exact') ||
        packet.gaps.length > 0))
  ) {
    return undefined
  }
  if (
    packet.calculation &&
    (!input.measure ||
      !isDeepStrictEqual(calculateRows(delivered, input.measure), packet.calculation))
  ) {
    return undefined
  }
  if (
    packet.enumeration &&
    (!input.selection ||
      !isDeepStrictEqual(enumerateRows(delivered, input.selection), packet.enumeration))
  ) {
    return undefined
  }
  return {
    ...packet.meter,
    bytes,
    inputTokens: bytes,
    reservedTokens: reserved,
    tokenizer: 'upperBound' as const,
  }
}

const fromIndependent = Effect.fnUntraced(function* (
  backend: IndependentContext,
  request: ContextAssessmentInput,
  work: AssessmentWork,
  deadline: number,
) {
  // 提供方不继承调用者对其他模型、目标或用途的外发许可。
  const input = {
    ...request,
    generate: false,
    cloudRetrieval: undefined,
    previousGeneration: undefined,
  }
  const { reader, frame, window, inventory } = yield* externalSnapshot(backend, input, deadline)
  const start = performance.now()
  const capacity = input.budget?.candidates ?? 192
  const policy = yield* ContextAssembly
  let packet: ContextAssessment
  if (request.previousGeneration && request.previousGeneration !== frame.generation) {
    return assembleAssessment(input, frame, { ...work, gaps: ['sourceChanged'] }, [])
  }
  if (backend.kind === 'engine') {
    const response = yield* outside(deadline, (signal) =>
      backend.assess(reader, input, signal, window),
    )
    if (!withinResponseLimit(response, 8_388_608)) {
      return yield* unavailable()
    }
    const checked = z
      .strictObject({ binding: z.literal(window.binding), packet: ContextAssessmentSchema })
      .safeParse(response)
    if (!checked.success) {
      return yield* unavailable()
    }
    const result = checked.data.packet
    const meter = verifyIndependent(input, result, capacity, inventory)
    if (
      !meter ||
      result.generation !== window.generation ||
      result.rules !== backend.rules ||
      result.validAt !== frame.validAt ||
      result.knownAt !== frame.knownAt ||
      result.recheckAt !== frame.recheckAt
    ) {
      return yield* unavailable()
    }
    packet = { ...result, runId: work.runId, generation: frame.generation, meter }
    if (input.task === 'explainExport' || input.task === 'resume') {
      packet.blocked = true
      if (packet.status === 'evidence') {
        packet.status = 'partial'
      }
      packet.next = 'readBusinessState'
      if (!packet.gaps.includes('notChecked')) {
        packet.gaps.push('notChecked')
      }
    }
  } else {
    const response = yield* outside(deadline, (signal) =>
      backend.search(reader, input, signal, window),
    )
    const result = z
      .strictObject({
        binding: z.literal(window.binding),
        refs: z.array(z.string().min(1).max(4096)).max(capacity),
      })
      .safeParse(response)
    if (!result.success || new Set(result.data.refs).size !== result.data.refs.length) {
      return yield* unavailable()
    }
    const { refs } = result.data
    const items = refs.length
      ? yield* readIndependent(backend, refs, deadline, input.asOf, window)
      : []
    const plans = work.aspects.map((aspect) => planSearch(aspect))
    work.candidates = refs.length
    work.trace.push({
      reason: 'adapter',
      candidates: refs.length,
      added: items.length,
      elapsedMs: Math.round(performance.now() - start),
    })
    if (globalTask(input.task) && inventory) {
      if (
        inventory.visible < refs.length ||
        (inventory.visible === refs.length && !matchesInventory(refs, inventory))
      ) {
        return yield* unavailable()
      }
      work.inventory = {
        visible: inventory.visible,
        processed: items.length,
        complete: items.length === inventory.visible,
      }
    }
    packet = assembleAssessment(
      input,
      frame,
      work,
      items.map((item) => optionFor(item, plans)),
      policy,
    )
  }
  if (request.generate || request.cloudRetrieval) {
    packet.gaps.push('externalDisabled')
    packet.meter.fallback = true
  }
  const refs = packet.evidence.map((e) => e.item.ref)
  const actual = refs.length
    ? yield* readIndependent(backend, refs, deadline, input.asOf, window)
    : []
  const current = yield* externalSnapshot(backend, input, deadline)
  const finish = yield* currentInstant
  if (
    current.frame.generation !== frame.generation ||
    actual.some((item, n) => digest(item) !== digest(packet.evidence[n]!.item)) ||
    [
      frame.recheckAt,
      current.frame.recheckAt,
      ...(!input.asOf ? actual.map((item) => item.validTo) : []),
    ].some((end) => end && Temporal.Instant.compare(end, finish) <= 0)
  ) {
    return expirePacket(request, work, packet, current.frame)
  }
  packet.evidence = packet.evidence.map(({ item, ...rest }) => ({
    ...rest,
    item: { ...item, ref: sourceRef(backend.id, item, input.asOf) },
  }))
  if (!withinResponseLimit(packet.evidence, 4_194_304)) {
    return yield* unavailable()
  }
  return packet
})

// 发生模型调用后撤权，仍按原授权错误拒绝交付。计费提示只携带是否发起，不附原件、问题或结果。
function modelDispatch(error: AppError, requested: boolean | undefined, sent: boolean) {
  if (!requested || error.status !== 403) {
    return error
  }
  return new AppError({
    code: error.code,
    status: error.status,
    message: error.message,
    params: { ...error.params, modelDispatched: sent },
    stepUp: error.stepUp,
    issues: error.issues,
    retryable: error.retryable,
    why: error.why,
    fix: error.fix,
    cause: error.cause,
  })
}

export const assess = Effect.fn('context-engine.assess')(function* (
  request: ContextAssessmentInput,
) {
  const parsed = ContextAssessmentInputSchema.safeParse(request)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR')
  }
  const input = parsed.data
  const started = performance.now()
  const deadline = started + (input.budget?.deadlineMs ?? 15_000)
  const work = assessmentWork(input)
  const backend = yield* ContextBackend
  const policy = yield* ContextAssembly
  if (backend?.kind !== 'engine') {
    const program = prepareStatements(input, policy?.statements)
    if (program === null) {
      work.gaps.push('unavailable')
      work.fallback = true
    } else {
      work.statement = program
    }
  }
  let packet: ContextAssessment
  if (backend) {
    if (input.cursor) {
      return yield* unavailable()
    }
    packet = yield* fromIndependent(backend, input, work, deadline)
    if (packet.next === 'continueBatch') {
      packet.next = 'verify'
      delete packet.continuation
    }
  } else {
    const bill: RetrievalBill | undefined = input.cloudRetrieval
      ? { work, input, calls: [], outstanding: 0n }
      : undefined
    const requested = !!bill || input.generate
    const { frame, missing } = yield* readRequest(input.collectionIds, (repo, scope) =>
      snapshotOf(repo, scope, input),
    ).pipe(Effect.mapError((error) => modelDispatch(error, requested, false)))
    const options = yield* builtInOptions(input, work, deadline, missing, frame, bill).pipe(
      Effect.mapError((error) => modelDispatch(error, requested, !!work.modelDispatched)),
    )
    if (performance.now() >= deadline) {
      work.gaps.push('time')
    }
    if (bill) {
      work.retrievalTokens = bill.calls.reduce((sum, call) => sum + call.input + call.output, 0)
    }
    packet = assembleAssessment(input, frame, work, options, policy)
    if (bill) {
      if (bill.sources) {
        packet.meter.sources = bill.sources
      }
      packet.meter.calls = bill.calls
      packet.meter.costCny = money(usageTotal(bill.calls))
      if (bill.outstanding) {
        packet.meter.outstandingCny = money(bill.outstanding)
      }
      if (bill.gap) {
        packet.meter.fallback = true
        if (!packet.gaps.includes(bill.gap)) {
          packet.gaps.push(bill.gap)
        }
      }
    }
    if (packet.status === 'stale') {
      packet = expirePacket(input, work, packet, frame)
    }
    yield* continueScan(input, packet, work.inventory?.processed ?? 0, deadline)
    if (input.generate) {
      packet = yield* generateSelected(input, work, packet, deadline)
    }
    const sent = !!work.modelDispatched
    const check = yield* checkDelivery(input, packet).pipe(
      Effect.mapError((error) => modelDispatch(error, requested, sent)),
    )
    if (!check.current) {
      packet = expirePacket(input, work, packet, check.frame)
    }
  }
  const finished = performance.now()
  if (finished >= deadline && packet.status !== 'stale') {
    packet.gaps = [...new Set<ContextAssessment['gaps'][number]>([...packet.gaps, 'time'])]
    packet.status = packet.evidence.length ? 'partial' : 'unknown'
    packet.blocked = true
    packet.next = 'retry'
    packet.meter.fallback = true
    delete packet.continuation
    delete packet.calculation
    delete packet.enumeration
    for (const decision of packet.decisions) {
      if (['inventory', 'calculation', 'enumeration'].includes(decision.needId)) {
        decision.blocked = true
        decision.state = 'partial'
        decision.missing = [decision.needId]
      }
    }
    if (packet.inventory) {
      packet.inventory.complete = false
    }
  }
  packet.meter.elapsedMs = Math.round(finished - started)
  const checked = ContextAssessmentSchema.safeParse(packet)
  if (!checked.success) {
    return yield* unavailable()
  }
  const event = yield* CurrentWideEvent
  event?.addFields({
    contextRunId: packet.runId,
    contextTask: input.task,
    contextStatus: packet.status,
    contextGaps: packet.gaps,
    contextInputBytes: packet.meter.bytes,
    contextCalls: packet.meter.calls,
    contextCostCny: packet.meter.costCny,
    contextOutstandingCny: packet.meter.outstandingCny,
    contextRounds: packet.meter.rounds,
    contextLatencyMs: packet.meter.elapsedMs,
  })
  return checked.data
})

export const readEvidence = Effect.fn('context-engine.readEvidence')(function* (
  request: ContextEvidenceOpen,
) {
  const parsed = ContextEvidenceOpenSchema.safeParse(request)
  if (!parsed.success) {
    return yield* appError('VALIDATION_ERROR')
  }
  const backend = yield* ContextBackend
  if (backend) {
    const { ref } = parsed.data
    if (!ref.startsWith('external.')) {
      return yield* unavailable()
    }
    const source = yield* Effect.try({
      try: () =>
        independentRef.parse(
          JSON.parse(Buffer.from(ref.slice('external.'.length), 'base64url').toString('utf8')),
        ),
      catch: unavailable,
    })
    if (source.id !== backend.id) {
      return yield* unavailable()
    }
    const [item] = yield* readIndependent(
      backend,
      [source.ref],
      performance.now() + 15000,
      source.when,
    )
    if (!item || source.revision !== item.revision || source.digest !== digest(item)) {
      return yield* unavailable()
    }
    return { ...item, ref }
  }
  const ref = yield* Effect.try({
    try: () => decodeRef(parsed.data.ref),
    catch: unavailable,
  })
  return yield* readRequest(
    undefined,
    Effect.fnUntraced(function* (repo, scope) {
      const [row] = yield* repo.verify(scope, ref.when, [ref.key])
      const item = row && reopen(row, ref)
      if (!item) {
        return yield* unavailable()
      }
      return item
    }),
  )
})

export const ContextEngine = { resolve, open, assess, readEvidence }
