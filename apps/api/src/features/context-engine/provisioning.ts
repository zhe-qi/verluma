import { hash } from 'node:crypto'

import { Cause, Effect, Exit, Stream } from 'effect'

import { fileBuild, fileSections, fileSplitterVersion } from '#infra/context-engine/chunking'
import {
  authorizedRetrieval,
  ModelCallError,
  verifiedRetrievalUsage,
} from '#infra/context-engine/models'
import { encodeVectors } from '#infra/context-engine/vector-space'
import { isRetryableTaskFailure } from '#infra/hatchet.layer'
import { postingTerms } from '#shared/context-engine/postings'
import { appError, isAppErrorLike } from '#shared/errors'
import { withJobClaim, type RunAttempt } from '#shared/job-attempt'
import { requireReturningRow } from '#shared/sql-filters'

import { asWorker, withBuildAccess, ContextDatabase, ContextModels } from './ports.ts'
import { type Build, type BuildKey, type Stage, workerRepo } from './queries.ts'
import { makeContextRepository, type ContextSpan } from './repo.ts'

/** 旧构建和整篇回退共用的单元。换行符归前一行，末尾不补空行。 */
export function planDocument(title: string, body: string) {
  let endLine = 1
  for (let i = 0; i < body.length - 1; i++) {
    if (body[i] === '\n') {
      endLine++
    }
  }
  const anchor: ContextSpan = {
    start_offset: 0,
    end_offset: Buffer.byteLength(body),
    start_line: 1,
    end_line: endLine,
  }
  return {
    configSha256: hash('sha256', JSON.stringify([title, body])),
    parseSha256: hash('sha256', body),
    unit: { anchor, exceptions: [], heading_path: [title] },
    chunk: { ordinal: 0, anchor, content: body },
  }
}

// 按同级 Markdown 标题切开。无明确结构、全局前言、未关闭的代码块或过多片段保留整篇。
// 不把独立的例外、附注和限制标题从上一个条款拆出去。
export function sections(title: string, body: string) {
  const whole = planDocument(title, body)
  const headings: { line: number; start: number; depth: number; label: string }[] = []
  const lines = body.split('\n')
  let fence = ''
  let start = 0
  for (const [line, text] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(text)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && text.trim() === marker) {
        fence = ''
      }
    } else if (marker) {
      fence = marker
    } else {
      const match = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/u.exec(text)
      if (match && match[2]!.trim()) {
        headings.push({ line, start, depth: match[1]!.length, label: match[2]!.trim() })
      }
    }
    start += text.length + 1
  }
  const root = headings[0]
  if (fence || !root || body.slice(0, root.start).trim()) {
    return [whole]
  }
  const hasParent = headings.length > 1 && headings.slice(1).every((h) => h.depth > root.depth)
  const first = headings[hasParent ? 1 : 0]!
  if (
    (hasParent &&
      lines
        .slice(root.line + 1, first.line)
        .join('')
        .trim()) ||
    headings.slice(hasParent ? 1 : 0).some((h) => h.depth < first.depth)
  ) {
    return [whole]
  }
  const parts = headings.filter(
    (h) =>
      h.depth === first.depth &&
      (h === first ||
        !/^[一二三四五六七八九十0-9.、 ]*(?:例外|限制|除外|补充|注意|前提|条件|附注|特殊|豁免|禁止|范围|须知|但书)/u.test(
          h.label,
        )),
  )
  if (parts.length < 2 || parts.length > 64) {
    return [whole]
  }
  let offset = 0
  return parts.map((part, ordinal) => {
    const next = parts[ordinal + 1]
    const content = body.slice(ordinal ? part.start : 0, next?.start)
    const anchor: ContextSpan = {
      start_offset: offset,
      end_offset: offset + Buffer.byteLength(content),
      start_line: ordinal ? part.line + 1 : 1,
      end_line: next?.line ?? whole.chunk.anchor.end_line,
    }
    offset = anchor.end_offset
    const heading_path = [...new Set([title, ...(hasParent ? [root.label] : []), part.label])]
    return {
      ...whole,
      unit: { anchor, exceptions: [], heading_path },
      chunk: { ordinal, anchor, content },
    }
  })
}

/** 从切分计划编码预期记录，整数采用网络字节序。数据库独立计算实际回执。 */
type Indexed = Pick<ReturnType<typeof planDocument>, 'chunk'>

