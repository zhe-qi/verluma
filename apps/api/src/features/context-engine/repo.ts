import { sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
// 复合类型仅在库内计算，驱动读取显式 JSON 投影。
import { Effect } from 'effect'

import type { DbServiceShape } from '#infra/db.layer'
import { postingFormat, postingProbe } from '#shared/context-engine/postings'
import { toScopeSql, type DataScopePlan } from '#shared/data-scope/sql'
import type { AuthenticatedUser } from '#shared/request-context'
import { requireReturningRow } from '#shared/sql-filters'
import type {
  ContextAssessmentInput,
  ContextInspectOutput,
  ContextAudience,
  ContextCatalog,
  ContextCatalogInput,
  ContextVersions,
  ContextVersionsInput,
  ContextFileFormat,
  ContextSourceMap,
  ContextRebuild,
  ContextSubmitInput,
  ContextSubmitOutput,
} from '@verluma/contract'
import { contextDocuments, contextCollections } from '@verluma/db/schema'

export interface ContextSpan {
  start_offset: number
  end_offset: number
  start_line: number
  end_line: number
}

// 仓储只依赖模型空间的值和数据库参数，不持有模型客户端。
interface VectorSpace {
  id: string
  provider: string
  model: string
  version: string
  normalization: string
  dimensions: number
  efSearch: number
  maxScanTuples: number
}

interface Revision {
  workspace_id: string
  document_id: string
  revision_id: string
}

interface UnitInput {
  anchor: ContextSpan
  exceptions: readonly ContextSpan[]
  heading_path: readonly string[]
}

interface Evidence extends Revision, UnitInput {
  id: string
}

interface Unit extends Evidence {
  exceptions_sha256: string
}

interface Attempt extends Revision {
  build_id: string
  attempt: number
}

interface ChunkInput {
  ordinal: number
  content: string
  anchor: ContextSpan
}

interface Chunk extends Attempt, ChunkInput {
  content_sha256: string
}

export type ChunkKey = Attempt & { ordinal: number }
export type VerifiedUnit = Unit &
  ChunkKey & {
    source_map?: ContextSourceMap | null
    valid_from: string | null
    valid_to: string | null
    excerpt: string
    extra: string[]
  }

// 同一修订的映射只经过数据库连接一次。完整归属键必须参与分组，不能只凭局部修订 ID。
function attachSourceMaps<T extends VerifiedUnit>(rows: readonly T[]): T[] {
  const maps = new Map<string, ContextSourceMap>()
  return rows.map((row) => {
    const key = [row.workspace_id, row.document_id, row.revision_id].join('/')
    if (row.source_map) {
      maps.set(key, row.source_map)
      return row
    }
    const map = maps.get(key)
    return map ? { ...row, source_map: map } : row
  })
}

/** 由服务端复核权限、集合、角色与直属部门后构造。没有空间权限时传 null。 */
export interface ReadScope {
  workspaceId: string | null
  collectionIds: readonly string[]
  roleIds: readonly string[]
  departmentIds: readonly string[]
}

interface Summary {
  content: string
  evidence: Evidence[]
  valid_from: string | null
  valid_to: string | null
  accepted_at: string
  replaced_at: string | null
}

const unitColumns = sql`u.workspace_id, u.document_id, u.revision_id, u.id,
  to_jsonb(u.anchor) AS anchor, to_jsonb(u.exceptions) AS exceptions,
  u.heading_path, encode(u.exceptions_sha256, 'hex') AS exceptions_sha256`

// 已发布的旧切分可能截断编号或丢失从属条件。重建可修复切分，但旧 PDF 与 Word
// 缺失的区域只能从原件重新解析。复核标志只覆盖本次投影，不改写不可变修订。
const checkedSourceMap = sql`CASE
  WHEN r.source_map IS NULL AND EXISTS (
    SELECT FROM public.context_builds old WHERE (old.workspace_id,old.document_id,old.id)=
      (k.workspace_id,k.document_id,k.build_id) AND old.splitter_version='section-v1'
  ) THEN jsonb_build_object('version',1,'format','md','parserVersion','text-v1','reviewRequired',true,
    'regions',jsonb_build_array(jsonb_build_object('kind','text','firstLine',1,
      'lastLine',1+regexp_count(left(r.body,-1),chr(10)))))
  WHEN r.source_map IS NULL THEN NULL
  WHEN r.source_map->>'parserVersion' IN ('local-pdf-v1','local-docx-v1','local-pdf-v2','local-docx-v2') OR EXISTS (
    SELECT FROM public.context_builds old WHERE (old.workspace_id,old.document_id,old.id)=
      (k.workspace_id,k.document_id,k.build_id) AND old.splitter_version IN ('structure-v1','structure-v2')
  ) THEN r.source_map || '{"reviewRequired":true}'::jsonb ELSE r.source_map END`

const chunkColumns = sql`k.workspace_id, k.document_id, k.revision_id, k.build_id,
  k.attempt, k.ordinal, k.content, to_jsonb(k.anchor) AS anchor,
  encode(k.content_sha256, 'hex') AS content_sha256`

const audience = (scope: ReadScope) => sql`${scope.workspaceId}::uuid,
  ${sql.param(scope.collectionIds)}::uuid[], ${sql.param(scope.roleIds)}::uuid[],
  ${sql.param(scope.departmentIds)}::uuid[]`

// 每个请求只创建一次，时间来自数据库。每次读取前由服务重新核验作用域。
export const makeContextRepository = Effect.fnUntraced(function* (
  db: Pick<DbServiceShape, 'executeRows'>,
) {
  const samples = yield* db.executeRows<{ at: string }>(
    sql`SELECT to_jsonb(clock_timestamp()) AS at`,
  )
  const sample = samples.at(0)
  if (!sample) {
    return yield* Effect.die('数据库未返回业务时点')
  }
  const at = sample.at
  // 采用区间表达“当时知道什么”。撤销、停用和双级受众始终以现在为准。
  // 默认追溯复用当前指针，显式指定获知时刻才允许查发布过的历史索引。
  const effective = (
    scope: ReadScope,
    when?: ContextAssessmentInput['asOf'],
    documentId?: string,
  ) => {
    const valid = when?.validAt ?? at
    const known = when?.knownAt ?? at
    return sql`WITH authorized AS MATERIALIZED (
      SELECT d.workspace_id,d.id AS document_id,d.collection_id,r.id AS revision_id,
        a.accepted_at,r.valid_from,r.valid_to,
        d.audience AS audience,c.audience AS collection_audience,
        d.policy_epoch AS document_epoch,c.policy_epoch AS collection_epoch,
        d.classification,c.classification AS collection_classification,
        d.egress_policy_id,c.egress_policy_id AS collection_policy,
        i.id AS build_id,i.attempt,i.result_sha256,
        (r.valid_from IS NULL OR r.valid_from <= ${valid}::timestamptz)
          AND (r.valid_to IS NULL OR ${valid}::timestamptz < r.valid_to) AS applicable
      FROM public.context_documents d
      JOIN public.context_collections c ON (c.workspace_id,c.id)=(d.workspace_id,d.collection_id)
      JOIN public.context_publications p ON (p.workspace_id,p.document_id)=(d.workspace_id,d.id)
      JOIN public.context_adoptions a ON (a.workspace_id,a.document_id)=(d.workspace_id,d.id)
        AND a.accepted_at<=${known}::timestamptz AND (a.replaced_at IS NULL OR ${known}::timestamptz<a.replaced_at)
      JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(d.workspace_id,d.id,a.revision_id)
      LEFT JOIN LATERAL (
        SELECT b.id,b.attempt,b.result_sha256
        FROM public.context_ready_builds b
        ${
          when?.knownAt
            ? sql`JOIN public.context_builds winner ON (winner.workspace_id,winner.id)=(b.workspace_id,b.id)
          AND winner.released_at BETWEEN a.accepted_at AND ${known}::timestamptz`
            : sql``
        }
        WHERE (b.workspace_id,b.document_id,b.revision_id)=(d.workspace_id,d.id,r.id)
          ${when?.knownAt ? sql`` : sql`AND b.id=p.active_build_id`}
        ORDER BY b.publish_seq DESC LIMIT 1
      ) i ON true
      WHERE d.workspace_id=${scope.workspaceId}::uuid AND d.collection_id=ANY(${sql.param(scope.collectionIds)}::uuid[])
        ${documentId ? sql`AND d.id=${documentId}::uuid` : sql``}
        AND d.enabled AND r.revoked_at IS NULL AND ${known}::timestamptz<=${at}::timestamptz
        AND public.context_audience_matches(d.workspace_id,d.id,${sql.param(scope.roleIds)}::uuid[],${sql.param(scope.departmentIds)}::uuid[])
    ), active AS (
      SELECT * FROM authorized WHERE applicable AND build_id IS NOT NULL
    )`
  }
  const permitted = sql`a.classification='public' AND a.collection_classification='public'
    AND a.egress_policy_id IN ('siliconflow-retrieval-v1','qwen-deepseek-text-v1')
    AND a.collection_policy IN ('siliconflow-retrieval-v1','qwen-deepseek-text-v1')`
  const units = (scope: ReadScope, when?: ContextAssessmentInput['asOf']) => sql`
    ${effective(scope, when)}, units AS (
      SELECT m.workspace_id,m.document_id,m.revision_id,m.build_id,m.attempt,m.unit_id,min(m.ordinal) AS ordinal
      FROM active a JOIN public.context_chunk_units m USING(workspace_id,document_id,revision_id,build_id,attempt)
      GROUP BY m.workspace_id,m.document_id,m.revision_id,m.build_id,m.attempt,m.unit_id
    )`
  const keyed = (scope: ReadScope, keys: readonly ChunkKey[]) => {
    const identities = keys.map(
      ({ workspace_id, document_id, revision_id, build_id, attempt, ordinal }) => ({
        workspace_id,
        document_id,
        revision_id,
        build_id,
        attempt,
        ordinal,
      }),
    )
    return sql`public.context_chunks_by_keys(${audience(scope)},${JSON.stringify(identities)}::text::jsonb,${at}::timestamptz)
      WITH ORDINALITY AS k`
  }
  const readChunks = (scope: ReadScope, keys: readonly ChunkKey[]) =>
    db.executeRows<Chunk>(
      sql`SELECT ${chunkColumns} FROM ${keyed(scope, keys)} ORDER BY k.ordinality`,
    )
  const evidence = (scope: ReadScope, keys: readonly ChunkKey[]) => sql`
    FROM ${keyed(scope, keys)}
    JOIN public.context_chunk_units m USING(workspace_id,document_id,revision_id,build_id,attempt,ordinal)
    JOIN public.context_evidence_units u
      ON (u.workspace_id,u.document_id,u.revision_id,u.id)=(m.workspace_id,m.document_id,m.revision_id,m.unit_id)
    ORDER BY k.ordinality,u.id`
  const lookup = (scope: ReadScope, term: string, limit: number | null) =>
    db.executeRows<Chunk>(sql`
      SELECT ${chunkColumns} FROM public.context_lookup(
        ${audience(scope)}, ${term}::text, ${limit}::integer, ${at}::timestamptz)
      WITH ORDINALITY AS k ORDER BY k.ordinality`)
  return {
    at,
    // 将空结果、有效性和外发限制也纳入代次。无须为普通定位查询计算所有证据单元的总数。
    snapshot(scope: ReadScope, when?: ContextAssessmentInput['asOf']) {
      return db.executeRows<{ stamp: string; recheckAt: string | null; missing: boolean }>(sql`
        ${effective(scope, when)}
        SELECT encode(sha256(convert_to(coalesce(string_agg(to_jsonb(a)::text,chr(10) ORDER BY a.document_id),''),'UTF8')),'hex') AS stamp,
          to_jsonb(min(CASE WHEN valid_from>${at}::timestamptz THEN valid_from WHEN valid_to>${at}::timestamptz THEN valid_to END)) AS "recheckAt",
          coalesce(bool_or(applicable AND build_id IS NULL),false) AS missing
        FROM authorized a`)
    },
    // 先按生效文档分页，再从当前构建取一个可打开的位置。无需读取正文、集合名或统计证据单元。
    readerPage(scope: ReadScope, after: string | undefined, limit: number) {
      return db.executeRows<
        Attempt & {
          title: string
          format: ContextFileFormat | null
          ordinal: number | null
          id: string | null
        }
      >(sql`
        ${effective(scope)}, page AS (
          SELECT DISTINCT ON (document_id) workspace_id,document_id,revision_id,build_id,attempt
          FROM active ${after ? sql`WHERE document_id>${after}::uuid` : sql``}
          ORDER BY document_id,accepted_at DESC,revision_id LIMIT ${limit}
        )
        SELECT p.*,r.title,r.source_map->>'format' AS format,m.ordinal,m.unit_id AS id
        FROM page p
        JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(p.workspace_id,p.document_id,p.revision_id)
        LEFT JOIN LATERAL (
          SELECT u.ordinal,u.unit_id FROM public.context_chunk_units u
          WHERE (u.workspace_id,u.document_id,u.revision_id,u.build_id,u.attempt)=
            (p.workspace_id,p.document_id,p.revision_id,p.build_id,p.attempt)
          ORDER BY u.ordinal,u.unit_id LIMIT 1
        ) m ON true ORDER BY p.document_id`)
    },
    inventory(scope: ReadScope, when?: ContextAssessmentInput['asOf']) {
      return db.executeRows<{ visible: number; incomplete: boolean }>(sql`
        ${units(scope, when)}
        SELECT (SELECT count(*)::integer FROM units) AS visible,
          EXISTS(SELECT FROM active a WHERE NOT EXISTS (
            SELECT FROM units u WHERE (u.workspace_id,u.document_id)=(a.workspace_id,a.document_id)
          )) AS incomplete`)
    },
    // 按完整原文单元去重，不能把一个父块命中的多个子块当成多行数据。
    scan(scope: ReadScope, when: ContextAssessmentInput['asOf'], limit: number) {
      return db
        .executeRows<VerifiedUnit>(sql`
        ${units(scope, when)}, batch AS (
          SELECT * FROM units ORDER BY document_id,ordinal,unit_id LIMIT ${limit}
        )
        SELECT k.build_id,k.attempt,k.ordinal,${unitColumns},
          to_jsonb(r.valid_from) AS valid_from,to_jsonb(r.valid_to) AS valid_to,
          CASE WHEN row_number() OVER (PARTITION BY r.workspace_id,r.document_id,r.id ORDER BY k.ordinal,u.id)=1
            THEN ${checkedSourceMap} END AS source_map,
          public.context_span_text(r.body,u.anchor) AS excerpt,
          ARRAY(SELECT public.context_span_text(r.body,s) FROM unnest(u.exceptions) s) AS extra
        FROM batch k
        JOIN public.context_evidence_units u
          ON (u.workspace_id,u.document_id,u.revision_id,u.id)=(k.workspace_id,k.document_id,k.revision_id,k.unit_id)
        JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(u.workspace_id,u.document_id,u.revision_id)
        ORDER BY k.document_id,k.ordinal,u.id`)
        .pipe(Effect.map(attachSourceMaps))
    },
    verify(
      scope: ReadScope,
      when: ContextAssessmentInput['asOf'],
      keys: readonly (ChunkKey & { id: string })[],
    ) {
      return db
        .executeRows<VerifiedUnit & { egress: boolean }>(sql`
        ${effective(scope, when)}
        SELECT k.build_id,k.attempt,k.ordinal,${unitColumns},
          to_jsonb(r.valid_from) AS valid_from,to_jsonb(r.valid_to) AS valid_to,
          a.classification='public' AND a.collection_classification='public'
            AND a.egress_policy_id IN ('deepseek-extract-text-v1','qwen-deepseek-text-v1') AND a.collection_policy IN ('deepseek-extract-text-v1','qwen-deepseek-text-v1') AS egress,
          CASE WHEN row_number() OVER (PARTITION BY r.workspace_id,r.document_id,r.id ORDER BY j.pos)=1
            THEN ${checkedSourceMap} END AS source_map,
          public.context_span_text(r.body,u.anchor) AS excerpt,
          ARRAY(SELECT public.context_span_text(r.body,s) FROM unnest(u.exceptions) s) AS extra
        FROM jsonb_array_elements(${JSON.stringify(keys)}::text::jsonb) WITH ORDINALITY j(item,pos)
        CROSS JOIN LATERAL jsonb_to_record(j.item) AS k(workspace_id uuid,document_id uuid,revision_id uuid,
          build_id uuid,attempt integer,ordinal integer,id uuid)
        JOIN active a USING(workspace_id,document_id,revision_id,build_id,attempt)
        JOIN public.context_chunk_units m USING(workspace_id,document_id,revision_id,build_id,attempt,ordinal)
        JOIN public.context_evidence_units u ON (u.workspace_id,u.document_id,u.revision_id,u.id)=
          (m.workspace_id,m.document_id,m.revision_id,m.unit_id)
        JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(u.workspace_id,u.document_id,u.revision_id)
        WHERE u.id=k.id ORDER BY j.pos`)
        .pipe(Effect.map((rows) => attachSourceMaps(rows)))
    },
    // 仅限受信任的构建任务。每批固定一个修订或尝试，不接受行内携带的归属与指纹。
    worker: {
      insertUnits(source: Revision, units: readonly UnitInput[]) {
        return db.executeRows<Unit>(sql`
          SELECT ${unitColumns} FROM public.context_write_units(
            ${source.workspace_id},${source.document_id},${source.revision_id},${JSON.stringify(units)}::text::jsonb)
          WITH ORDINALITY AS u ORDER BY u.ordinality`)
      },

      plannedUnits(source: Revision, units: readonly UnitInput[]) {
        return db.executeRows<{ id: string }>(sql`
          SELECT u.id FROM jsonb_array_elements(${JSON.stringify(units)}::text::jsonb) WITH ORDINALITY j(item,pos)
          CROSS JOIN LATERAL jsonb_to_record(j.item) AS x(anchor public.context_span,exceptions public.context_span[],heading_path text[])
          JOIN public.context_evidence_units u ON (u.workspace_id,u.document_id,u.revision_id)=(${source.workspace_id},${source.document_id},${source.revision_id})
            AND u.anchor=x.anchor AND u.exceptions=x.exceptions AND u.heading_path=x.heading_path
          ORDER BY j.pos`)
      },
      findUnits(source: Revision, anchor: ContextSpan, exceptions?: readonly ContextSpan[]) {
        // 用具名列做等值比较。空数组只匹配无例外单元，省略才查该锚点的所有例外组合。
        return db.executeRows<Unit>(sql`
          SELECT ${unitColumns} FROM public.context_evidence_units u
          CROSS JOIN jsonb_to_record(${JSON.stringify({ anchor, exceptions })}::text::jsonb)
            AS x(anchor public.context_span, exceptions public.context_span[])
          WHERE u.workspace_id=${source.workspace_id} AND u.document_id=${source.document_id}
            AND u.revision_id=${source.revision_id} AND u.anchor=x.anchor
            ${exceptions === undefined ? sql`` : sql`AND u.exceptions=x.exceptions`}
          ORDER BY u.id`)
      },

      insertChunks(target: Attempt, chunks: readonly ChunkInput[]) {
        return db.executeRows<Chunk>(sql`
          SELECT ${chunkColumns} FROM public.context_write_chunks(
            ${target.workspace_id},${target.document_id},${target.revision_id},
            ${target.build_id},${target.attempt},${JSON.stringify(chunks)}::text::jsonb)
          WITH ORDINALITY AS k ORDER BY k.ordinality`)
      },
    },

    scope(
      roleIds: readonly string[],
      departmentIds: readonly string[],
      requested?: readonly string[],
    ) {
      return db.executeRows<{ workspaceId: string; collectionIds: string[] }>(sql`
        SELECT w.id AS "workspaceId", ARRAY(
          SELECT c.id FROM public.context_collections c
          WHERE c.workspace_id=w.id
            ${requested ? sql`AND c.id=ANY(${sql.param(requested)}::uuid[])` : sql``}
            AND (c.audience='all' OR EXISTS (
              SELECT FROM public.context_collection_targets t
              WHERE t.workspace_id=w.id AND t.collection_id=c.id AND t.audience=c.audience
              AND ((t.audience='roles' AND t.target_id=ANY(${sql.param(roleIds)}::uuid[]))
                OR (t.audience='departments' AND t.target_id=ANY(${sql.param(departmentIds)}::uuid[])))))
          ORDER BY c.id
        ) AS "collectionIds" FROM public.context_workspaces w WHERE w.is_default`)
    },
    // 只接受完整键。正文、例外与有效期在同一语句中从权威修订复读，不交付搜索快照。
    deliver(scope: ReadScope, keys: readonly ChunkKey[]) {
      return db
        .executeRows<VerifiedUnit>(sql`
        SELECT k.build_id,k.attempt,k.ordinal,${unitColumns},
          to_jsonb(r.valid_from) AS valid_from,to_jsonb(r.valid_to) AS valid_to,
          CASE WHEN row_number() OVER (PARTITION BY r.workspace_id,r.document_id,r.id ORDER BY k.ordinality,u.id)=1
            THEN ${checkedSourceMap} END AS source_map,
          public.context_span_text(r.body,u.anchor) AS excerpt,
          ARRAY(SELECT public.context_span_text(r.body,s) FROM unnest(u.exceptions) s) AS extra
        FROM ${keyed(scope, keys)}
        JOIN public.context_chunk_units m USING(workspace_id,document_id,revision_id,build_id,attempt,ordinal)
        JOIN public.context_evidence_units u
          ON (u.workspace_id,u.document_id,u.revision_id,u.id)=(m.workspace_id,m.document_id,m.revision_id,m.unit_id)
        JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(u.workspace_id,u.document_id,u.revision_id)
        ORDER BY k.ordinality,u.id`)
        .pipe(Effect.map(attachSourceMaps))
    },
    groups(scope: ReadScope) {
      return db.executeRows<
        Attempt & { receipt: string; count: number | null; allowed: boolean }
      >(sql`
        ${effective(scope)}
        SELECT a.workspace_id,a.document_id,a.revision_id,a.build_id,a.attempt,encode(a.result_sha256,'hex') AS receipt,
          CASE WHEN g.format=${postingFormat} THEN g.chunk_count END AS count, (${permitted}) AS allowed
        FROM active a LEFT JOIN public.context_search_groups g USING(workspace_id,build_id,attempt)
        ORDER BY a.document_id`)
    },
    candidates(scope: ReadScope, keys: readonly ChunkKey[]) {
      return db.executeRows<ChunkKey & { title: string; content: string; allowed: boolean }>(sql`
        SELECT k.workspace_id,k.document_id,k.revision_id,k.build_id,k.attempt,k.ordinal,k.content,h.title,
          d.classification='public' AND c.classification='public'
          AND d.egress_policy_id IN ('siliconflow-retrieval-v1','qwen-deepseek-text-v1')
          AND c.egress_policy_id IN ('siliconflow-retrieval-v1','qwen-deepseek-text-v1')
          AND NOT coalesce((r.source_map->>'reviewRequired')::boolean,false)
          AND b.splitter_version NOT IN ('structure-v1','structure-v2','section-v1')
          AND coalesce(r.source_map->>'parserVersion','') NOT IN ('local-pdf-v1','local-docx-v1','local-pdf-v2','local-docx-v2') AS allowed
        FROM ${keyed(scope, keys)}
        JOIN public.context_documents d ON (d.workspace_id,d.id)=(k.workspace_id,k.document_id)
        JOIN public.context_collections c ON (c.workspace_id,c.id)=(d.workspace_id,d.collection_id)
        JOIN public.context_builds b ON (b.workspace_id,b.id)=(k.workspace_id,k.build_id)
        JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(k.workspace_id,k.document_id,k.revision_id)
        CROSS JOIN LATERAL(
          SELECT array_to_string(u.heading_path,' ') AS title FROM public.context_chunk_units m
          JOIN public.context_evidence_units u ON (u.workspace_id,u.document_id,u.revision_id,u.id)=(k.workspace_id,k.document_id,k.revision_id,m.unit_id)
          WHERE (m.workspace_id,m.build_id,m.attempt,m.ordinal)=(k.workspace_id,k.build_id,k.attempt,k.ordinal)
          ORDER BY u.id LIMIT 1
        ) h ORDER BY k.ordinality`)
    },
    vectorAvailable(scope: ReadScope, v: VectorSpace) {
      return db.executeRows<{ ready: boolean; ann: boolean }>(sql`SELECT
        EXISTS(SELECT FROM pg_extension WHERE extname='vector' AND extnamespace='public'::regnamespace AND extversion LIKE '1.0.%')
        AND EXISTS(SELECT FROM public.context_vector_spaces s
          WHERE (workspace_id,space_id,model,version,provider,dimensions,normalization)=
            (${scope.workspaceId},${v.id},${v.model},${v.version},${v.provider},${v.dimensions},${v.normalization})
          AND EXISTS(SELECT FROM public.context_embeddings e WHERE e.workspace_id=s.workspace_id AND e.space_id=s.space_id AND e.embedding IS NOT NULL)) AS ready,
        EXISTS(SELECT FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
          WHERE i.indrelid='public.context_embeddings'::regclass AND i.indisvalid
          AND c.relname='ce_hnsw_'||left(encode(sha256(convert_to(${scope.workspaceId + ':' + v.id},'UTF8')),'hex'),40)) AS ann`)
    },
    vectorHits: Effect.fnUntraced(function* (
      scope: ReadScope,
      v: VectorSpace,
      vector: readonly number[],
      limit: number,
      ann: boolean,
    ) {
      if (
        vector.length !== v.dimensions ||
        !Number.isInteger(v.dimensions) ||
        v.dimensions < 1 ||
        v.dimensions > 2000
      ) {
        return yield* Effect.die('查询向量维度无效')
      }
      if (ann) {
        yield* db.executeRows(sql`SELECT set_config('plan_cache_mode','force_custom_plan',true),
        set_config('hnsw.ef_search',${String(v.efSearch)},true),
        set_config('hnsw.iterative_scan','strict_order',true),set_config('hnsw.max_scan_tuples',${String(v.maxScanTuples)},true)`)
      }
      const dimension = sql.raw(String(v.dimensions))
      const distance = sql`(e.embedding::public.vector(${dimension})) OPERATOR(public.<=>) ${JSON.stringify(vector)}::public.vector(${dimension})`
      const eligible = sql`FROM active a JOIN public.context_search_chunks k USING(workspace_id,document_id,revision_id,build_id,attempt)
        WHERE a.workspace_id=${scope.workspaceId}::uuid ${v.provider === 'siliconflow' ? sql`AND ${permitted}` : sql``}`
      // 先按可见摘要选择，避免其他主体的正文消耗结果名额。精确分支显式物化，禁止走 ANN。
      const nearest = ann
        ? sql`nearest AS MATERIALIZED(
        SELECT e.content_sha256,${distance} AS distance FROM public.context_embeddings e
        WHERE e.workspace_id=${scope.workspaceId}::uuid AND e.space_id=${v.id} AND e.embedding IS NOT NULL
        AND EXISTS(SELECT 1 ${eligible} AND k.content_sha256=e.content_sha256)
        ORDER BY ${distance} LIMIT ${limit}
      )`
        : sql`eligible AS MATERIALIZED(
        SELECT e.content_sha256,e.embedding FROM public.context_embeddings e
        JOIN (SELECT DISTINCT k.content_sha256 ${eligible}) k USING(content_sha256)
        WHERE e.workspace_id=${scope.workspaceId}::uuid AND e.space_id=${v.id} AND e.embedding IS NOT NULL
      ),nearest AS MATERIALIZED(
        SELECT e.content_sha256,${distance} AS distance FROM eligible e ORDER BY distance,e.content_sha256 LIMIT ${limit}
      )`
      return yield* db.executeRows<ChunkKey & { score: number }>(sql`
        ${effective(scope)},${nearest}
        SELECT k.workspace_id,k.document_id,k.revision_id,k.build_id,k.attempt,k.ordinal,1-n.distance AS score
        FROM nearest n JOIN public.context_search_chunks k ON k.workspace_id=${scope.workspaceId} AND k.content_sha256=n.content_sha256
        JOIN active a USING(workspace_id,document_id,revision_id,build_id,attempt)
        ${v.provider === 'siliconflow' ? sql`WHERE ${permitted}` : sql``}
        ORDER BY row_number() OVER (PARTITION BY n.content_sha256 ORDER BY k.document_id,k.ordinal),n.distance,k.document_id,k.ordinal LIMIT ${limit}`)
    }),
    // 预选仍走原有的受众、采纳、发布和有效期过滤。限制跨进程传输的正文数量。
    shortlist(
      scope: ReadScope,
      plan:
        | {
            groups: readonly { terms: readonly string[]; codes: readonly string[] }[]
            pattern: string
          }
        | undefined,
      capacity = 96,
      excludedUnits: readonly string[] = [],
    ) {
      // 精确门槛必须先于 LIMIT。否则大量共享前缀的其他编号会挤掉唯一正确的结果。
      const keys = sql`workspace_id,document_id,revision_id,build_id,attempt,ordinal`
      const skip = excludedUnits.length
        ? sql`AND NOT EXISTS(
        SELECT FROM public.context_chunk_units m WHERE (m.workspace_id,m.build_id,m.attempt,m.ordinal)=
          (k.workspace_id,k.build_id,k.attempt,k.ordinal) AND m.unit_id=ANY(${sql.param(excludedUnits)}::uuid[])
        )`
        : sql``
      const title = sql`CROSS JOIN LATERAL (
        SELECT array_to_string(u.heading_path,' ') AS title
        FROM public.context_chunk_units m
        JOIN public.context_evidence_units u ON (u.workspace_id,u.document_id,u.revision_id,u.id)=
          (m.workspace_id,m.document_id,m.revision_id,m.unit_id)
        WHERE (m.workspace_id,m.build_id,m.attempt,m.ordinal)=(k.workspace_id,k.build_id,k.attempt,k.ordinal)
        ORDER BY u.id LIMIT 1
      ) h`
      const body = sql`SELECT k.workspace_id,k.document_id,k.revision_id,k.build_id,k.attempt,k.ordinal,k.content,h.title
        FROM batch t JOIN public.context_chunks k USING (${keys}) ${title}`
      type Candidate = ChunkKey & { title: string; content: string }
      if (!plan) {
        // 兼容小规模全量评分器。即使底层查询不能内联，也不会把整个语料送往评分进程。
        return db.executeRows<Candidate>(sql`${effective(scope)},batch AS MATERIALIZED(
          SELECT ${keys} FROM active a JOIN public.context_chunks k USING(workspace_id,document_id,revision_id,build_id,attempt)
          ORDER BY document_id,ordinal LIMIT ${capacity + 1}
        ) ${body} ORDER BY t.document_id,t.ordinal`)
      }
      const probes = plan.groups.map((group, id) => ({
        id,
        ...postingProbe(group),
        codes: group.codes,
        terms: group.terms,
      }))
      const order = sql`literal DESC,hits DESC,document_id,ordinal`
      // 先对索引列筛选、轮转并截断，再打开原文。尚未补建的旧组单独使用原有精确逻辑。
      return db.executeRows<Candidate>(sql`
        ${effective(scope)}, groups AS MATERIALIZED(
          SELECT a.workspace_id,a.document_id,a.revision_id,a.build_id,a.attempt,
            coalesce(g.format=${postingFormat},false) AS indexed
          FROM active a LEFT JOIN public.context_search_groups g USING(workspace_id,build_id,attempt)
        ), needs AS (
          SELECT * FROM jsonb_to_recordset(${JSON.stringify(probes)}::text::jsonb)
          AS n(id int,required text[],literal text[],probes text[],codes text[],terms text[])
        ), routes AS (
          SELECT n.id, picked.* FROM needs n CROSS JOIN LATERAL (
            SELECT * FROM (
              SELECT ${keys},k.terms @> n.literal AS literal,
                (SELECT count(*) FROM unnest(n.probes) AS term WHERE term=ANY(k.terms)) AS hits
              FROM public.context_search_chunks k
              JOIN groups a USING(workspace_id,document_id,revision_id,build_id,attempt)
              WHERE a.indexed AND k.workspace_id=${scope.workspaceId}::uuid
                AND k.terms @> n.required AND k.terms && n.probes ${skip}
              UNION ALL
              SELECT ${keys},s.literal,s.hits
              FROM groups a JOIN public.context_chunks k USING(workspace_id,document_id,revision_id,build_id,attempt)
              ${title} CROSS JOIN LATERAL (
                SELECT count(*) AS hits,bool_or(t.n=1) AS literal
                FROM unnest(n.terms) WITH ORDINALITY t(term,n)
                WHERE strpos(lower(k.content),lower(t.term))>0 OR strpos(lower(h.title),lower(t.term))>0
              ) s
              WHERE NOT a.indexed AND s.hits>0 ${skip} AND (cardinality(n.codes)=0 OR ARRAY(
                SELECT (m.token)[1] FROM regexp_matches((h.title||chr(10)||k.content) COLLATE "C",${plan.pattern},'g') m(token)
              ) @> n.codes)
            ) filtered ORDER BY ${order} LIMIT ${capacity}
          ) picked
        ), ranked AS (
          SELECT *,row_number() OVER (PARTITION BY id ORDER BY ${order}) AS pos FROM routes
        ), batch AS MATERIALIZED (
          SELECT ${keys},min(pos*${probes.length} + id) AS priority FROM ranked GROUP BY ${keys}
          ORDER BY priority LIMIT ${capacity}
        )
        ${body} ORDER BY t.priority`)
    },
    lookup,
    search: lookup,
    // 仅在管理归属复核后查询阶段。这里不读取修订正文、内部错误或日志。
    inspect(workspace: string, document: string, build: string) {
      return db.executeRows<
        Pick<ContextInspectOutput, 'revisionId' | 'parse' | 'index'> & {
          current: boolean
          withdrawn: boolean
        }
      >(sql`
        SELECT b.revision_id AS "revisionId", p.active_build_id IS NOT DISTINCT FROM b.id AS current,
          r.revoked_at IS NOT NULL OR coalesce(r.valid_to <= clock_timestamp(),false) AS withdrawn,
          jsonb_build_object('status',a.status,'attempt',a.attempt) AS parse,
          jsonb_build_object('status',i.status,'attempt',i.attempt) AS index
        FROM public.context_builds b
        JOIN public.context_publications p USING (workspace_id,document_id)
        JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(b.workspace_id,b.document_id,b.revision_id)
        JOIN public.context_build_stages a ON (a.workspace_id,a.build_id,a.stage)=(b.workspace_id,b.id,'parse')
        JOIN public.context_build_stages i ON (i.workspace_id,i.build_id,i.stage)=(b.workspace_id,b.id,'index')
        WHERE (b.workspace_id,b.document_id,b.id)=(${workspace},${document},${build})`)
    },
    indexState(
      workspace: string,
      document: string,
      build: string,
      attempt: number,
      space?: VectorSpace,
    ) {
      return db.executeRows<{
        format: string | null
        chunks: number
        allowed: boolean
        ready: number
        uncertain: number
        failed: number
        requests: number
        tokens: number
        elapsedMs: number
        costCny: string
      }>(sql`
        SELECT g.format,coalesce(g.chunk_count,0) AS chunks,
          (d.classification='public' AND c.classification='public'
            AND d.egress_policy_id IN ('siliconflow-retrieval-v1','qwen-deepseek-text-v1')
            AND c.egress_policy_id IN ('siliconflow-retrieval-v1','qwen-deepseek-text-v1')
            AND NOT coalesce((r.source_map->>'reviewRequired')::boolean,false)
            AND coalesce(r.source_map->>'parserVersion','') NOT IN ('local-pdf-v1','local-pdf-v2','local-docx-v1','local-docx-v2')
            AND b.splitter_version NOT IN ('structure-v1','structure-v2','section-v1')) AS allowed,
          (SELECT count(*)::int FROM public.context_search_chunks k JOIN public.context_embeddings e
            ON (e.workspace_id,e.content_sha256)=(k.workspace_id,k.content_sha256)
            WHERE (k.workspace_id,k.build_id,k.attempt)=(g.workspace_id,g.build_id,g.attempt)
              AND e.space_id=${space?.id ?? null} AND e.embedding IS NOT NULL) AS ready, stats.*
        FROM public.context_builds b JOIN public.context_documents d ON (d.workspace_id,d.id)=(b.workspace_id,b.document_id)
        JOIN public.context_collections c ON (c.workspace_id,c.id)=(d.workspace_id,d.collection_id)
        JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(b.workspace_id,b.document_id,b.revision_id)
        LEFT JOIN public.context_search_groups g ON (g.workspace_id,g.build_id,g.attempt)=(b.workspace_id,b.id,${attempt})
        CROSS JOIN LATERAL(
          SELECT (count(*) FILTER(WHERE status='uncertain' OR (status='dispatched' AND lease_until<=clock_timestamp())))::int AS uncertain,
            (count(*) FILTER(WHERE status='failed'))::int AS failed,count(*)::int AS requests,
            coalesce(sum(tokens),0)::int AS tokens,coalesce(sum(elapsed_ms),0)::int AS "elapsedMs",coalesce(sum(cost_cny),0)::text AS "costCny"
          FROM public.context_vector_batches v WHERE (v.workspace_id,v.build_id,v.attempt,v.space_id)=(b.workspace_id,b.id,${attempt},${space?.id ?? null})
        ) stats WHERE (b.workspace_id,b.document_id,b.id)=(${workspace},${document},${build})`)
    },
    pdfProjection(scope: ReadScope, document: string, build: string, revision: string) {
      return db.executeRows<{ title: string; body: string; sourceMap: ContextSourceMap }>(sql`
        ${effective(scope, undefined, document)}
        SELECT r.title, r.body, r.source_map AS "sourceMap" FROM active a
        JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(a.workspace_id,a.document_id,a.revision_id)
        WHERE a.build_id=${build} AND a.revision_id=${revision} AND r.source_map->>'format'='pdf'`)
    },
    // 构建检查只投影当前页的检索块。原始依据按父证据引用另行复核，避免在每个子块重复长文。
    inspectedChunks(
      scope: ReadScope,
      document: string,
      build: string,
      after: number,
      limit: number,
    ) {
      return db
        .executeRows<VerifiedUnit>(sql`
        ${effective(scope, undefined, document)}, batch AS MATERIALIZED (
          SELECT k.* FROM active a
          JOIN public.context_chunks k USING(workspace_id,document_id,revision_id,build_id,attempt)
          WHERE k.workspace_id=${scope.workspaceId} AND k.build_id=${build} AND k.ordinal>${after}
            AND (a.valid_to IS NULL OR statement_timestamp()<a.valid_to)
            AND EXISTS (SELECT FROM public.context_chunk_units m WHERE
              (m.workspace_id,m.build_id,m.attempt,m.ordinal)=(k.workspace_id,k.build_id,k.attempt,k.ordinal))
          ORDER BY k.ordinal LIMIT ${limit + 1}
        )
        SELECT k.workspace_id,k.document_id,k.revision_id,k.build_id,k.attempt,k.ordinal,
          u.id,u.heading_path,to_jsonb(k.anchor) AS anchor,'[]'::jsonb AS exceptions,
          encode(u.exceptions_sha256,'hex') AS exceptions_sha256,
          to_jsonb(r.valid_from) AS valid_from,to_jsonb(r.valid_to) AS valid_to,
          CASE WHEN row_number() OVER (ORDER BY k.ordinal,u.id)=1 THEN ${checkedSourceMap} END AS source_map,
          k.content AS excerpt, ARRAY[]::text[] AS extra
        FROM batch k
        JOIN public.context_chunk_units m USING(workspace_id,document_id,revision_id,build_id,attempt,ordinal)
        JOIN public.context_evidence_units u
          ON (u.workspace_id,u.document_id,u.revision_id,u.id)=(m.workspace_id,m.document_id,m.revision_id,m.unit_id)
        JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(u.workspace_id,u.document_id,u.revision_id)
        ORDER BY k.ordinal,u.id`)
        .pipe(Effect.map(attachSourceMaps))
    },
    visible(scope: ReadScope) {
      return db.executeRows<Chunk>(sql`
        SELECT ${chunkColumns} FROM public.context_visible_chunks(${audience(scope)},${at}::timestamptz)
        WITH ORDINALITY AS k ORDER BY k.ordinality`)
    },
    readChunks,
    readChunk(scope: ReadScope, key: ChunkKey) {
      return readChunks(scope, [key])
    },
    readEvidence(scope: ReadScope, key: ChunkKey) {
      return db.executeRows<Unit>(sql`SELECT ${unitColumns} ${evidence(scope, [key])}`)
    },
    readEvidenceBatch(scope: ReadScope, keys: readonly ChunkKey[]) {
      return db.executeRows<Unit & ChunkKey>(sql`
        SELECT k.build_id,k.attempt,k.ordinal,${unitColumns} ${evidence(scope, keys)}`)
    },
    summary(scope: ReadScope, id: string, reported: readonly string[]) {
      return db.executeRows<Summary>(sql`
        SELECT s.content, s.evidence, to_jsonb(s.valid_from) AS valid_from, to_jsonb(s.valid_to) AS valid_to,
          to_jsonb(s.accepted_at) AS accepted_at, to_jsonb(s.replaced_at) AS replaced_at
        FROM public.context_read_summary(
          ${audience(scope)}, ${id}::uuid, ${sql.param(reported)}::uuid[],${at}::timestamptz,clock_timestamp()) s`)
    },
  } as const
})

// 两个池必须连到同一库。核对普通应用的实际后端和登录角色，拒绝所有者与可继承授权。
export const checkDatabaseRoles = Effect.fnUntraced(function* (
  app: DbServiceShape,
  broker: DbServiceShape,
  roles: Record<string, string>,
) {
  const [backend] = yield* app.executeRows<{ pid: number; name: string }>(sql`
    SELECT pg_backend_pid() AS pid, session_user::text AS name WHERE current_user=session_user`)
  if (!backend || backend.name !== roles.app) {
    return false
  }
  // 只检查成员关系无法识别两个合法角色互换。逐项核对该能力特有的列授权。
  const [check] = yield* broker.executeRows<{ ok: boolean }>(sql`
    WITH expected(capability,name) AS (
      SELECT key,value FROM jsonb_each_text(${JSON.stringify(roles)}::jsonb)
      UNION ALL SELECT 'broker',session_user::text
    )
    SELECT EXISTS (SELECT FROM pg_stat_activity WHERE pid=${backend.pid}
      AND datname=current_database() AND usename=${backend.name})
    AND current_user=session_user AND current_setting('transaction_isolation')='read committed'
    AND (SELECT count(DISTINCT r.oid) FROM expected e JOIN pg_roles r ON r.rolname::text=e.name, pg_class t
      WHERE t.oid='public.context_documents'::regclass
        AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole)
        AND NOT has_schema_privilege(r.oid,'public','CREATE')
        AND NOT pg_has_role(r.oid,t.relowner,'MEMBER')
        AND NOT pg_has_role(r.oid,'pg_read_all_data','MEMBER')
        AND NOT pg_has_role(r.oid,'pg_write_all_data','MEMBER')
        AND CASE WHEN e.capability='broker' THEN NOT r.rolinherit
          ELSE pg_has_role(session_user,r.oid,'SET') AND NOT pg_has_role(session_user,r.oid,'USAGE') END
        AND CASE e.capability
          WHEN 'source' THEN has_column_privilege(r.oid,t.oid,'enabled','UPDATE')
            AND has_column_privilege(r.oid,'public.context_revisions','source_bytes','INSERT')
          WHEN 'reader' THEN has_table_privilege(r.oid,'public.context_search_chunks','SELECT')
            AND has_table_privilege(r.oid,'public.context_embeddings','SELECT')
            AND has_column_privilege(r.oid,'public.context_collection_targets','target_id','SELECT')
            AND has_column_privilege(r.oid,'public.context_revisions','body','SELECT')
            AND has_column_privilege(r.oid,'public.context_revisions','source_map','SELECT')
            AND NOT has_column_privilege(r.oid,'public.context_revisions','source_bytes','SELECT')
          WHEN 'intake' THEN has_column_privilege(r.oid,'public.context_builds','request_key','INSERT')
          WHEN 'worker' THEN has_table_privilege(r.oid,'public.context_search_groups','INSERT')
            AND has_column_privilege(r.oid,'public.context_embeddings','embedding','UPDATE')
            AND has_column_privilege(r.oid,'public.context_chunks','content','INSERT')
          WHEN 'publisher' THEN has_column_privilege(r.oid,'public.context_publications','active_build_id','UPDATE')
            AND has_column_privilege(r.oid,'public.context_builds','released_at','UPDATE')
          WHEN 'revoker' THEN has_column_privilege(r.oid,'public.context_revisions','revoked_at','UPDATE')
          ELSE NOT has_any_column_privilege(r.oid,'public.context_revisions','SELECT,INSERT,UPDATE')
        END
    )=${Object.keys(roles).length + 1} AS ok`)
  return check?.ok === true
})

export function contextAccessRepo(db: DbServiceShape) {
  return {
    role: (name: string) => db.executeRows(sql`SELECT set_config('role', ${name}, true)`),
    lockActor: (id: string) =>
      db.executeRows(sql`SELECT id FROM public."user" WHERE id=${id} FOR SHARE`),
    // 建档、发布、启停、撤销与受众变更都先取得同一空间的共享锁。冲突即暂停提交，
    // 不在已经持有业务锁时等待可能正在复核同一操作者的发布任务。
    lockPublication: () =>
      db.executeRows<{ id: string }>(
        sql`SELECT id FROM public.context_workspaces WHERE is_default FOR UPDATE SKIP LOCKED`,
      ),
    lockDocument: (documentId: string, workspaceId?: string) =>
      db.executeRows<{
        workspaceId: string
        ownerId: string
        departmentId: string | null
        enabled: boolean
      }>(sql`
        SELECT d.workspace_id AS "workspaceId",d.owner_id AS "ownerId",d.department_id AS "departmentId",d.enabled
        FROM public.context_documents d JOIN public.context_workspaces w ON w.id=d.workspace_id
        WHERE w.is_default AND d.id=${documentId}
          ${workspaceId === undefined ? sql`` : sql`AND w.id=${workspaceId}`}
        FOR UPDATE OF d FOR SHARE OF w`),
  }
}

export interface BuildSpec {
  parserVersion: string
  splitterVersion: string
  configSha256: string
}

export interface UploadSource {
  base64: string
  sourceMap: ContextSourceMap
}

export function sourceRepo(db: DbServiceShape) {
  return {
    workspace: Effect.fnUntraced(function* () {
      // 首次创建集合时惰性初始化。并发创建者在下一条语句读取唯一索引的胜者。
      yield* db.executeRows(sql`INSERT INTO public.context_workspaces(name,is_default)
        SELECT '默认空间',true WHERE NOT EXISTS (SELECT FROM public.context_workspaces WHERE is_default)
        ON CONFLICT DO NOTHING`)
      return yield* db
        .executeRows<{ id: string }>(
          sql`SELECT id FROM public.context_workspaces WHERE is_default FOR SHARE`,
        )
        .pipe(Effect.flatMap((rows) => requireReturningRow(rows, '默认空间')))
    }),
    collection: (w: string, id: string) =>
      db.executeRows<{ id: string; ownerId: string; departmentId: string | null }>(sql`
      SELECT id,owner_id AS "ownerId",department_id AS "departmentId" FROM public.context_collections
      WHERE workspace_id=${w} AND id=${id} FOR SHARE`),
    createCollection: (w: string, actor: AuthenticatedUser, name: string) =>
      db
        .executeRows<{ id: string }>(sql`
      INSERT INTO public.context_collections(workspace_id,name,owner_id,department_id,classification,audience)
      VALUES (${w},${name},${actor.id},${actor.departmentId},'internal','all') RETURNING id`)
        .pipe(Effect.flatMap((rows) => requireReturningRow(rows, '集合'))),
    createDocument: (w: string, actor: AuthenticatedUser, collection: string) =>
      db
        .executeRows<{ id: string }>(sql`
      INSERT INTO public.context_documents(workspace_id,collection_id,owner_id,department_id,classification)
      VALUES (${w},${collection},${actor.id},${actor.departmentId},'internal') RETURNING id`)
        .pipe(Effect.flatMap((rows) => requireReturningRow(rows, '文档'))),
    enable: (w: string, document: string, enabled = true) =>
      db
        .executeRows<{ id: string }>(sql`
      UPDATE public.context_documents SET enabled=${enabled},policy_epoch=policy_epoch+1 WHERE workspace_id=${w} AND id=${document} RETURNING id`)
        .pipe(Effect.flatMap((rows) => requireReturningRow(rows, '更新文档可用状态'))),
    pdfFingerprint: (w: string, document: string, build: string, revision: string) =>
      db.executeRows<BuildSpec>(sql`
        SELECT parser_version AS "parserVersion", splitter_version AS "splitterVersion",
          encode(config_sha256,'hex') AS "configSha256" FROM public.context_builds
        WHERE (workspace_id,document_id,id,revision_id)=(${w},${document},${build},${revision})`),
    desired: (w: string, document: string, build: string) =>
      db.executeRows(sql`SELECT 1 FROM public.context_publications
        WHERE workspace_id=${w} AND document_id=${document} AND desired_build_id=${build}`),
    // 持有文档锁时查重。旧文本请求仍按原配置指纹比对，新请求另绑定提交载荷，重试不依赖解析器仍可用。
    previous: (
      w: string,
      actor: string,
      document: string,
      key: string,
      fingerprint: string,
      legacy?: string,
    ) =>
      db.executeRows<Omit<ContextSubmitOutput, 'created'> & { matches: boolean }>(sql`
        SELECT revision_id AS "revisionId",id AS "buildId",publish_seq::text AS "publishSeq",
          (request_key=${fingerprint} OR (request_key=${key} AND parser_version='text-v1'
            AND splitter_version IN ('document-v1','section-v1') AND config_sha256=decode(${legacy ?? ''},'hex'))) AS matches
        FROM public.context_builds WHERE workspace_id=${w} AND document_id=${document}
          AND actor_id=${actor} AND (request_key=${key} OR starts_with(request_key,${key + ':'}))
        LIMIT 2`),
    append: (w: string, input: ContextSubmitInput, source?: UploadSource) =>
      db
        .executeRows<{ id: string }>(sql`
      INSERT INTO public.context_revisions(workspace_id,document_id,revision_no,title,body,
        valid_from,valid_to,source_bytes,source_map)
      VALUES (${w},${input.documentId},(SELECT coalesce(max(revision_no),0)+1 FROM public.context_revisions
        WHERE workspace_id=${w} AND document_id=${input.documentId}),${input.title},${input.body},
        ${input.validFrom ?? null}::timestamptz,${input.validTo ?? null}::timestamptz,
        decode(${source?.base64 ?? null}::text,'base64'),${source ? JSON.stringify(source.sourceMap) : null}::text::jsonb)
      RETURNING id`)
        .pipe(Effect.flatMap((rows) => requireReturningRow(rows, '修订'))),
    rebuild: (w: string, input: ContextRebuild) =>
      db.executeRows<BuildSpec & { revisionId: string; matches: boolean }>(sql`
        SELECT revision_id AS "revisionId",parser_version AS "parserVersion",splitter_version AS "splitterVersion",
          encode(config_sha256,'hex') AS "configSha256",p.desired_build_id=${input.expectedBuildId} AS matches
        FROM public.context_builds b JOIN public.context_publications p USING (workspace_id,document_id)
        WHERE b.workspace_id=${w} AND b.document_id=${input.documentId} AND b.id=${input.buildId}`),
    valid: (w: string, document: string, revision: string) =>
      db.executeRows(sql`SELECT 1 FROM public.context_revisions
        WHERE workspace_id=${w} AND document_id=${document} AND id=${revision}
          AND revoked_at IS NULL AND tstzrange(valid_from,valid_to,'[)') @> clock_timestamp()`),
    request: (
      w: string,
      actor: string,
      document: string,
      key: string,
      revision: string,
      spec: BuildSpec,
    ) =>
      db
        .executeRows<Omit<ContextSubmitOutput, 'revisionId'>>(sql`
        SELECT build_id AS "buildId",publish_seq::text AS "publishSeq",created
        FROM public.context_request_build(${w},${document},${revision},${actor},${key},
          ${spec.parserVersion},${spec.splitterVersion},decode(${spec.configSha256},'hex'))`)
        .pipe(Effect.flatMap((rows) => requireReturningRow(rows, '构建'))),
    revoke: (w: string, document: string, revision: string) =>
      db.executeRows<{ id: string }>(sql`
      UPDATE public.context_revisions SET revoked_at=clock_timestamp()
      WHERE workspace_id=${w} AND document_id=${document} AND id=${revision} AND revoked_at IS NULL RETURNING id`),
  }
}

const documents = alias(contextDocuments, 'd')
const collections = alias(contextCollections, 'c')
function managed(plan: DataScopePlan, table: typeof documents | typeof collections) {
  return (
    toScopeSql(plan, { ownerIdCol: table.ownerId, departmentIdCol: table.departmentId }) ??
    sql`true`
  )
}

type CatalogRow = ContextCatalog['rows'][number]
type VersionRow = ContextVersions['rows'][number]
interface TargetAttributes {
  ownerId: string
  departmentId: string | null
}

export function catalogRepo(db: DbServiceShape) {
  return {
    list: (scope: DataScopePlan, input: ContextCatalogInput) =>
      db.executeRows<
        Pick<CatalogRow, 'documentId' | 'collectionId' | 'collectionName' | 'enabled'> & {
          workspaceId: string
        }
      >(sql`
        SELECT d.workspace_id AS "workspaceId",d.id AS "documentId",d.collection_id AS "collectionId",
          d.enabled,CASE WHEN ${managed(scope, collections)} THEN c.name END AS "collectionName"
        FROM public.context_workspaces w
        JOIN public.context_documents d ON d.workspace_id=w.id
        JOIN public.context_collections c ON (c.workspace_id,c.id)=(d.workspace_id,d.collection_id)
        WHERE w.is_default AND (${managed(scope, documents)})
          ${input.after ? sql`AND d.id>${input.after}::uuid` : sql``}
          ${input.collectionId ? sql`AND d.collection_id=${input.collectionId}::uuid` : sql``}
        ORDER BY d.id LIMIT ${input.limit + 1}`),
    status: (w: string, ids: string[], reader?: AuthenticatedUser) =>
      db.executeRows<Omit<CatalogRow, 'collectionId' | 'collectionName'>>(sql`
        SELECT d.id AS "documentId",d.enabled,p.active_build_id AS "activeBuildId",
          p.desired_build_id AS "latestBuildId",
          CASE WHEN NOT d.enabled THEN 'inactive'
               WHEN p.desired_build_id IS NULL THEN 'empty'
               WHEN parse.status='failed' OR idx.status='failed' THEN 'failed'
               WHEN requested.revoked_at IS NOT NULL THEN 'withdrawn'
               WHEN requested.valid_to <= clock_timestamp() THEN 'expired'
               WHEN p.desired_build_id IS DISTINCT FROM p.active_build_id THEN 'building'
               ELSE 'active' END AS state,
          CASE WHEN ${!!reader}::boolean AND d.enabled AND r.revoked_at IS NULL
            AND tstzrange(r.valid_from,r.valid_to,'[)') @> clock_timestamp()
            AND EXISTS (SELECT FROM public.context_adoptions a WHERE
              (a.workspace_id,a.document_id,a.revision_id)=(r.workspace_id,r.document_id,r.id)
              AND a.accepted_at<=clock_timestamp() AND a.replaced_at IS NULL)
            AND public.context_audience_matches(d.workspace_id,d.id,${sql.param(reader?.roles.map((role) => role.id) ?? [])}::uuid[],
              ${sql.param(reader?.departmentIds ?? [])}::uuid[])
          THEN r.title END AS title
        FROM public.context_documents d
        LEFT JOIN public.context_publications p ON (p.workspace_id,p.document_id)=(d.workspace_id,d.id)
        LEFT JOIN public.context_builds b ON (b.workspace_id,b.document_id,b.id)=(d.workspace_id,d.id,p.desired_build_id)
        LEFT JOIN public.context_revisions requested ON (requested.workspace_id,requested.document_id,requested.id)=(d.workspace_id,d.id,b.revision_id)
        LEFT JOIN public.context_build_stages parse ON (parse.workspace_id,parse.build_id,parse.stage)=(d.workspace_id,b.id,'parse')
        LEFT JOIN public.context_build_stages idx ON (idx.workspace_id,idx.build_id,idx.stage)=(d.workspace_id,b.id,'index')
        LEFT JOIN public.context_ready_builds active ON (active.workspace_id,active.document_id,active.id)=(d.workspace_id,d.id,p.active_build_id)
        LEFT JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(d.workspace_id,d.id,active.revision_id)
        WHERE d.workspace_id=${w} AND d.id=ANY(${sql.param(ids)}::uuid[])`),
    latest: (w: string, document: string) =>
      db.executeRows<{
        id: string | null
      }>(sql`SELECT desired_build_id AS id FROM public.context_publications
        WHERE workspace_id=${w} AND document_id=${document}`),
    versions: (w: string, input: ContextVersionsInput) =>
      db.executeRows<VersionRow>(sql`
        SELECT b.id AS "buildId", b.revision_id AS "revisionId", r.revision_no::text AS "revisionNo",
          b.publish_seq::text AS "publishSeq", b.parser_version AS parser, b.splitter_version AS splitter,
          to_jsonb(r.recorded_at) AS "recordedAt", to_jsonb(b.released_at) AS "releasedAt",
          to_jsonb(r.valid_from) AS "validFrom", to_jsonb(r.valid_to) AS "validTo",
          r.revoked_at IS NOT NULL AS revoked, availability.eligible,
          availability.eligible AND p.active_build_id IS NOT DISTINCT FROM b.id AS active,
          p.desired_build_id=b.id AS latest, parse.status AS parse, idx.status AS index
        FROM public.context_builds b
        JOIN public.context_publications p USING(workspace_id,document_id)
        JOIN public.context_revisions r ON (r.workspace_id,r.document_id,r.id)=(b.workspace_id,b.document_id,b.revision_id)
        JOIN public.context_documents d ON (d.workspace_id,d.id)=(b.workspace_id,b.document_id)
        CROSS JOIN LATERAL (SELECT d.enabled AND r.revoked_at IS NULL AND
          tstzrange(r.valid_from,r.valid_to,'[)') @> statement_timestamp() AS eligible) availability
        JOIN public.context_build_stages parse ON (parse.workspace_id,parse.build_id,parse.stage)=(b.workspace_id,b.id,'parse')
        JOIN public.context_build_stages idx ON (idx.workspace_id,idx.build_id,idx.stage)=(b.workspace_id,b.id,'index')
        WHERE b.workspace_id=${w} AND b.document_id=${input.documentId}
        ${input.before ? sql`AND b.publish_seq<${input.before}::bigint` : sql``}
        ORDER BY b.publish_seq DESC LIMIT ${input.limit + 1}`),
    access: (w: string, document: string, lock = false) =>
      db.executeRows<
        TargetAttributes & {
          collectionId: string
          documentEpoch: string
          collectionEpoch: string
          documentMode: 'inherit' | 'roles' | 'departments'
          collectionMode: 'all' | 'roles' | 'departments'
          collectionIds: string[]
          documentIds: string[]
        }
      >(sql`
        SELECT c.id AS "collectionId",c.owner_id AS "ownerId",c.department_id AS "departmentId",
          d.audience AS "documentMode",c.audience AS "collectionMode",
          d.policy_epoch::text AS "documentEpoch", c.policy_epoch::text AS "collectionEpoch",
          ARRAY(SELECT t.target_id FROM public.context_collection_targets t WHERE
            (t.workspace_id,t.collection_id)=(c.workspace_id,c.id) ORDER BY t.target_id) AS "collectionIds",
          ARRAY(SELECT t.target_id FROM public.context_document_targets t WHERE
            (t.workspace_id,t.document_id)=(d.workspace_id,d.id) ORDER BY t.target_id) AS "documentIds"
        FROM public.context_documents d JOIN public.context_collections c
          ON (c.workspace_id,c.id)=(d.workspace_id,d.collection_id)
        WHERE d.workspace_id=${w} AND d.id=${document}
        ${lock ? sql`FOR UPDATE OF c` : sql``}`),
    outsideScope: (w: string, collection: string, scope: DataScopePlan) =>
      db.executeRows(sql`SELECT 1 FROM public.context_documents d
        WHERE d.workspace_id=${w} AND d.collection_id=${collection}
          AND (${managed(scope, documents)}) IS NOT TRUE LIMIT 1`),
    targets: (mode: 'roles' | 'departments', ids: string[]) =>
      db.executeRows(sql`SELECT id FROM ${mode === 'roles' ? sql`public.roles` : sql`public.departments`}
        WHERE id=ANY(${sql.param(ids)}::uuid[]) AND deleted_at IS NULL AND status='active'
        ORDER BY id FOR SHARE`),
    update: Effect.fnUntraced(function* (w: string, collection: string, request: ContextAudience) {
      const { level, audience } = request
      const document = level === 'document'
      const table = document ? sql`public.context_documents` : sql`public.context_collections`
      const targets = document
        ? sql`public.context_document_targets`
        : sql`public.context_collection_targets`
      const column = document ? sql`document_id` : sql`collection_id`
      const id = document ? request.documentId : collection
      yield* db.executeRows(sql`DELETE FROM ${targets} WHERE workspace_id=${w} AND ${column}=${id}`)
      yield* db
        .executeRows(sql`UPDATE ${table} SET audience=${audience.mode},policy_epoch=policy_epoch+1
        WHERE workspace_id=${w} AND id=${id} RETURNING id`)
        .pipe(Effect.flatMap((rows) => requireReturningRow(rows, '受众设置')))
      if ('ids' in audience && audience.ids.length) {
        yield* db.executeRows(sql`INSERT INTO ${targets}(workspace_id,${column},audience,target_id)
          SELECT ${w}::uuid,${id}::uuid,${audience.mode},val FROM unnest(${sql.param(audience.ids)}::uuid[]) AS val`)
      }
    }),
  }
}
