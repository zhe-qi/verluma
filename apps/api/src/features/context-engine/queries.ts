import { sql, type SQL } from 'drizzle-orm'
import { Effect } from 'effect'

import type { VectorSpace, Encoded } from '#infra/context-engine/vector-space'
import type { DbServiceShape } from '#infra/db.layer'
import { postingFormat } from '#shared/context-engine/postings'
import { requireReturningRow } from '#shared/sql-filters'
import type { ContextSourceMap } from '@verluma/contract'

export interface BuildKey {
  workspaceId: string
  buildId: string
}

export interface Build {
  workspace_id: string
  build_id: string
  document_id: string
  revision_id: string
  actor_id: string
  publish_seq: string
  parser_version: string
  splitter_version: string
  config_sha256: string
  outcome: 'active' | 'superseded' | 'expired' | 'revoked' | null
}

export type Stage = 'parse' | 'index'

interface IndexReceipt {
  chunkCount: number
  contentSha256: string
  mappingCount: number
  mappingSha256: string
}

export function workerRepo(db: DbServiceShape) {
  const first = <T>(query: SQL) => db.executeRows<T>(query).pipe(Effect.map((rows) => rows.at(0)))
  const accepted = (query: SQL) =>
    first<{ ok: boolean }>(query).pipe(Effect.map((row) => row?.ok === true))
  const key = (b: Build) => sql`${b.workspace_id}::uuid, ${b.build_id}::uuid`
  return {
    build({ workspaceId, buildId }: BuildKey) {
      return first<Build>(sql`
        SELECT b.workspace_id, b.id AS build_id, b.document_id, b.revision_id, b.actor_id,
          b.publish_seq::text, b.parser_version, b.splitter_version,
          encode(b.config_sha256, 'hex') AS config_sha256,
          CASE WHEN p.desired_build_id <> b.id THEN 'superseded'
               WHEN r.revoked_at IS NOT NULL THEN 'revoked'
               WHEN r.valid_to <= clock_timestamp() THEN 'expired'
               WHEN p.active_build_id = b.id THEN 'active' END AS outcome
        FROM public.context_builds b
        JOIN public.context_publications p USING (workspace_id, document_id)
        JOIN public.context_revisions r ON (r.workspace_id, r.document_id, r.id)
          = (b.workspace_id, b.document_id, b.revision_id)
        WHERE b.workspace_id = ${workspaceId} AND b.id = ${buildId}`)
    },
    source(b: Build) {
      return first<{
        title: string
        body: string
        content_sha256: string
        source_map: ContextSourceMap | null
        source_sha256: string | null
      }>(sql`
        SELECT title, body, encode(content_sha256, 'hex') AS content_sha256, source_map,
          encode(sha256(source_bytes), 'hex') AS source_sha256
        FROM public.context_revisions
        WHERE (workspace_id, document_id, id) = (${b.workspace_id}, ${b.document_id}, ${b.revision_id})
          AND revoked_at IS NULL AND (valid_to IS NULL OR valid_to > clock_timestamp())`)
    },
    claim(b: Build, stage: Stage) {
      return first<{ attempt: number }>(sql`
        SELECT attempt FROM public.context_claim_stage(${key(b)}, ${stage})`)
    },
    stage(b: Build, stage: Stage) {
      return first<{
        status: 'pending' | 'running' | 'retryable' | 'failed' | 'done'
        attempt: number
      }>(sql`
        SELECT status, attempt FROM public.context_build_stages
        WHERE (workspace_id, build_id, stage) = (${key(b)}, ${stage})`)
    },
    fail(b: Build, stage: Stage, attempt: number, outcome: 'retryable' | 'failed', kind: string) {
      return accepted(sql`
        SELECT public.context_ack_stage(${key(b)}, ${stage}, ${attempt}, ${outcome}, NULL, ${kind}) AS ok`)
    },
    completeParse(b: Build, attempt: number, digest: string) {
      return accepted(sql`
        SELECT public.context_ack_stage(${key(b)}, 'parse', ${attempt}, 'done', decode(${digest}, 'hex')) AS ok`)
    },
    mapUnits(b: Build, attempt: number, ids: string[]) {
      return db.executeRows(sql`
        INSERT INTO public.context_chunk_units
          (workspace_id, document_id, revision_id, build_id, attempt, ordinal, unit_id)
        SELECT ${b.workspace_id}, ${b.document_id}, ${b.revision_id}, ${b.build_id}, ${attempt}, (pos-1)::integer, id
        FROM unnest(${sql.param(ids)}::uuid[]) WITH ORDINALITY AS units(id,pos)
        ON CONFLICT DO NOTHING`)
    },
    // 派生表的原件键和摘要只由不可变片段投影。补建用同一个事务替换旧格式的整个组。
    replacePostings: Effect.fnUntraced(function* (
      b: Build,
      attempt: number,
      terms: readonly string[][],
    ) {
      yield* db.executeRows(sql`DELETE FROM public.context_search_groups
        WHERE (workspace_id,build_id,attempt)=(${key(b)},${attempt})`)
      yield* db.executeRows(sql`INSERT INTO public.context_search_groups(workspace_id,build_id,attempt,format,chunk_count)
        VALUES(${key(b)},${attempt},${postingFormat},${terms.length})`)
      const receipt = yield* first<{ written: number }>(sql`WITH saved AS (
        INSERT INTO public.context_search_chunks(workspace_id,build_id,attempt,ordinal,document_id,revision_id,content_sha256,terms)
        SELECT k.workspace_id,k.build_id,k.attempt,k.ordinal,k.document_id,k.revision_id,k.content_sha256,
          ARRAY(SELECT jsonb_array_elements_text(t.items))
        FROM jsonb_array_elements(${JSON.stringify(terms)}::text::jsonb) WITH ORDINALITY AS t(items,pos)
        JOIN public.context_chunks k ON (k.workspace_id,k.build_id,k.attempt,k.ordinal)=(${key(b)},${attempt},(t.pos-1)::int)
        WHERE k.document_id=${b.document_id} AND k.revision_id=${b.revision_id}
        RETURNING ordinal)
        SELECT count(*)::int AS written FROM saved`)
      if (receipt?.written !== terms.length) {
        return yield* Effect.die('词项索引片段数不符')
      }
    }),
    // 只为仍在服务的正式发布构建向量。外发前与保存前都核对同一份双层策略。
    live(b: Build) {
      return first<{ attempt: number; stamp: string; allowed: boolean; indexed: boolean }>(sql`
        SELECT s.attempt,concat_ws('/',d.policy_epoch,c.policy_epoch,d.classification,c.classification,d.egress_policy_id,c.egress_policy_id) AS stamp,
          c.classification='public' AND d.classification='public' AND c.egress_policy_id IN ('siliconflow-retrieval-v1','qwen-deepseek-text-v1')
            AND d.egress_policy_id IN ('siliconflow-retrieval-v1','qwen-deepseek-text-v1') AND NOT coalesce((r.source_map->>'reviewRequired')::boolean,false)
            AND coalesce(r.source_map->>'parserVersion','') NOT IN ('local-pdf-v1','local-pdf-v2','local-docx-v1','local-docx-v2')
            AND b.splitter_version NOT IN ('structure-v1','structure-v2','section-v1') AS allowed,
          coalesce(g.format=${postingFormat},false) AS indexed
        FROM public.context_builds b JOIN public.context_build_stages s ON (s.workspace_id,s.build_id)=(b.workspace_id,b.id)
        JOIN public.context_documents d ON (d.workspace_id,d.id)=(b.workspace_id,b.document_id)
        JOIN public.context_collections c ON (c.workspace_id,c.id)=(d.workspace_id,d.collection_id)
        JOIN public.context_publications p ON (p.workspace_id,p.document_id,p.active_build_id)=(b.workspace_id,b.document_id,b.id)
        JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(b.workspace_id,b.document_id,b.revision_id)
        LEFT JOIN public.context_search_groups g ON (g.workspace_id,g.build_id,g.attempt)=(s.workspace_id,s.build_id,s.attempt)
        WHERE (b.workspace_id,b.id)=(${key(b)}) AND d.enabled AND r.revoked_at IS NULL AND b.released_at IS NOT NULL
          AND (r.valid_to IS NULL OR r.valid_to>clock_timestamp()) AND s.stage='index' AND s.status='done'`)
    },
    indexedSource(b: Build, attempt: number) {
      return db.executeRows<{
        ordinal: number
        title: string
        content: string
      }>(sql`SELECT k.ordinal,k.content,h.title
        FROM public.context_chunks k CROSS JOIN LATERAL(
          SELECT array_to_string(u.heading_path,' ') AS title FROM public.context_chunk_units m
          JOIN public.context_evidence_units u ON (u.workspace_id,u.document_id,u.revision_id,u.id)=(k.workspace_id,k.document_id,k.revision_id,m.unit_id)
          WHERE (m.workspace_id,m.build_id,m.attempt,m.ordinal)=(k.workspace_id,k.build_id,k.attempt,k.ordinal)
          ORDER BY u.id LIMIT 1
        ) h WHERE (k.workspace_id,k.build_id,k.attempt)=(${key(b)},${attempt}) ORDER BY k.ordinal`)
    },
    claimVectors: Effect.fnUntraced(function* (b: Build, attempt: number, v: VectorSpace) {
      const workspace = b.workspace_id
      // 锁只覆盖认领事务，网络调用期间释放。即使多进程同时换版也只能有一份摘要占位。
      yield* db.executeRows(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${workspace + v.id},0))`,
      )
      yield* db.executeRows(sql`INSERT INTO public.context_vector_spaces(workspace_id,space_id,provider,model,version,dimensions,normalization)
        VALUES (${workspace},${v.id},${v.provider},${v.model},${v.version},${v.dimensions},${v.normalization}) ON CONFLICT DO NOTHING`)
      const space = sql`workspace_id=${workspace} AND space_id=${v.id}`
      const found = yield* first(sql`SELECT 1 FROM public.context_vector_spaces WHERE ${space} AND
        (model,version,provider,normalization,dimensions)=(${v.model},${v.version},${v.provider},${v.normalization},${v.dimensions})`)
      if (!found) {
        return yield* Effect.die('向量空间登记不一致')
      }
      // 未知费用不释放占位，防止任务中断后的自动重复扣费。
      yield* db.executeRows(sql`WITH expired AS (
        UPDATE public.context_vector_batches SET status=CASE WHEN status='dispatched' AND ${v.provider === 'siliconflow'} THEN 'uncertain' ELSE 'failed' END,
        finished_at=clock_timestamp() WHERE ${space} AND status IN ('claimed','dispatched') AND lease_until<=clock_timestamp() RETURNING id,status)
        DELETE FROM public.context_embeddings WHERE ${space} AND embedding IS NULL AND batch_id IN (SELECT id FROM expired WHERE status='failed')`)
      const texts = yield* db.executeRows<{ digest: string; content: string }>(sql`
        SELECT DISTINCT ON(k.content_sha256) encode(k.content_sha256,'hex') AS digest,k.content FROM public.context_chunks k
        WHERE (k.workspace_id,k.build_id,k.attempt)=(${key(b)},${attempt}) AND NOT EXISTS(
          SELECT FROM public.context_embeddings e WHERE (e.workspace_id,e.space_id,e.content_sha256)=(k.workspace_id,${v.id},k.content_sha256))
        ORDER BY k.content_sha256,k.ordinal LIMIT ${v.batchSize}`)
      if (!texts.length) {
        return undefined
      }
      const batch = yield* first<{
        id: string
      }>(sql`INSERT INTO public.context_vector_batches(workspace_id,space_id,build_id,attempt,size,status,lease_until)
        VALUES(${workspace},${v.id},${b.build_id},${attempt},${texts.length},'dispatched',clock_timestamp()+interval '5 minutes') RETURNING id`)
      if (!batch) {
        return yield* Effect.die('未能登记向量批次')
      }
      yield* db.executeRows(sql`INSERT INTO public.context_embeddings(workspace_id,space_id,dimensions,content_sha256,batch_id)
        SELECT ${workspace},${v.id},${v.dimensions},decode(digest,'hex'),${batch.id} FROM unnest(${sql.param(texts.map((t) => t.digest))}::text[]) digest`)
      return { id: batch.id, texts }
    }),
    finishVectors: Effect.fnUntraced(function* (
      b: Build,
      v: VectorSpace,
      batch: { id: string; texts: readonly { digest: string }[] },
      status: 'ready' | 'uncertain' | 'failed' | 'discarded',
      metrics?: Pick<Encoded, 'tokens' | 'costCny' | 'elapsedMs' | 'truncated'>,
      vectors?: readonly number[][],
    ) {
      const check = yield* first<{
        id: string
      }>(sql`UPDATE public.context_vector_batches SET status=${status},finished_at=clock_timestamp(),
        tokens=${metrics?.tokens ?? null},elapsed_ms=${metrics?.elapsedMs ?? null},truncated=${metrics?.truncated ?? null},cost_cny=${metrics?.costCny ?? null}
        WHERE (workspace_id,space_id,build_id,id)=(${b.workspace_id},${v.id},${b.build_id},${batch.id}) AND status='dispatched' AND lease_until>clock_timestamp()
        RETURNING id`)
      if (!check) {
        return false
      }
      const where = sql`workspace_id=${b.workspace_id} AND space_id=${v.id} AND batch_id=${batch.id} AND embedding IS NULL`
      if (status === 'ready' && vectors) {
        const rows = batch.texts.map(({ digest }, i) => ({ digest, items: vectors[i] }))
        const saved =
          yield* db.executeRows(sql`UPDATE public.context_embeddings SET embedding=x.items
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) AS x(digest text,items real[])
          WHERE ${where} AND content_sha256=decode(x.digest,'hex') RETURNING content_sha256`)
        if (saved.length !== rows.length) {
          return yield* Effect.die('向量批次提交不完整')
        }
      } else if (status !== 'uncertain') {
        yield* db.executeRows(sql`DELETE FROM public.context_embeddings WHERE ${where}`)
      }
      return true
    }),
    completeIndex(b: Build, attempt: number, expected: IndexReceipt) {
      return accepted(sql`
        SELECT public.context_ack_index(${key(b)}, ${attempt},
          ${expected.chunkCount}::bigint, decode(${expected.contentSha256}, 'hex'),
          ${expected.mappingCount}::bigint, decode(${expected.mappingSha256}, 'hex')) AS ok`)
    },
    publish: Effect.fnUntraced(function* (b: Build, attempt: number) {
      const switched = yield* accepted(sql`
        SELECT public.context_publish_build(${b.workspace_id}, ${b.document_id}, ${b.build_id},
          ${b.publish_seq}::bigint, ${attempt}) AS ok`)
      if (switched) {
        // 与采纳和指针在同一事务。仅构建完成、从未胜出的尝试不允许进入历史视图。
        yield* db
          .executeRows<{ id: string }>(sql`
          UPDATE public.context_builds SET released_at=clock_timestamp()
          WHERE (workspace_id,document_id,id)=(${b.workspace_id},${b.document_id},${b.build_id})
            AND released_at IS NULL RETURNING id`)
          .pipe(Effect.flatMap((rows) => requireReturningRow(rows, '记录构建发布时间')))
      }
      return switched
    }),
  }
}
