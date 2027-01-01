// 供模块装配和部署复用。无连接、环境变量或部署角色名，未安装时不装配 SQL。
export function contextPushOptions(installed: boolean, isPush: boolean) {
  return installed && isPush ? { tablesFilter: '!context_adoptions' } : {}
}

const relations = [
  'context_workspaces',
  'context_collections',
  'context_documents',
  'context_collection_targets',
  'context_document_targets',
  'context_revisions',
  'context_adoptions',
  'context_builds',
  'context_publications',
  'context_build_stages',
  'context_index_attempts',
  'context_ready_builds',
  'context_evidence_units',
  'context_chunks',
  'context_chunk_units',
  'context_representation_ids',
  'context_representations',
  'context_dependencies',
  'context_search_groups',
  'context_search_chunks',
  'context_vector_spaces',
  'context_vector_batches',
  'context_embeddings',
]

const nonblank = 'context_nonblank(text)'
const spans = [
  'context_line_starts(text)',
  'context_span_text(bytea,integer[],public.context_span)',
]
const receipt = 'context_index_receipt(uuid,uuid,integer)'
const execute = {
  reader: [
    nonblank,
    ...spans,
    'context_span_text(text,public.context_span)',
    'context_audience_matches(uuid,uuid,uuid[],uuid[])',
    'context_read_summary(uuid,uuid[],uuid[],uuid[],uuid,uuid[])',
    'context_read_summary(uuid,uuid[],uuid[],uuid[],uuid,uuid[],timestamptz,timestamptz)',
    'context_lookup(uuid,uuid[],uuid[],uuid[],text,integer,timestamptz)',
    'context_search_chunks(uuid,uuid[],uuid[],uuid[],text,integer,timestamptz)',
    'context_visible_chunks(uuid,uuid[],uuid[],uuid[],timestamptz)',
    'context_chunks_by_keys(uuid,uuid[],uuid[],uuid[],jsonb,timestamptz)',
  ],
  source: [nonblank],
  // 仅更新时间列也会执行整行 CHECK，撤销与退役仍需非空校验函数。
  revoker: [nonblank],
  intake: [nonblank, 'context_request_build(uuid,uuid,uuid,uuid,text,text,text,bytea,uuid)'],
  worker: [
    ...spans,
    receipt,
    'context_claim_stage(uuid,uuid,text)',
    'context_ack_stage(uuid,uuid,text,integer,text,bytea,text)',
    'context_ack_index(uuid,uuid,integer,bigint,bytea,bigint,bytea)',
    'context_write_units(uuid,uuid,uuid,jsonb)',
    'context_write_chunks(uuid,uuid,uuid,uuid,integer,jsonb)',
  ],
  publisher: [nonblank, receipt, 'context_publish_build(uuid,uuid,uuid,bigint,integer)'],
  summary: [nonblank],
  retirer: [nonblank],
  cleanup: [],
}

// 触发器不作为服务调用入口。新函数、重载或关系漏列时，独立参照库的目录检查须失败。
const functions = [
  ...new Set(Object.values(execute).flat()),
  'context_guard_revision()',
  'context_guard_adoption()',
  'context_guard_identity()',
  'context_prepare_span()',
  'context_guard_spans()',
  'context_guard_coverage()',
  'context_check_attempt()',
  'context_guard_representation_id()',
  'context_guard_representation()',
  'context_project_dependencies()',
  'context_guard_dependency()',
]

function objects(names: string[]) {
  return names.map((name) => `public.${name}`).join(', ')
}

// regclass / regprocedure 强制解析完整对象名，任何缺项均中止，不能悄悄跳过。
const declarations = `
  target text;
  owner_id oid := (SELECT oid FROM pg_roles WHERE rolname=current_user);
  relation_ids regclass[] := ARRAY[${relations.map((name) => `'public.${name}'`).join(',')}];
  function_ids regprocedure[] := ARRAY[${functions.map((name) => `'public.${name}'`).join(',')}];`
const checkOwner = `
  IF EXISTS (SELECT FROM pg_class WHERE oid=ANY(relation_ids) AND relowner<>owner_id)
    OR EXISTS (SELECT FROM pg_proc WHERE oid=ANY(function_ids) AND proowner<>owner_id)
    OR EXISTS (SELECT FROM pg_type WHERE oid='public.context_span'::regtype AND typowner<>owner_id)
    THEN RAISE EXCEPTION '必须使用上下文对象的所有者执行授权'; END IF;`