function expectedIndex(plan: Indexed, unitId: string) {
  const { ordinal, anchor } = plan.chunk
  const content = Buffer.alloc(52)
  content.writeInt32BE(ordinal, 0)
  content.writeInt32BE(anchor.start_offset, 4)
  content.writeInt32BE(anchor.end_offset, 8)
  content.writeInt32BE(anchor.start_line, 12)
  content.writeInt32BE(anchor.end_line, 16)
  content.write(hash('sha256', plan.chunk.content), 20, 'hex')
  const mapping = Buffer.alloc(20)
  mapping.writeInt32BE(ordinal, 0)
  mapping.write(unitId.replaceAll('-', ''), 4, 'hex')
  return { content, mapping }
}

export function indexReceipt(parts: readonly Indexed[], ids: string[]) {
  const rows = parts.map((part, i) => expectedIndex(part, ids[i]!))
  return {
    chunkCount: rows.length,
    contentSha256: hash('sha256', Buffer.concat(rows.map((r) => r.content))),
    mappingCount: rows.length,
    mappingSha256: hash('sha256', Buffer.concat(rows.map((r) => r.mapping))),
  }
}

const loadBuild = Effect.fnUntraced(function* (key: BuildKey) {
  const build = yield* asWorker('worker', (db) => workerRepo(db).build(key))
  if (!build) {
    return yield* appError('NOT_FOUND', { resource: '上下文构建' })
  }
  return build
})

const readPlan = Effect.fnUntraced(function* (b: Build) {
  const version = b.splitter_version
  if (
    version !== fileSplitterVersion &&
    version !== 'structure-v3' &&
    (b.parser_version !== 'text-v1' || !['document-v1', 'section-v1'].includes(b.splitter_version))
  ) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason:
        b.splitter_version === 'structure-v1' || b.splitter_version === 'structure-v2'
          ? '旧版文件切分已停用，请用新的请求键重建原修订'
          : '不支持此解析或切分版本',
    })
  }
  const source = yield* withBuildAccess(
    b.actor_id,
    b.workspace_id,
    b.document_id,
    asWorker('worker', (db) => workerRepo(db).source(b)),
  )
  if (!source) {
    return yield* appError('NOT_FOUND', { resource: '有效文档修订' })
  }
  const { title, body, source_map: map, source_sha256: original } = source
  if (version === fileSplitterVersion || version === 'structure-v3') {
    if (!map || !original) {
      return yield* appError('UNPROCESSABLE_ENTITY', { reason: '文件构建缺少原件摘要或定位' })
    }
    const verified = yield* Effect.try({
      try: () => fileBuild(title, body, map, original, version),
      catch: () => appError('UNPROCESSABLE_ENTITY', { reason: '文件构建的原件或定位无效' }),
    })
    if (
      verified.parserVersion !== b.parser_version ||
      verified.configSha256 !== b.config_sha256 ||
      verified.parseSha256 !== source.content_sha256
    ) {
      return yield* appError('UNPROCESSABLE_ENTITY', { reason: '构建指纹与文件修订不一致' })
    }
    const parts = yield* Effect.try({
      try: () => fileSections(title, body, map, version),
      catch: () =>
        appError('UNPROCESSABLE_ENTITY', {
          reason: '文件布局无效、缺少复核标记或片段数量超限，请核对后重新提交原件',
        }),
    })
    return { parseSha256: verified.parseSha256, parts }
  }
  if (map || original) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '文件修订不能沿用旧版文本构建' })
  }
  const plan = planDocument(source.title, source.body)
  if (plan.configSha256 !== b.config_sha256 || plan.parseSha256 !== source.content_sha256) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '构建指纹与文档修订不一致' })
  }
  return {
    parseSha256: plan.parseSha256,
    parts: b.splitter_version === 'section-v1' ? sections(source.title, source.body) : [plan],
  }
})

const completedAttempt = Effect.fnUntraced(function* (b: Build, stage: Stage, previous?: number) {
  const row = yield* asWorker('worker', (db) => workerRepo(db).stage(b, stage))
  if (!row) {
    return yield* appError('NOT_FOUND', { resource: '上下文构建阶段' })
  }
  switch (row.status) {
    case 'done':
      return row.attempt
    case 'failed':
      return yield* appError('UNPROCESSABLE_ENTITY', {
        reason: '构建阶段已失败，需要重新发起构建',
      })
    case 'pending':
    case 'retryable':
    case 'running':
      return yield* appError(
        'OPTIMISTIC_LOCK_CONFLICT',
        { resource: '上下文构建阶段' },
        {
          why:
            previous !== undefined && row.attempt !== previous
              ? '尝试已被接替'
              : '阶段尚未完成或租约已过期',
        },
      )
  }
})

