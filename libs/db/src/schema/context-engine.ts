// 单租户上下文。复合键包含空间，保留 PostgreSQL 的物理列序和约束名。
import { isNotNull, isNull, sql } from 'drizzle-orm'
import {
  alias,
  bigint,
  boolean,
  bytea,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  real,
  pgTable,
  pgView,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'

import { pgInstant, pgInstantNow, uuidV7PrimaryKey } from '../columns.ts'

// 复合主键中的本地标识不能单独声明 primaryKey，也不能附带通用审计列。
const localId = () =>
  uuid('id')
    .notNull()
    .default(sql`uuidv7()`)

export const contextWorkspaces = pgTable(
  'context_workspaces',
  {
    id: uuidV7PrimaryKey(),
    name: text('name').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
  },
  (t) => [
    check('context_workspaces_name_check', sql`context_nonblank(${t.name})`),
    uniqueIndex('context_workspaces_default_idx')
      .on(t.isDefault)
      .where(sql`${t.isDefault}`),
  ],
)

export const contextCollections = pgTable(
  'context_collections',
  {
    workspaceId: uuid('workspace_id').notNull(),
    id: localId(),
    name: text('name').notNull(),
    ownerId: uuid('owner_id').notNull(),
    departmentId: uuid('department_id'),
    classification: text('classification').notNull(),
    egressPolicyId: text('egress_policy_id').notNull().default('local'),
    audience: text('audience', { enum: ['all', 'roles', 'departments'] }).notNull(),
    policyEpoch: bigint('policy_epoch', { mode: 'bigint' }).notNull().default(0n),
  },
  (t) => [
    primaryKey({ name: 'context_collections_pkey', columns: [t.workspaceId, t.id] }),
    unique('context_collections_workspace_id_id_audience_key').on(t.workspaceId, t.id, t.audience),
    foreignKey({
      name: 'context_collections_workspace_id_fkey',
      columns: [t.workspaceId],
      foreignColumns: [contextWorkspaces.id],
    }),
    check('context_collections_name_check', sql`context_nonblank(${t.name})`),
    check('context_collections_classification_check', sql`context_nonblank(${t.classification})`),
    check('context_collections_egress_policy_id_check', sql`context_nonblank(${t.egressPolicyId})`),
    check(
      'context_collections_audience_check',
      sql`${t.audience} IN ('all','roles','departments')`,
    ),
  ],
)

export const contextDocuments = pgTable(
  'context_documents',
  {
    workspaceId: uuid('workspace_id').notNull(),
    id: localId(),
    collectionId: uuid('collection_id').notNull(),
    ownerId: uuid('owner_id').notNull(),
    departmentId: uuid('department_id'),
    classification: text('classification').notNull(),
    egressPolicyId: text('egress_policy_id').notNull().default('local'),
    audience: text('audience', { enum: ['inherit', 'roles', 'departments'] })
      .notNull()
      .default('inherit'),
    enabled: boolean('enabled').notNull().default(false),
    policyEpoch: bigint('policy_epoch', { mode: 'bigint' }).notNull().default(0n),
  },
  (t) => [
    primaryKey({ name: 'context_documents_pkey', columns: [t.workspaceId, t.id] }),
    unique('context_documents_workspace_id_id_audience_key').on(t.workspaceId, t.id, t.audience),
    foreignKey({
      name: 'context_documents_workspace_id_collection_id_fkey',
      columns: [t.workspaceId, t.collectionId],
      foreignColumns: [contextCollections.workspaceId, contextCollections.id],
    }),
    check('context_documents_classification_check', sql`context_nonblank(${t.classification})`),
    check('context_documents_egress_policy_id_check', sql`context_nonblank(${t.egressPolicyId})`),
    check(
      'context_documents_audience_check',
      sql`${t.audience} IN ('inherit','roles','departments')`,
    ),
    index('context_documents_collection_idx').on(t.workspaceId, t.collectionId),
  ],
)

export const contextCollectionTargets = pgTable(
  'context_collection_targets',
  {
    workspaceId: uuid('workspace_id').notNull(),
    collectionId: uuid('collection_id').notNull(),
    audience: text('audience', { enum: ['roles', 'departments'] }).notNull(),
    targetId: uuid('target_id').notNull(),
  },
  (t) => [
    primaryKey({
      name: 'context_collection_targets_pkey',
      columns: [t.workspaceId, t.collectionId, t.targetId],
    }),
    foreignKey({
      name: 'context_collection_targets_workspace_id_collection_id_audi_fkey',
      columns: [t.workspaceId, t.collectionId, t.audience],
      foreignColumns: [
        contextCollections.workspaceId,
        contextCollections.id,
        contextCollections.audience,
      ],
    }),
    check(
      'context_collection_targets_audience_check',
      sql`${t.audience} IN ('roles','departments')`,
    ),
  ],
)

export const contextDocumentTargets = pgTable(
  'context_document_targets',
  {
    workspaceId: uuid('workspace_id').notNull(),
    documentId: uuid('document_id').notNull(),
    audience: text('audience', { enum: ['roles', 'departments'] }).notNull(),
    targetId: uuid('target_id').notNull(),
  },
  (t) => [
    primaryKey({
      name: 'context_document_targets_pkey',
      columns: [t.workspaceId, t.documentId, t.targetId],
    }),
    foreignKey({
      name: 'context_document_targets_workspace_id_document_id_audience_fkey',
      columns: [t.workspaceId, t.documentId, t.audience],
      foreignColumns: [
        contextDocuments.workspaceId,
        contextDocuments.id,
        contextDocuments.audience,
      ],
    }),
    check('context_document_targets_audience_check', sql`${t.audience} IN ('roles','departments')`),
  ],
)

export const contextRevisions = pgTable(
  'context_revisions',
  {
    workspaceId: uuid('workspace_id').notNull(),
    documentId: uuid('document_id').notNull(),
    id: localId(),
    revisionNo: bigint('revision_no', { mode: 'bigint' }).notNull(),
    supersedesId: uuid('supersedes_id'),
    title: text('title').notNull(),
    body: text('body').notNull(),
    contentSha256: bytea('content_sha256').notNull(),
    validFrom: pgInstant('valid_from'),
    validTo: pgInstant('valid_to'),
    recordedAt: pgInstantNow('recorded_at'),
    revokedAt: pgInstant('revoked_at'),
    sourceBytes: bytea('source_bytes'),
    sourceMap: jsonb('source_map'),
  },
  (t) => [
    primaryKey({ name: 'context_revisions_pkey', columns: [t.workspaceId, t.documentId, t.id] }),
    unique('context_revisions_workspace_id_document_id_revision_no_key').on(
      t.workspaceId,
      t.documentId,
      t.revisionNo,
    ),
    foreignKey({
      name: 'context_revisions_workspace_id_document_id_fkey',
      columns: [t.workspaceId, t.documentId],
      foreignColumns: [contextDocuments.workspaceId, contextDocuments.id],
    }),
    foreignKey({
      name: 'context_revisions_workspace_id_document_id_supersedes_id_fkey',
      columns: [t.workspaceId, t.documentId, t.supersedesId],
      foreignColumns: [t.workspaceId, t.documentId, t.id],
    }),
    check('context_revisions_revision_no_check', sql`${t.revisionNo}>0`),
    check('context_revisions_title_check', sql`context_nonblank(${t.title})`),
    check('context_revisions_body_check', sql`${t.body}<>''`),
    check(
      'context_revisions_source_check',
      sql`(${t.sourceBytes} IS NULL AND ${t.sourceMap} IS NULL) OR
        (${t.sourceBytes} IS NOT NULL AND octet_length(${t.sourceBytes}) BETWEEN 1 AND 16777216
          AND ${t.sourceMap} IS NOT NULL AND jsonb_typeof(${t.sourceMap})='object')`,
    ),
    check('context_revisions_valid_from_check', sql`isfinite(${t.validFrom})`),
    check('context_revisions_valid_to_check', sql`isfinite(${t.validTo})`),
    check('context_revisions_recorded_at_check', sql`isfinite(${t.recordedAt})`),
    check(
      'context_revisions_check',
      sql`isfinite(${t.revokedAt}) AND ${t.revokedAt}>=${t.recordedAt}`,
    ),
    check('context_revisions_check1', sql`${t.validFrom}<${t.validTo}`),
    index('context_revisions_supersedes_idx')
      .on(t.workspaceId, t.documentId, t.supersedesId)
      .where(isNotNull(t.supersedesId)),
  ],
)

// 单独用 SQL 添加基于 btree_gist 的半开采纳区间排斥约束。
export const contextAdoptions = pgTable(
  'context_adoptions',
  {
    workspaceId: uuid('workspace_id').notNull(),
    documentId: uuid('document_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    acceptedAt: pgInstant('accepted_at').notNull(),
    replacedAt: pgInstant('replaced_at'),
  },
  (t) => [
    primaryKey({
      name: 'context_adoptions_pkey',
      columns: [t.workspaceId, t.documentId, t.revisionId, t.acceptedAt],
    }),
    foreignKey({
      name: 'context_adoptions_workspace_id_document_id_revision_id_fkey',
      columns: [t.workspaceId, t.documentId, t.revisionId],
      foreignColumns: [
        contextRevisions.workspaceId,
        contextRevisions.documentId,
        contextRevisions.id,
      ],
    }),
    check('context_adoptions_accepted_at_check', sql`isfinite(${t.acceptedAt})`),
    check(
      'context_adoptions_check',
      sql`isfinite(${t.replacedAt}) AND ${t.acceptedAt}<${t.replacedAt}`,
    ),
    index('context_adoptions_current_idx')
      .on(t.workspaceId, t.documentId)
      .where(isNull(t.replacedAt)),
  ],
)

export const contextBuilds = pgTable(
  'context_builds',
  {
    workspaceId: uuid('workspace_id').notNull(),
    documentId: uuid('document_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    id: localId(),
    publishSeq: bigint('publish_seq', { mode: 'bigint' }).notNull(),
    actorId: uuid('actor_id').notNull(),
    requestKey: text('request_key').notNull(),
    requestSha256: bytea('request_sha256').notNull(),
    parserVersion: text('parser_version').notNull(),
    splitterVersion: text('splitter_version').notNull(),
    configSha256: bytea('config_sha256').notNull(),
    releasedAt: pgInstant('released_at'),
  },
  (t) => [
    primaryKey({ name: 'context_builds_pkey', columns: [t.workspaceId, t.id] }),
    foreignKey({
      name: 'context_builds_workspace_id_document_id_revision_id_fkey',
      columns: [t.workspaceId, t.documentId, t.revisionId],
      foreignColumns: [
        contextRevisions.workspaceId,
        contextRevisions.documentId,
        contextRevisions.id,
      ],
    }),
    unique('context_builds_workspace_id_document_id_actor_id_request_ke_key').on(
      t.workspaceId,
      t.documentId,
      t.actorId,
      t.requestKey,
    ),
    unique('context_builds_workspace_id_document_id_publish_seq_key').on(
      t.workspaceId,
      t.documentId,
      t.publishSeq,
    ),
    unique('context_builds_workspace_id_document_id_publish_seq_id_key').on(
      t.workspaceId,
      t.documentId,
      t.publishSeq,
      t.id,
    ),
    unique('context_builds_workspace_id_document_id_revision_id_id_key').on(
      t.workspaceId,
      t.documentId,
      t.revisionId,
      t.id,
    ),
    check('context_builds_publish_seq_check', sql`${t.publishSeq}>0`),
    check(
      'context_builds_request_key_check',
      sql`context_nonblank(${t.requestKey}) AND length(${t.requestKey}) BETWEEN 1 AND 200`,
    ),
    check('context_builds_request_sha256_check', sql`octet_length(${t.requestSha256})=32`),
    check('context_builds_parser_version_check', sql`context_nonblank(${t.parserVersion})`),
    check('context_builds_splitter_version_check', sql`context_nonblank(${t.splitterVersion})`),
    check('context_builds_config_sha256_check', sql`octet_length(${t.configSha256})=32`),
  ],
)

export const contextPublications = pgTable(
  'context_publications',
  {
    workspaceId: uuid('workspace_id').notNull(),
    documentId: uuid('document_id').notNull(),
    desiredBuildId: uuid('desired_build_id').notNull(),
    publishSeq: bigint('publish_seq', { mode: 'bigint' }).notNull(),
    activeBuildId: uuid('active_build_id'),
    activeSeq: bigint('active_seq', { mode: 'bigint' }),
  },
  (t) => [
    primaryKey({ name: 'context_publications_pkey', columns: [t.workspaceId, t.documentId] }),
    check(
      'context_publications_check',
      sql`(${t.activeBuildId} IS NULL) = (${t.activeSeq} IS NULL) AND ${t.activeSeq}<=${t.publishSeq}`,
    ),
    foreignKey({
      name: 'context_publications_workspace_id_document_id_publish_seq__fkey',
      columns: [t.workspaceId, t.documentId, t.publishSeq, t.desiredBuildId],
      foreignColumns: [
        contextBuilds.workspaceId,
        contextBuilds.documentId,
        contextBuilds.publishSeq,
        contextBuilds.id,
      ],
    }),
    foreignKey({
      name: 'context_publications_workspace_id_document_id_active_seq_a_fkey',
      columns: [t.workspaceId, t.documentId, t.activeSeq, t.activeBuildId],
      foreignColumns: [
        contextBuilds.workspaceId,
        contextBuilds.documentId,
        contextBuilds.publishSeq,
        contextBuilds.id,
      ],
    }),
  ],
)

export const contextBuildStages = pgTable(
  'context_build_stages',
  {
    workspaceId: uuid('workspace_id').notNull(),
    buildId: uuid('build_id').notNull(),
    stage: text('stage', { enum: ['parse', 'index'] }).notNull(),
    status: text('status', { enum: ['pending', 'running', 'retryable', 'failed', 'done'] })
      .notNull()
      .default('pending'),
    attempt: integer('attempt').notNull().default(0),
    leaseUntil: pgInstant('lease_until'),
    failureKind: text('failure_kind'),
    resultSha256: bytea('result_sha256'),
    target: text('target').generatedAlwaysAs(sql`CASE WHEN attempt > 0 THEN
    workspace_id::text || '/' || build_id::text || '/' || stage || '/' || attempt::text END`),
  },
  (t) => [
    primaryKey({ name: 'context_build_stages_pkey', columns: [t.workspaceId, t.buildId, t.stage] }),
    foreignKey({
      name: 'context_build_stages_workspace_id_build_id_fkey',
      columns: [t.workspaceId, t.buildId],
      foreignColumns: [contextBuilds.workspaceId, contextBuilds.id],
    }),
    check('context_build_stages_stage_check', sql`${t.stage} IN ('parse','index')`),
    check(
      'context_build_stages_status_check',
      sql`${t.status} IN ('pending','running','retryable','failed','done')`,
    ),
    check('context_build_stages_attempt_check', sql`${t.attempt}>=0`),
    check('context_build_stages_lease_until_check', sql`isfinite(${t.leaseUntil})`),
    check('context_build_stages_failure_kind_check', sql`${t.failureKind}<>''`),
    check('context_build_stages_result_sha256_check', sql`octet_length(${t.resultSha256})=32`),
    check('context_build_stages_check', sql`(${t.status}='pending') = (${t.attempt}=0)`),
    check(
      'context_build_stages_check1',
      sql`(${t.status}='running') = (${t.leaseUntil} IS NOT NULL)`,
    ),
    check(
      'context_build_stages_check2',
      sql`(${t.status} IN ('retryable','failed')) = (${t.failureKind} IS NOT NULL)`,
    ),
    check(
      'context_build_stages_check3',
      sql`(${t.status}='done') = (${t.resultSha256} IS NOT NULL)`,
    ),
  ],
)

export const contextIndexAttempts = pgTable(
  'context_index_attempts',
  {
    workspaceId: uuid('workspace_id').notNull(),
    buildId: uuid('build_id').notNull(),
    attempt: integer('attempt').notNull(),
  },
  (t) => [
    primaryKey({
      name: 'context_index_attempts_pkey',
      columns: [t.workspaceId, t.buildId, t.attempt],
    }),
    foreignKey({
      name: 'context_index_attempts_workspace_id_build_id_fkey',
      columns: [t.workspaceId, t.buildId],
      foreignColumns: [contextBuilds.workspaceId, contextBuilds.id],
    }),
    check('context_index_attempts_attempt_check', sql`${t.attempt}>0`),
  ],
)

export const contextReadyBuilds = pgView('context_ready_builds')
  .with({ securityInvoker: true })
  .as((qb) => {
    const b = alias(contextBuilds, 'b')
    const s = alias(contextBuildStages, 's')
    const i = alias(contextBuildStages, 'i')
    const a = alias(contextIndexAttempts, 'a')
    return qb
      .select({
        workspaceId: b.workspaceId,
        documentId: b.documentId,
        revisionId: b.revisionId,
        id: b.id,
        publishSeq: b.publishSeq,
        attempt: i.attempt,
        target: i.target,
        resultSha256: i.resultSha256,
      })
      .from(b)
      .innerJoin(s, sql`(${s.workspaceId},${s.buildId})=(${b.workspaceId},${b.id})`)
      .innerJoin(i, sql`(${i.workspaceId},${i.buildId})=(${b.workspaceId},${b.id})`)
      .innerJoin(
        a,
        sql`(${a.workspaceId},${a.buildId},${a.attempt})=(${i.workspaceId},${i.buildId},${i.attempt})`,
      )
      .where(
        sql`${s.stage}='parse' AND ${s.status}='done' AND ${i.stage}='index' AND ${i.status}='done'`,
      )
  })

// 只供 Kit 描述物理类型。仓储以参数化 SQL 写入具名元组，用 to_jsonb 投影读取。
const span = customType<{ data: never }>({
  dataType: () => 'context_span',
  fromDriver(): never {
    throw new TypeError('原文区间须经 to_jsonb 投影读取')
  },
})

export const contextEvidenceUnits = pgTable(
  'context_evidence_units',
  {
    workspaceId: uuid('workspace_id').notNull(),
    documentId: uuid('document_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    id: localId(),
    anchor: span('anchor').notNull(),
    exceptions: span('exceptions')
      .array()
      .notNull()
      .default(sql`'{}'`),
    headingPath: text('heading_path')
      .array()
      .notNull()
      .default(sql`'{}'`),
    exceptionsSha256: bytea('exceptions_sha256').notNull(),
  },
  (t) => [
    primaryKey({ name: 'context_evidence_units_pkey', columns: [t.workspaceId, t.id] }),
    unique('context_evidence_units_workspace_id_document_id_revision_id_key').on(
      t.workspaceId,
      t.documentId,
      t.revisionId,
      t.id,
    ),
    unique('context_unit_identity').on(
      t.workspaceId,
      t.documentId,
      t.revisionId,
      t.anchor,
      t.exceptionsSha256,
    ),
    foreignKey({
      name: 'context_evidence_units_workspace_id_document_id_revision_i_fkey',
      columns: [t.workspaceId, t.documentId, t.revisionId],
      foreignColumns: [
        contextRevisions.workspaceId,
        contextRevisions.documentId,
        contextRevisions.id,
      ],
    }),
  ],
)

export const contextChunks = pgTable(
  'context_chunks',
  {
    workspaceId: uuid('workspace_id').notNull(),
    documentId: uuid('document_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    buildId: uuid('build_id').notNull(),
    attempt: integer('attempt').notNull(),
    ordinal: integer('ordinal').notNull(),
    content: text('content').notNull(),
    anchor: span('anchor').notNull(),
    contentSha256: bytea('content_sha256').notNull(),
  },
  (t) => [
    primaryKey({
      name: 'context_chunks_pkey',
      columns: [t.workspaceId, t.buildId, t.attempt, t.ordinal, t.documentId, t.revisionId],
    }),
    foreignKey({
      name: 'context_chunks_workspace_id_document_id_revision_id_build__fkey',
      columns: [t.workspaceId, t.documentId, t.revisionId, t.buildId],
      foreignColumns: [
        contextBuilds.workspaceId,
        contextBuilds.documentId,
        contextBuilds.revisionId,
        contextBuilds.id,
      ],
    }),
    foreignKey({
      name: 'context_chunks_workspace_id_build_id_attempt_fkey',
      columns: [t.workspaceId, t.buildId, t.attempt],
      foreignColumns: [
        contextIndexAttempts.workspaceId,
        contextIndexAttempts.buildId,
        contextIndexAttempts.attempt,
      ],
    }),
    check('context_chunks_ordinal_check', sql`${t.ordinal}>=0`),
  ],
)

export const contextChunkUnits = pgTable(
  'context_chunk_units',
  {
    workspaceId: uuid('workspace_id').notNull(),
    documentId: uuid('document_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    buildId: uuid('build_id').notNull(),
    attempt: integer('attempt').notNull(),
    ordinal: integer('ordinal').notNull(),
    unitId: uuid('unit_id').notNull(),
  },
  (t) => [
    primaryKey({
      name: 'context_chunk_units_pkey',
      columns: [t.workspaceId, t.buildId, t.attempt, t.ordinal, t.unitId],
    }),
    foreignKey({
      name: 'context_chunk_units_workspace_id_build_id_attempt_ordinal__fkey',
      columns: [t.workspaceId, t.buildId, t.attempt, t.ordinal, t.documentId, t.revisionId],
      foreignColumns: [
        contextChunks.workspaceId,
        contextChunks.buildId,
        contextChunks.attempt,
        contextChunks.ordinal,
        contextChunks.documentId,
        contextChunks.revisionId,
      ],
    }).onDelete('cascade'),
    foreignKey({
      name: 'context_chunk_units_workspace_id_document_id_revision_id_u_fkey',
      columns: [t.workspaceId, t.documentId, t.revisionId, t.unitId],
      foreignColumns: [
        contextEvidenceUnits.workspaceId,
        contextEvidenceUnits.documentId,
        contextEvidenceUnits.revisionId,
        contextEvidenceUnits.id,
      ],
    }),
    index('context_chunk_units_unit_idx').on(t.workspaceId, t.unitId),
  ],
)

export const contextRepresentationIds = pgTable(
  'context_representation_ids',
  {
    workspaceId: uuid('workspace_id').notNull(),
    id: uuid('id').notNull(),
  },
  (t) => [primaryKey({ name: 'context_representation_ids_pkey', columns: [t.workspaceId, t.id] })],
)

export const contextRepresentations = pgTable(
  'context_representations',
  {
    workspaceId: uuid('workspace_id').notNull(),
    id: localId(),
    unitIds: uuid('unit_ids').array().notNull(),
    policyVersion: text('policy_version').notNull(),
    content: text('content').notNull(),
    tier: text('tier', { enum: ['summary'] })
      .notNull()
      .default('summary'),
    contentSha256: bytea('content_sha256').notNull(),
    retiredAt: pgInstant('retired_at'),
  },
  (t) => [
    primaryKey({ name: 'context_representations_pkey', columns: [t.workspaceId, t.id] }),
    foreignKey({
      name: 'context_representations_workspace_id_id_fkey',
      columns: [t.workspaceId, t.id],
      foreignColumns: [contextRepresentationIds.workspaceId, contextRepresentationIds.id],
    }),
    check('context_representations_unit_ids_check', sql`cardinality(${t.unitIds})>0`),
    check(
      'context_representations_policy_version_check',
      sql`context_nonblank(${t.policyVersion})`,
    ),
    check('context_representations_content_check', sql`context_nonblank(${t.content})`),
    check('context_representations_tier_check', sql`${t.tier}='summary'`),
    check('context_representations_retired_at_check', sql`isfinite(${t.retiredAt})`),
  ],
)

export const contextDependencies = pgTable(
  'context_dependencies',
  {
    workspaceId: uuid('workspace_id').notNull(),
    representationId: uuid('representation_id').notNull(),
    documentId: uuid('document_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    unitId: uuid('unit_id').notNull(),
  },
  (t) => [
    primaryKey({
      name: 'context_dependencies_pkey',
      columns: [t.workspaceId, t.representationId, t.unitId],
    }),
    foreignKey({
      name: 'context_dependencies_workspace_id_representation_id_fkey',
      columns: [t.workspaceId, t.representationId],
      foreignColumns: [contextRepresentations.workspaceId, contextRepresentations.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'context_dependencies_workspace_id_document_id_revision_id__fkey',
      columns: [t.workspaceId, t.documentId, t.revisionId, t.unitId],
      foreignColumns: [
        contextEvidenceUnits.workspaceId,
        contextEvidenceUnits.documentId,
        contextEvidenceUnits.revisionId,
        contextEvidenceUnits.id,
      ],
    }),
    index('context_dependencies_revision_idx').on(t.workspaceId, t.documentId, t.revisionId),
  ],
)

// 派生索引与不可变原件分开。只有同一尝试的全部片段写入后，组回执才随事务可见。
export const contextSearchGroups = pgTable(
  'context_search_groups',
  {
    workspaceId: uuid('workspace_id').notNull(),
    buildId: uuid('build_id').notNull(),
    attempt: integer('attempt').notNull(),
    format: text('format').notNull(),
    chunkCount: integer('chunk_count').notNull(),
    indexedAt: pgInstantNow('indexed_at'),
  },
  (t) => [
    primaryKey({
      name: 'context_search_groups_pkey',
      columns: [t.workspaceId, t.buildId, t.attempt],
    }),
    foreignKey({
      name: 'context_search_groups_attempt_fkey',
      columns: [t.workspaceId, t.buildId, t.attempt],
      foreignColumns: [
        contextIndexAttempts.workspaceId,
        contextIndexAttempts.buildId,
        contextIndexAttempts.attempt,
      ],
    }),
    check('context_search_groups_count_check', sql`${t.chunkCount}>0`),
    check('context_search_groups_format_check', sql`length(${t.format}) BETWEEN 1 AND 100`),
  ],
)

export const contextSearchChunks = pgTable(
  'context_search_chunks',
  {
    workspaceId: uuid('workspace_id').notNull(),
    buildId: uuid('build_id').notNull(),
    attempt: integer('attempt').notNull(),
    ordinal: integer('ordinal').notNull(),
    documentId: uuid('document_id').notNull(),
    revisionId: uuid('revision_id').notNull(),
    contentSha256: bytea('content_sha256').notNull(),
    terms: text('terms').array().notNull(),
  },
  (t) => [
    primaryKey({
      name: 'context_search_chunks_pkey',
      columns: [t.workspaceId, t.buildId, t.attempt, t.ordinal],
    }),
    foreignKey({
      name: 'context_search_chunks_group_fkey',
      columns: [t.workspaceId, t.buildId, t.attempt],
      foreignColumns: [
        contextSearchGroups.workspaceId,
        contextSearchGroups.buildId,
        contextSearchGroups.attempt,
      ],
    }).onDelete('cascade'),
    foreignKey({
      name: 'context_search_chunks_source_fkey',
      columns: [t.workspaceId, t.buildId, t.attempt, t.ordinal, t.documentId, t.revisionId],
      foreignColumns: [
        contextChunks.workspaceId,
        contextChunks.buildId,
        contextChunks.attempt,
        contextChunks.ordinal,
        contextChunks.documentId,
        contextChunks.revisionId,
      ],
    }),
    index('context_search_chunks_terms_idx').using('gin', t.terms),
    index('context_search_chunks_digest_idx').on(
      t.workspaceId,
      t.contentSha256,
      t.buildId,
      t.attempt,
      t.ordinal,
    ),
    check('context_search_chunks_digest_check', sql`octet_length(${t.contentSha256})=32`),
  ],
)

// 空间标识包含提供方、模型、版本、维度、预处理与归一化协议。每次切换保留旧空间。
export const contextVectorSpaces = pgTable(
  'context_vector_spaces',
  {
    workspaceId: uuid('workspace_id').notNull(),
    spaceId: text('space_id').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    version: text('version').notNull(),
    dimensions: integer('dimensions').notNull(),
    normalization: text('normalization').notNull(),
    createdAt: pgInstantNow('created_at'),
  },
  (t) => [
    primaryKey({ name: 'context_vector_spaces_pkey', columns: [t.workspaceId, t.spaceId] }),
    unique('context_vector_spaces_dimension_key').on(t.workspaceId, t.spaceId, t.dimensions),
    foreignKey({
      name: 'context_vector_spaces_workspace_fkey',
      columns: [t.workspaceId],
      foreignColumns: [contextWorkspaces.id],
    }),
    check(
      'context_vector_spaces_identity_check',
      sql`${t.spaceId} ~ '^[a-f0-9]{64}$'
      AND length(${t.provider}) BETWEEN 1 AND 80 AND length(${t.model}) BETWEEN 1 AND 200
      AND length(${t.version}) BETWEEN 1 AND 200 AND ${t.dimensions} BETWEEN 1 AND 2000
      AND ${t.normalization}='l2'`,
    ),
  ],
)

export const contextVectorBatches = pgTable(
  'context_vector_batches',
  {
    workspaceId: uuid('workspace_id').notNull(),
    spaceId: text('space_id').notNull(),
    id: localId(),
    buildId: uuid('build_id').notNull(),
    attempt: integer('attempt').notNull(),
    status: text('status').notNull(),
    size: integer('size').notNull(),
    startedAt: pgInstantNow('started_at'),
    leaseUntil: pgInstant('lease_until').notNull(),
    finishedAt: pgInstant('finished_at'),
    tokens: integer('tokens'),
    elapsedMs: integer('elapsed_ms'),
    truncated: integer('truncated'),
    costCny: numeric('cost_cny', { precision: 20, scale: 8 }),
  },
  (t) => [
    primaryKey({ name: 'context_vector_batches_pkey', columns: [t.workspaceId, t.spaceId, t.id] }),
    foreignKey({
      name: 'context_vector_batches_space_fkey',
      columns: [t.workspaceId, t.spaceId],
      foreignColumns: [contextVectorSpaces.workspaceId, contextVectorSpaces.spaceId],
    }),
    foreignKey({
      name: 'context_vector_batches_attempt_fkey',
      columns: [t.workspaceId, t.buildId, t.attempt],
      foreignColumns: [
        contextIndexAttempts.workspaceId,
        contextIndexAttempts.buildId,
        contextIndexAttempts.attempt,
      ],
    }),
    index('context_vector_batches_build_idx').on(t.workspaceId, t.buildId, t.attempt, t.spaceId),
    check(
      'context_vector_batches_state_check',
      sql`${t.status} IN ('claimed','dispatched','ready','failed','uncertain','discarded')
      AND ${t.size} BETWEEN 1 AND 64 AND ${t.leaseUntil}>${t.startedAt}
      AND (${t.finishedAt} IS NULL)=(${t.status} IN ('claimed','dispatched'))
      AND (${t.status}<>'ready' OR num_nonnulls(${t.tokens},${t.elapsedMs},${t.truncated},${t.costCny})=4)
      AND ${t.tokens}>=0 AND ${t.elapsedMs}>=0 AND ${t.truncated} BETWEEN 0 AND ${t.size} AND ${t.costCny}>=0`,
    ),
  ],
)

// 原生数组保留无扩展安装路径。启用 pgvector 后按空间创建固定维度的向量表达式索引。
export const contextEmbeddings = pgTable(
  'context_embeddings',
  {
    workspaceId: uuid('workspace_id').notNull(),
    spaceId: text('space_id').notNull(),
    contentSha256: bytea('content_sha256').notNull(),
    dimensions: integer('dimensions').notNull(),
    batchId: uuid('batch_id').notNull(),
    embedding: real('embedding').array(),
  },
  (t) => [
    primaryKey({
      name: 'context_embeddings_pkey',
      columns: [t.workspaceId, t.spaceId, t.contentSha256],
    }),
    foreignKey({
      name: 'context_embeddings_space_fkey',
      columns: [t.workspaceId, t.spaceId, t.dimensions],
      foreignColumns: [
        contextVectorSpaces.workspaceId,
        contextVectorSpaces.spaceId,
        contextVectorSpaces.dimensions,
      ],
    }),
    foreignKey({
      name: 'context_embeddings_batch_fkey',
      columns: [t.workspaceId, t.spaceId, t.batchId],
      foreignColumns: [
        contextVectorBatches.workspaceId,
        contextVectorBatches.spaceId,
        contextVectorBatches.id,
      ],
    }),
    index('context_embeddings_batch_idx').on(t.workspaceId, t.spaceId, t.batchId),
    check('context_embeddings_digest_check', sql`octet_length(${t.contentSha256})=32`),
    check(
      'context_embeddings_vector_check',
      sql`${t.embedding} IS NULL OR (
      cardinality(${t.embedding})=${t.dimensions} AND array_ndims(${t.embedding})=1
      AND array_lower(${t.embedding},1)=1 AND array_position(${t.embedding},NULL) IS NULL
      AND 1.00001>=ALL(${t.embedding}) AND -1.00001<=ALL(${t.embedding})
      AND NOT (0=ALL(${t.embedding})))`,
    ),
  ],
)