const grantees = `
  WITH permissions AS (
    SELECT relacl AS acl FROM pg_class WHERE oid=ANY(relation_ids)
    UNION ALL SELECT attacl FROM pg_attribute WHERE attrelid=ANY(relation_ids)
    UNION ALL SELECT proacl FROM pg_proc WHERE oid=ANY(function_ids)
    UNION ALL SELECT typacl FROM pg_type WHERE oid='public.context_span'::regtype
  )
  SELECT DISTINCT grantee FROM permissions CROSS JOIN LATERAL aclexplode(acl)
  WHERE grantee <> 0 AND grantee <> owner_id`

function revoke(filter: string) {
  return `
  FOR target IN
    SELECT 'PUBLIC' UNION SELECT format('%I',rolname) FROM pg_roles
    WHERE oid <> owner_id AND ${filter}
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE ${objects(relations)} FROM %s', target);
    EXECUTE format('REVOKE ALL ON FUNCTION ${objects(functions)} FROM %s', target);
    EXECUTE format('REVOKE ALL ON TYPE public.context_span FROM %s', target);
  END LOOP;`
}

/** 仅用于首次建对象的事务，收回包括部署环境默认授权在内的全部非所有者权限。 */
export const contextLockdownSql = `DO $$ DECLARE${declarations}
BEGIN${checkOwner}${revoke(`oid IN (${grantees})`)}
END $$;`