function runStage<E, R>(
  b: Build,
  stage: Stage,
  lastAttempt: boolean,
  work: (attempt: number) => Effect.Effect<void, E, R>,
) {
  return withJobClaim(
    asWorker('worker', (db) => workerRepo(db).claim(b, stage)),
    Effect.fnUntraced(function* (claim: { attempt: number } | undefined, run: RunAttempt) {
      if (!claim) {
        return yield* completedAttempt(b, stage)
      }
      const exit = yield* run(work(claim.attempt))
      if (Exit.isSuccess(exit)) {
        return claim.attempt
      }
      const interrupted = Cause.hasInterruptsOnly(exit.cause)
      const error = Cause.squash(exit.cause)
      const retry = interrupted || (!lastAttempt && isRetryableTaskFailure(error))
      const kind = interrupted
        ? 'INTERRUPTED'
        : isAppErrorLike(error)
          ? error.code
          : 'INTERNAL_SERVER_ERROR'
      // 写入与完成回执共用事务，失败回写另开事务且仅能结束自己的有效租约。
      const saved = yield* asWorker('worker', (db) =>
        workerRepo(db).fail(b, stage, claim.attempt, retry ? 'retryable' : 'failed', kind),
      )
      if (!saved && !interrupted) {
        return yield* completedAttempt(b, stage, claim.attempt)
      }
      return yield* Effect.failCause(exit.cause)
    }),
  )
}

// 支持相同构建的重投与存量补建。只在短事务内认领和落库；推理不占连接、身份或文档锁。
export const refreshSearchIndex = Effect.fn('context-engine.refresh-index')(function* (
  key: BuildKey,
  force = false,
) {
  const build = yield* loadBuild(key)
  const rt = yield* ContextDatabase
  const space = rt?.retrieval?.vectors
  const models = yield* ContextModels
  const access = <A, E, R>(run: Effect.Effect<A, E, R>) =>
    withBuildAccess(build.actor_id, build.workspace_id, build.document_id, run)
  const live = yield* access(
    asWorker(
      'worker',
      Effect.fnUntraced(function* (db) {
        const repo = workerRepo(db)
        const current = yield* repo.live(build)
        if (current && (!current.indexed || force)) {
          const chunks = yield* repo.indexedSource(build, current.attempt)
          if (!chunks.length || chunks.some((v, i) => v.ordinal !== i)) {
            return yield* Effect.die('原文序号不连续')
          }
          yield* repo.replacePostings(
            build,
            current.attempt,
            chunks.map((v) => postingTerms(v.title, v.content)),
          )
        }
        return current
      }),
    ),
  )
  if (!live) {
    return { status: 'inactive', written: 0 }
  }
  if (!space) {
    return { status: 'lexical', written: 0 }
  }
  const cloud = space.provider === 'siliconflow'
  if (cloud && (!live.allowed || !models?.embed || !authorizedRetrieval(models))) {
    return { status: 'disabled', written: 0 }
  }
  const drain = Effect.fnUntraced(function* () {
    let written = 0
    for (;;) {
      const batch = yield* access(
        asWorker(
          'worker',
          Effect.fnUntraced(function* (db) {
            const repo = workerRepo(db)
            const now = yield* repo.live(build)
            if (
              !now ||
              !now.indexed ||
              now.attempt !== live.attempt ||
              live.stamp !== now.stamp ||
              (cloud && !now.allowed)
            ) {
              return null
            }
            return yield* repo.claimVectors(build, now.attempt, space)
          }),
        ),
      )
      if (!batch) {
        return { status: batch === null ? 'inactive' : 'scanned', written }
      }
      const result = yield* Effect.tryPromise({
        try: (signal) =>
          encodeVectors(
            space,
            models,
            'document',
            batch.texts.map((v) => v.content),
            signal,
          ),
        catch: (e) => (e instanceof ModelCallError ? e : undefined),
      }).pipe(Effect.result)
      if (result._tag === 'Failure') {
        const usage = result.failure?.usage
        const known = verifiedRetrievalUsage('embed', batch.texts.length, usage)
        const status =
          cloud && !known && result.failure?.outstandingCny !== '0' ? 'uncertain' : 'failed'
        yield* asWorker('worker', (db) =>
          workerRepo(db).finishVectors(
            build,
            space,
            batch,
            status,
            known
              ? {
                  tokens: usage.input,
                  elapsedMs: usage.elapsedMs,
                  truncated: 0,
                  costCny: usage.costCny,
                }
              : undefined,
          ),
        )
        return { status, written }
      }
      const out = result.success
      const saved = yield* access(
        asWorker(
          'worker',
          Effect.fnUntraced(function* (db) {
            const repo = workerRepo(db)
            const now = yield* repo.live(build)
            const keep =
              now?.indexed &&
              now.attempt === live.attempt &&
              live.stamp === now.stamp &&
              (!cloud || now.allowed)
            const ok = yield* repo.finishVectors(
              build,
              space,
              batch,
              keep ? 'ready' : 'discarded',
              out,
              out.vectors,
            )
            return ok && keep
          }),
        ),
      ).pipe(Effect.result)
      if (saved._tag === 'Failure') {
        yield* asWorker('worker', (db) =>
          workerRepo(db).finishVectors(build, space, batch, 'discarded', out),
        )
        return yield* Effect.fail(saved.failure)
      }
      if (!saved.success) {
        return { status: 'inactive', written }
      }
      written += batch.texts.length
    }
  })
  const results = yield* Effect.forEach(Array.from({ length: space.concurrency }), () => drain(), {
    concurrency: space.concurrency,
  })
  return {
    status: results.find((r) => r.status !== 'scanned')?.status ?? 'scanned',
    written: results.reduce((n, r) => n + r.written, 0),
  }
})