const ready = [
  'SELECT (workspace_id,document_id,revision_id,id,publish_seq,released_at) ON public.context_builds',
  'SELECT (workspace_id,build_id,stage,status,attempt,target,result_sha256) ON public.context_build_stages',
  'SELECT ON public.context_index_attempts, public.context_ready_builds',
]
const tables = {
  reader: [
    ...ready,
    'SELECT ON public.context_search_groups, public.context_search_chunks, public.context_vector_spaces, public.context_embeddings',
    'SELECT (workspace_id,space_id,id,build_id,attempt,status,size,started_at,lease_until,finished_at,tokens,elapsed_ms,truncated,cost_cny) ON public.context_vector_batches',
    'SELECT (parser_version,splitter_version) ON public.context_builds',
    'SELECT (id,is_default) ON public.context_workspaces',
    'SELECT (workspace_id,id,collection_id,audience,enabled,classification,egress_policy_id,policy_epoch) ON public.context_documents',
    'SELECT (workspace_id,id,audience,classification,egress_policy_id,policy_epoch) ON public.context_collections',
    'SELECT (workspace_id,document_id,active_build_id,desired_build_id) ON public.context_publications',
    'SELECT (workspace_id,collection_id,audience,target_id) ON public.context_collection_targets',
    'SELECT (workspace_id,document_id,audience,target_id) ON public.context_document_targets',
    'SELECT (workspace_id,document_id,id,revision_no,title,body,source_map,valid_from,valid_to,recorded_at,revoked_at) ON public.context_revisions',
    'SELECT (workspace_id,id,unit_ids,content,retired_at) ON public.context_representations',
    'SELECT (workspace_id,representation_id,unit_id) ON public.context_dependencies',
    'SELECT ON public.context_adoptions, public.context_chunks, public.context_chunk_units, public.context_evidence_units',
  ],
  source: [
    'SELECT (id,name,is_default), INSERT (name,is_default), UPDATE (name,is_default) ON public.context_workspaces',
    'SELECT (workspace_id,id,name,owner_id,department_id,classification,egress_policy_id,audience,policy_epoch), INSERT (workspace_id,name,owner_id,department_id,classification,egress_policy_id,audience), UPDATE (name,owner_id,department_id,classification,egress_policy_id,audience,policy_epoch) ON public.context_collections',
    'SELECT (workspace_id,id,collection_id,owner_id,department_id,classification,egress_policy_id,audience,enabled,policy_epoch), INSERT (workspace_id,collection_id,owner_id,department_id,classification,egress_policy_id,audience), UPDATE (owner_id,department_id,classification,egress_policy_id,audience,enabled,policy_epoch) ON public.context_documents',
    'SELECT (workspace_id,collection_id,audience,target_id), INSERT (workspace_id,collection_id,audience,target_id), DELETE ON public.context_collection_targets',
    'SELECT (workspace_id,document_id,audience,target_id), INSERT (workspace_id,document_id,audience,target_id), DELETE ON public.context_document_targets',
    'SELECT (workspace_id,document_id,id,revision_no,recorded_at), INSERT (workspace_id,document_id,revision_no,supersedes_id,title,body,valid_from,valid_to,source_bytes,source_map) ON public.context_revisions',
  ],
  revoker: [
    'SELECT (workspace_id,collection_id,target_id), DELETE ON public.context_collection_targets',
    'SELECT (workspace_id,document_id,target_id), DELETE ON public.context_document_targets',
    'SELECT (workspace_id,document_id,id,revoked_at), UPDATE (revoked_at) ON public.context_revisions',
  ],
  intake: [
    // FOR UPDATE 至少需要一列 UPDATE。不授予 enabled、受众或当前指针的写权。
    'SELECT (workspace_id,id), UPDATE (id) ON public.context_documents',
    'SELECT, INSERT (workspace_id,document_id,revision_id,id,publish_seq,actor_id,request_key,request_sha256,parser_version,splitter_version,config_sha256) ON public.context_builds',
    'INSERT (workspace_id,build_id,stage) ON public.context_build_stages',
    'SELECT (workspace_id,document_id,desired_build_id,publish_seq), INSERT (workspace_id,document_id,desired_build_id,publish_seq), UPDATE (desired_build_id,publish_seq) ON public.context_publications',
  ],
  worker: [
    'SELECT, INSERT, DELETE ON public.context_search_groups',
    'SELECT, INSERT ON public.context_search_chunks, public.context_vector_spaces',
    'SELECT, INSERT, UPDATE (status,finished_at,tokens,elapsed_ms,truncated,cost_cny) ON public.context_vector_batches',
    'SELECT, INSERT, UPDATE (embedding), DELETE ON public.context_embeddings',
    'SELECT (workspace_id,id,collection_id,classification,egress_policy_id,enabled,policy_epoch) ON public.context_documents',
    'SELECT (workspace_id,id,classification,egress_policy_id,policy_epoch) ON public.context_collections',
    'SELECT (workspace_id,build_id,attempt) ON public.context_index_attempts',
    'SELECT (workspace_id,id,document_id,revision_id,publish_seq,actor_id,parser_version,splitter_version,config_sha256,released_at) ON public.context_builds',
    'SELECT (workspace_id,document_id,desired_build_id,active_build_id) ON public.context_publications',
    'SELECT ON public.context_revisions',
    'SELECT, UPDATE (status,attempt,lease_until,failure_kind,result_sha256) ON public.context_build_stages',
    'INSERT ON public.context_index_attempts',
    'SELECT, INSERT (workspace_id,document_id,revision_id,anchor,exceptions,heading_path) ON public.context_evidence_units',
    'SELECT, INSERT (workspace_id,document_id,revision_id,build_id,attempt,ordinal,content,anchor) ON public.context_chunks',
    'SELECT (workspace_id,build_id,attempt,ordinal,unit_id), INSERT ON public.context_chunk_units',
  ],
  publisher: [
    ...ready,
    'SELECT (workspace_id,id,enabled), UPDATE (id) ON public.context_documents',
    'SELECT (workspace_id,document_id,id,recorded_at,valid_from,valid_to,revoked_at), UPDATE (id) ON public.context_revisions',
    'SELECT, INSERT (workspace_id,document_id,revision_id,accepted_at), UPDATE (replaced_at) ON public.context_adoptions',
    'SELECT (workspace_id,document_id,desired_build_id,publish_seq,active_build_id), UPDATE (active_build_id,active_seq) ON public.context_publications',
    'SELECT (workspace_id,build_id,attempt,ordinal,content,anchor,content_sha256) ON public.context_chunks',
    'SELECT (workspace_id,build_id,attempt,ordinal,unit_id) ON public.context_chunk_units',
    'UPDATE (target) ON public.context_build_stages',
    'UPDATE (released_at) ON public.context_builds',
  ],
  summary: [
    // 触发器按调用者权限登记版本、核对单元并投影依赖。
    'SELECT (workspace_id,id,unit_ids), INSERT (workspace_id,unit_ids,policy_version,content) ON public.context_representations',
    'SELECT (workspace_id,document_id,revision_id,id) ON public.context_evidence_units',
    'INSERT (workspace_id,id) ON public.context_representation_ids',
    'INSERT (workspace_id,representation_id,document_id,revision_id,unit_id) ON public.context_dependencies',
  ],
  retirer: [
    'SELECT (workspace_id,document_id,revision_id,representation_id) ON public.context_dependencies',
    'SELECT (workspace_id,id,retired_at), UPDATE (retired_at) ON public.context_representations',
  ],
  cleanup: [
    // 删除触发器共享锁定阶段。target 为存储生成列，不能直接设置目标。
    'SELECT, UPDATE (target) ON public.context_build_stages',
    'SELECT (workspace_id,document_id,active_build_id,desired_build_id) ON public.context_publications',
    'SELECT (workspace_id,build_id,attempt,ordinal), DELETE ON public.context_chunks',
    'SELECT (workspace_id,id,retired_at), DELETE ON public.context_representations',
  ],
}