const publishVectors = Effect.fnUntraced(function* (key: BuildKey) {
  if (!(yield* ContextDatabase)?.retrieval?.vectors) {
    return
  }
  const result = yield* refreshSearchIndex(key).pipe(Effect.result)
  if (result._tag === 'Failure' || ['failed', 'uncertain'].includes(result.success.status)) {
    yield* Effect.logWarning('词项已发布，向量补建未完成，请核对批次和费用账本')
  }
})

export const executeContextBuild = Effect.fn('context-engine.build')(function* (
  key: BuildKey,
  lastAttempt = false,
) {
  const build = yield* loadBuild(key)
  if (build.outcome) {
    if (build.outcome === 'active') {
      yield* publishVectors(key)
    }
    return { status: build.outcome }
  }
  // 仅本次执行复用已复核的不可变原文。恢复已完成的解析时，按同一锚点取回单元。
  const plan = yield* Effect.cached(readPlan(build))
  yield* runStage(
    build,
    'parse',
    lastAttempt,
    Effect.fnUntraced(function* (attempt: number) {
      const { parts, parseSha256 } = yield* plan
      yield* asWorker(
        'worker',
        Effect.fnUntraced(function* (db) {
          const { worker } = yield* makeContextRepository(db)
          yield* Stream.fromIterable(parts).pipe(
            Stream.grouped(16),
            Stream.runForEach((batch) =>
              Effect.gen(function* () {
                const units = yield* worker.insertUnits(
                  build,
                  Array.from(batch, (part) => part.unit),
                )
                yield* requireReturningRow(units, '解析单元')
                if (units.length !== batch.length) {
                  return yield* Effect.die('解析单元写入不完整')
                }
              }),
            ),
          )
          if (!(yield* workerRepo(db).completeParse(build, attempt, parseSha256))) {
            return yield* appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '解析回执' })
          }
        }),
      )
    }),
  )
  const indexAttempt = yield* runStage(
    build,
    'index',
    lastAttempt,
    Effect.fnUntraced(function* (attempt: number) {
      const expected = yield* plan
      const terms = expected.parts.map((part) =>
        postingTerms(part.unit.heading_path.join(' '), part.chunk.content),
      )
      yield* asWorker(
        'worker',
        Effect.fnUntraced(function* (db) {
          const { worker } = yield* makeContextRepository(db)
          const repo = workerRepo(db)
          const units = yield* worker.plannedUnits(
            build,
            expected.parts.map((part) => part.unit),
          )
          if (units.length !== expected.parts.length) {
            return yield* appError('NOT_FOUND', { resource: '解析单元' })
          }
          const ids = units.map((u) => u.id)
          const receipt = indexReceipt(expected.parts, ids)
          yield* worker.insertChunks(
            { ...build, attempt },
            expected.parts.map((part) => part.chunk),
          )
          yield* repo.mapUnits(build, attempt, ids)
          yield* repo.replacePostings(build, attempt, terms)
          if (!(yield* repo.completeIndex(build, attempt, receipt))) {
            return yield* appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '索引回执' })
          }
        }),
      )
    }),
  )

  // 两阶段已经完成但尚未发布的重投仍须核对协议、指纹与当前主体。
  yield* plan
  const published = yield* withBuildAccess(
    build.actor_id,
    build.workspace_id,
    build.document_id,
    asWorker('publisher', (db) => workerRepo(db).publish(build, indexAttempt)),
  )
  if (published) {
    yield* publishVectors(key)
    return { status: 'published' as const }
  }
  const current = yield* loadBuild(key)
  if (current.outcome) {
    return { status: current.outcome }
  }
  // 同一时钟刻度下采纳区间可能为空，保留旧指针并让 Hatchet 重新核验。
  return yield* appError('OPTIMISTIC_LOCK_CONFLICT', { resource: '上下文构建发布' })
})