type ContextRoles = { app: string } & Partial<Record<keyof typeof tables, string>>

function literal(value: string) {
  return `E'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
}

const capabilities = Object.keys(tables) as (keyof typeof tables)[]

function roleNames(roles: ContextRoles) {
  const names = [roles.app]
  for (const key of capabilities) {
    const name = roles[key]
    if (name !== undefined) {
      names.push(name)
    }
  }
  if (
    names.some((name) => !name.trim() || name.includes('\0')) ||
    new Set(names).size !== names.length
  ) {
    throw new Error('上下文应用和各服务须使用独立的非空角色名')
  }
  return names
}

/** 首次绑定显式传 null，重绑传上次成功部署的完整映射。只接管两份映射中的专用角色。 */
export function contextRoleSql(roles: ContextRoles, previous: ContextRoles | null) {
  const names = roleNames(roles)
  // 仅限制新绑定。旧映射仍按原名撤回，以便迁出历史账号。
  if (names.some((name) => !/^[a-zA-Z_][a-zA-Z_0-9]{0,62}$/.test(name) || name === 'none')) {
    throw new Error('上下文角色名须为不超过 63 字符的英文标识符，且不能为 none')
  }
  const managed = new Set([...names, ...(previous === null ? [] : roleNames(previous))])
  const grants: string[] = []
  for (const key of capabilities) {
    const name = roles[key]
    if (name === undefined) {
      continue
    }
    const permissions = [...tables[key]]
    if (execute[key].length) {
      permissions.push(`EXECUTE ON FUNCTION ${objects(execute[key])}`)
    }
    for (const permission of permissions) {
      grants.push(`GRANT ${permission} TO "${name.replaceAll('"', '""')}";`)
    }
  }
  // 角色名按原文查找，禁止标识符截断、角色继承或 SET ROLE 合并能力。
  const body = `
    DECLARE${declarations}
      names text[] := ARRAY[${names.map(literal).join(',')}];
      managed text[] := ARRAY[${[...managed].map(literal).join(',')}];
    BEGIN
      ${checkOwner}
      IF (SELECT count(*) FROM pg_roles r
          WHERE r.rolname::text = ANY(managed)
            AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb)
            AND has_schema_privilege(r.oid, 'public', 'USAGE')
            AND NOT has_schema_privilege(r.oid, 'public', 'CREATE')
            AND NOT pg_has_role(r.oid, current_user, 'MEMBER')
            AND NOT pg_has_role(r.oid, 'pg_read_all_data', 'MEMBER')
            AND NOT pg_has_role(r.oid, 'pg_write_all_data', 'MEMBER')
            AND NOT EXISTS (SELECT FROM pg_roles other WHERE other.rolname::text = ANY(names)
              AND other.oid <> r.oid AND pg_has_role(r.oid,other.oid,'MEMBER'))
          ) <> cardinality(managed)
        THEN RAISE EXCEPTION '上下文角色缺失、权限过高或角色未隔离'; END IF;
      ${revoke('rolname::text = ANY(managed)')}
      IF EXISTS (SELECT FROM pg_roles r CROSS JOIN (${grantees}) external_acl
          WHERE r.rolname::text = ANY(managed) AND pg_has_role(r.oid,grantee,'MEMBER'))
        THEN RAISE EXCEPTION '上下文角色可通过外部授权取得模块权限'; END IF;
      ${grants.join('\n')}
    END`
  return `DO ${literal(body)};`
}

function isRoleMapping(value: unknown): value is ContextRoles {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.hasOwn(value, 'app') &&
    Object.entries(value).every(
      ([key, role]) => (key === 'app' || Object.hasOwn(tables, key)) && typeof role === 'string',
    )
  )
}

/** 文件须显式区分首次部署和重绑，拒绝拼错的能力名或额外账号。 */
export function contextBindingSql(input: unknown) {
  if (
    typeof input !== 'object' ||
    input === null ||
    !('next' in input) ||
    !('previous' in input) ||
    Object.keys(input).length !== 2 ||
    !isRoleMapping(input.next) ||
    !(input.previous === null || isRoleMapping(input.previous))
  ) {
    throw new Error('请提供含 app 的 next 角色映射，以及上次完整映射 previous（首次为 null）。')
  }
  return contextRoleSql(input.next, input.previous)
}
