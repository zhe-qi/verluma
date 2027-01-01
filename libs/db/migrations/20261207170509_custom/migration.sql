CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
-- 搜索索引依赖上一步安装的扩展，此时初始迁移中的用户表仍为空表。
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX "user_live_search_idx" ON "user" USING gin ("name" gin_trgm_ops,"username" gin_trgm_ops,"email" gin_trgm_ops) WHERE "deleted_at" IS NULL;
--> statement-breakpoint
-- 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。
ALTER TABLE "rls_opt_in_records" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- module:enterprise-identity
ALTER TABLE "enterprise_connectors" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "enterprise_identities" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "enterprise_sync_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- endmodule
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  -- 仅当本次 UPDATE 未显式改写 updated_at 时补 now()，保留应用层与种子显式赋值的确定性。
  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at = now();
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'updated_at'
      -- 不参与触发器的表由各模块 manifest 的 guardExempt 声明，生成时按安装结果展开。
      AND table_name NOT IN ('ai_conversations', 'ai_tool_executions')
  LOOP
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
      t || '_set_updated_at', t
    );
  END LOOP;
END $$;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
ALTER TABLE public.context_adoptions ADD EXCLUDE USING gist (
    workspace_id WITH =, document_id WITH =, tstzrange(accepted_at, replaced_at, '[)') WITH &&
  );
--> statement-breakpoint
CREATE FUNCTION public.context_audience_matches(
  p_workspace_id uuid, p_document_id uuid, p_role_ids uuid[], p_department_ids uuid[]
) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.context_documents d
    JOIN public.context_collections c ON (c.workspace_id, c.id) = (d.workspace_id, d.collection_id)
    WHERE (d.workspace_id, d.id) = (p_workspace_id, p_document_id)
      AND (c.audience = 'all' OR EXISTS (
        SELECT FROM public.context_collection_targets t
        WHERE (t.workspace_id, t.collection_id) = (c.workspace_id, c.id)
          AND ((t.audience = 'roles' AND t.target_id = ANY(p_role_ids))
            OR (t.audience = 'departments' AND t.target_id = ANY(p_department_ids)))
      ))
      AND (d.audience = 'inherit' OR EXISTS (
        SELECT FROM public.context_document_targets t
        WHERE (t.workspace_id, t.document_id) = (d.workspace_id, d.id)
          AND ((t.audience = 'roles' AND t.target_id = ANY(p_role_ids))
            OR (t.audience = 'departments' AND t.target_id = ANY(p_department_ids)))
      ))
  )
$$;
--> statement-breakpoint
CREATE FUNCTION public.context_guard_revision() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.supersedes_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM public.context_revisions r
      WHERE (r.workspace_id, r.document_id, r.id) = (NEW.workspace_id, NEW.document_id, NEW.supersedes_id)
        AND r.revision_no < NEW.revision_no AND r.recorded_at <= NEW.recorded_at
    ) THEN
      RAISE check_violation USING MESSAGE = '纠正只能指向同一文档的更早修订';
    END IF;
    NEW.content_sha256 := sha256(convert_to(NEW.body, 'UTF8'));
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    -- 只在比较用的旧行副本上对齐撤销时间，其他列（含以后新增的列）必须完全一致。
    OLD.revoked_at := NEW.revoked_at;
    IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
  END IF;
  RAISE check_violation USING MESSAGE = '修订不可改写或删除，只允许撤销一次';
END $$;
--> statement-breakpoint
CREATE TRIGGER context_revisions_guard BEFORE INSERT OR UPDATE OR DELETE ON public.context_revisions
  FOR EACH ROW EXECUTE FUNCTION public.context_guard_revision();
--> statement-breakpoint
CREATE FUNCTION public.context_guard_adoption() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  recorded timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT r.recorded_at INTO recorded FROM public.context_revisions r
      WHERE (r.workspace_id, r.document_id, r.id) = (NEW.workspace_id, NEW.document_id, NEW.revision_id);
    IF NOT FOUND THEN
      RAISE foreign_key_violation USING MESSAGE = '采纳修订必须已在同一空间和文档入库';
    END IF;
    IF recorded > NEW.accepted_at THEN
      RAISE check_violation USING MESSAGE = '采纳时间不得早于入库时间';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.replaced_at IS NULL AND NEW.replaced_at IS NOT NULL THEN
    OLD.replaced_at := NEW.replaced_at;
    IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
  END IF;
  RAISE check_violation USING MESSAGE = '采纳历史不可改写或删除，只允许关闭一次';
END $$;
--> statement-breakpoint
CREATE TRIGGER context_adoptions_guard BEFORE INSERT OR UPDATE OR DELETE ON public.context_adoptions
  FOR EACH ROW EXECUTE FUNCTION public.context_guard_adoption();
--> statement-breakpoint
CREATE FUNCTION context_guard_identity() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'context_documents' THEN
    IF (NEW.workspace_id,NEW.id) IS DISTINCT FROM (OLD.workspace_id,OLD.id) THEN
      RAISE check_violation USING MESSAGE='文档标识不可修改';
    END IF;
  ELSIF (NEW.workspace_id,NEW.build_id,NEW.stage) IS DISTINCT FROM (OLD.workspace_id,OLD.build_id,OLD.stage)
      OR OLD.status IN ('done','failed') OR NEW.attempt < OLD.attempt THEN
    RAISE check_violation USING MESSAGE='阶段标识与终态不可修改，尝试序号不得回退';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER context_document_identity BEFORE UPDATE OF workspace_id,id ON context_documents
  FOR EACH ROW EXECUTE FUNCTION context_guard_identity();
--> statement-breakpoint
CREATE TRIGGER context_stage_identity BEFORE UPDATE ON context_build_stages
  FOR EACH ROW EXECUTE FUNCTION context_guard_identity();
--> statement-breakpoint
CREATE FUNCTION context_request_build(
  w uuid, d uuid, r uuid, actor uuid, k text, parser text, splitter text, config bytea,
  new_id uuid DEFAULT uuidv7()
) RETURNS TABLE(build_id uuid, publish_seq bigint, created boolean) LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  fingerprint bytea := sha256(convert_to(jsonb_build_array(r, parser, splitter, encode(config, 'hex'))::text, 'UTF8'));
  previous context_builds%ROWTYPE;
BEGIN
  PERFORM 1 FROM context_documents WHERE workspace_id = w AND id = d FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '文档不存在'; END IF;
  SELECT * INTO previous FROM context_builds
    WHERE (workspace_id, document_id, actor_id, request_key) = (w, d, actor, k);
  IF FOUND THEN
    IF previous.request_sha256 <> fingerprint THEN
      RAISE EXCEPTION '同一请求键的构建参数不一致' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY SELECT previous.id, previous.publish_seq, false;
    RETURN;
  END IF;

  SELECT coalesce((SELECT p.publish_seq FROM context_publications p
    WHERE (p.workspace_id, p.document_id) = (w, d)), 0) + 1 INTO publish_seq;
  INSERT INTO context_builds (workspace_id, document_id, revision_id, id, publish_seq,
    actor_id, request_key, request_sha256, parser_version, splitter_version, config_sha256)
    VALUES (w, d, r, new_id, publish_seq, actor, k, fingerprint, parser, splitter, config);
  INSERT INTO context_build_stages (workspace_id, build_id, stage)
    VALUES (w, new_id, 'parse'), (w, new_id, 'index');
  INSERT INTO context_publications (workspace_id, document_id, desired_build_id, publish_seq)
    VALUES (w, d, new_id, publish_seq)
    ON CONFLICT (workspace_id, document_id) DO UPDATE
    SET desired_build_id = excluded.desired_build_id, publish_seq = excluded.publish_seq;
  RETURN QUERY SELECT new_id, publish_seq, true;
END $$;
--> statement-breakpoint
CREATE FUNCTION context_claim_stage(w uuid, b uuid, step text)
RETURNS SETOF context_build_stages ROWS 1 LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE claimed context_build_stages%ROWTYPE;
BEGIN
  -- 等锁时间不计入新租期，拿锁后再检查是否可领取。
  PERFORM 1 FROM context_build_stages WHERE (workspace_id, build_id, stage) = (w, b, step) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE context_build_stages s
    SET status = 'running', attempt = s.attempt + 1, failure_kind = NULL,
        lease_until = clock_timestamp() + interval '1 minute'
    WHERE (s.workspace_id, s.build_id, s.stage) = (w, b, step)
      AND (s.status IN ('pending', 'retryable') OR (s.status = 'running' AND s.lease_until <= clock_timestamp()))
      AND (step = 'parse' OR EXISTS (SELECT FROM context_build_stages p
        WHERE (p.workspace_id, p.build_id, p.stage, p.status) = (w, b, 'parse', 'done')))
    RETURNING s.* INTO claimed;
  IF NOT FOUND THEN RETURN; END IF;
  IF step = 'index' THEN
    INSERT INTO context_index_attempts VALUES (w, b, claimed.attempt);
  END IF;
  RETURN NEXT claimed;
END $$;
--> statement-breakpoint
CREATE FUNCTION context_ack_stage(w uuid, b uuid, step text, n integer, outcome text,
  digest bytea DEFAULT NULL, failure text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF step = 'index' AND outcome = 'done' THEN RETURN false; END IF;
  PERFORM 1 FROM context_build_stages WHERE (workspace_id, build_id, stage) = (w, b, step) FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE context_build_stages SET status = outcome, result_sha256 = digest, failure_kind = failure,
    lease_until = CASE WHEN outcome = 'running' THEN clock_timestamp() + interval '1 minute' END
    WHERE (workspace_id, build_id, stage, attempt) = (w, b, step, n)
      AND status = 'running' AND lease_until > clock_timestamp();
  RETURN FOUND;
END $$;
--> statement-breakpoint
CREATE FUNCTION context_index_receipt(w uuid, b uuid, n integer)
RETURNS TABLE(chunk_count bigint, content_sha256 bytea, mapping_count bigint, mapping_sha256 bytea, result_sha256 bytea)
LANGUAGE plpgsql STABLE ROWS 1 SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RETURN QUERY
    WITH chunks AS (
      SELECT count(*) AS total, sha256(string_agg(
        int4send(k.ordinal) || int4send((k.anchor).start_offset) || int4send((k.anchor).end_offset)
        || int4send((k.anchor).start_line) || int4send((k.anchor).end_line) || k.content_sha256,
        ''::bytea ORDER BY k.ordinal)) AS digest
      FROM context_chunks k WHERE (k.workspace_id, k.build_id, k.attempt) = (w, b, n)
      HAVING count(*) > 0 AND bool_and(k.content_sha256 = sha256(convert_to(k.content, 'UTF8')))
    ), mappings AS (
      SELECT count(*) AS total, count(DISTINCT m.ordinal) AS covered,
        sha256(string_agg(int4send(m.ordinal) || uuid_send(m.unit_id),
          ''::bytea ORDER BY m.ordinal, m.unit_id)) AS digest
      FROM context_chunk_units m WHERE (m.workspace_id, m.build_id, m.attempt) = (w, b, n)
    )
    SELECT k.total, k.digest, m.total, m.digest,
      sha256(int8send(k.total) || k.digest || int8send(m.total) || m.digest)
    FROM chunks k JOIN mappings m ON m.covered = k.total;
END $$;
--> statement-breakpoint
CREATE FUNCTION context_ack_index(w uuid, b uuid, n integer,
  expected_chunks bigint, expected_content_sha256 bytea, expected_mappings bigint, expected_mapping_sha256 bytea)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  deadline timestamptz;
  digest bytea;
BEGIN
  -- 事务级旧快照可能漏掉刚结束的并行批次，不能用于核对。
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN RETURN false; END IF;
  SELECT lease_until INTO deadline FROM context_build_stages
    WHERE (workspace_id, build_id, stage, attempt, status) = (w, b, 'index', n, 'running') FOR UPDATE;
  IF NOT FOUND OR deadline <= clock_timestamp() THEN RETURN false; END IF;
  SELECT x.result_sha256 INTO digest FROM context_index_receipt(w, b, n) x
    WHERE (x.chunk_count, x.content_sha256, x.mapping_count, x.mapping_sha256)
      = (expected_chunks, expected_content_sha256, expected_mappings, expected_mapping_sha256);
  IF NOT FOUND THEN RETURN false; END IF;
  -- 校验期间也可能过期。
  UPDATE context_build_stages SET status = 'done', result_sha256 = digest, lease_until = NULL
    WHERE (workspace_id, build_id, stage, attempt, status) = (w, b, 'index', n, 'running')
      AND lease_until > clock_timestamp();
  RETURN FOUND;
END $$;
--> statement-breakpoint
CREATE FUNCTION context_publish_build(w uuid, d uuid, b uuid, seq bigint, n integer)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  candidate record;
  digest bytea;
  current_adoption context_adoptions%ROWTYPE;
  switched_at timestamptz;
BEGIN
  PERFORM 1 FROM context_documents WHERE workspace_id = w AND id = d AND enabled FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT r.id, r.recorded_at, r.valid_from, r.valid_to INTO candidate
    FROM context_publications p
    JOIN context_ready_builds x ON (x.workspace_id, x.document_id, x.id, x.publish_seq)
      = (p.workspace_id, p.document_id, p.desired_build_id, p.publish_seq)
    JOIN context_revisions r ON (r.workspace_id, r.document_id, r.id) = (w, d, x.revision_id)
    WHERE (p.workspace_id, p.document_id, p.desired_build_id, p.publish_seq, x.attempt) = (w, d, b, seq, n)
      AND p.active_build_id IS DISTINCT FROM b AND r.revoked_at IS NULL
    FOR UPDATE OF p FOR SHARE OF r;
  IF NOT FOUND THEN RETURN false; END IF;
  -- 旧版仅凭处理器声明即可完成。切换前重新核对实际产物，缺失或变化时保留原采纳和指针。
  SELECT result_sha256 INTO digest FROM context_build_stages
    WHERE (workspace_id, build_id, stage, attempt, status) = (w, b, 'index', n, 'done') FOR UPDATE;
  IF NOT FOUND OR digest IS DISTINCT FROM (SELECT result_sha256 FROM context_index_receipt(w, b, n))
    THEN RETURN false; END IF;
  SELECT * INTO current_adoption FROM context_adoptions
    WHERE workspace_id = w AND document_id = d AND replaced_at IS NULL FOR UPDATE;
  switched_at := clock_timestamp();
  IF candidate.recorded_at > switched_at OR candidate.valid_from > switched_at OR candidate.valid_to <= switched_at
    OR current_adoption.accepted_at > switched_at THEN RETURN false; END IF;
  IF current_adoption.revision_id IS DISTINCT FROM candidate.id THEN
    -- 不生成零长度采纳，也不抢占已登记的后续区间。等时钟推进后可重试。
    IF current_adoption.accepted_at = switched_at OR EXISTS (
      SELECT FROM context_adoptions WHERE workspace_id=w AND document_id=d AND replaced_at > switched_at
    ) THEN RETURN false; END IF;
    UPDATE context_adoptions SET replaced_at = switched_at
      WHERE workspace_id = w AND document_id = d AND replaced_at IS NULL;
    INSERT INTO context_adoptions (workspace_id, document_id, revision_id, accepted_at)
      VALUES (w, d, candidate.id, switched_at);
  END IF;
  UPDATE context_publications SET active_build_id = b, active_seq = seq
    WHERE workspace_id = w AND document_id = d;
  RETURN true;
END $$;
--> statement-breakpoint
CREATE FUNCTION context_line_starts(body text) RETURNS integer[]
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT ARRAY[0] || ARRAY(
    SELECT sum(octet_length(convert_to(line, 'UTF8')) + 1) OVER (ORDER BY n)::integer
    FROM string_to_table(body, E'\n') WITH ORDINALITY AS lines(line, n) ORDER BY n
  )
$$;
--> statement-breakpoint
CREATE FUNCTION context_span_text(raw bytea, starts integer[], s context_span) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF raw IS NULL OR NOT (s IS NOT NULL) OR s.start_offset < 0
    OR s.start_offset >= s.end_offset OR s.end_offset > octet_length(raw) THEN
    RAISE check_violation USING MESSAGE = '原文区间为空、缺字段或越界';
  END IF;
  IF s.start_line < 1 OR s.end_line < s.start_line OR s.end_line >= cardinality(starts) THEN
    RAISE check_violation USING MESSAGE = '行号与原文区间不符';
  END IF;
  -- 分别检查首字节和末字节所在的行。只解码命中区间，截断 UTF-8 字符会报错。
  IF (s.start_offset >= starts[s.start_line] AND s.start_offset < starts[s.start_line + 1]
      AND s.end_offset > starts[s.end_line] AND s.end_offset <= starts[s.end_line + 1]) IS NOT TRUE THEN
    RAISE check_violation USING MESSAGE = '行号与原文区间不符';
  END IF;
  RETURN convert_from(substring(raw FROM s.start_offset + 1 FOR s.end_offset - s.start_offset), 'UTF8');
END $$;
--> statement-breakpoint
CREATE FUNCTION context_span_text(body text, s context_span) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT context_span_text(convert_to(body, 'UTF8'), context_line_starts(body), s)
$$;
--> statement-breakpoint
CREATE FUNCTION context_prepare_span() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE check_violation USING MESSAGE = '证据单元和检索正文不可改写';
  END IF;
  IF TG_TABLE_NAME = 'context_chunks' THEN
    NEW.content_sha256 := sha256(convert_to(NEW.content, 'UTF8'));
  ELSE
    IF NEW.exceptions <> ARRAY(SELECT DISTINCT s FROM unnest(NEW.exceptions) s
        WHERE s IS NOT NULL AND s <> NEW.anchor ORDER BY s) THEN
      RAISE check_violation USING MESSAGE = '例外必须排序去重且不含主锚点';
    END IF;
    -- 规范数组只含四整数元组。唯一索引兜住并发重复，指纹相同时仍核对完整集合。
    NEW.exceptions_sha256 := sha256(convert_to(NEW.exceptions::text, 'UTF8'));
    IF EXISTS (SELECT FROM context_evidence_units u
        WHERE (u.workspace_id, u.document_id, u.revision_id, u.anchor, u.exceptions_sha256)
          = (NEW.workspace_id, NEW.document_id, NEW.revision_id, NEW.anchor, NEW.exceptions_sha256)
          AND u.exceptions IS DISTINCT FROM NEW.exceptions) THEN
      RAISE check_violation USING MESSAGE = '例外指纹冲突，禁止复用单元';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER context_unit_guard BEFORE INSERT OR UPDATE OR DELETE ON context_evidence_units
  FOR EACH ROW EXECUTE FUNCTION context_prepare_span();
--> statement-breakpoint
CREATE TRIGGER context_chunk_guard BEFORE INSERT OR UPDATE ON context_chunks
  FOR EACH ROW EXECUTE FUNCTION context_prepare_span();
--> statement-breakpoint
CREATE FUNCTION context_guard_spans() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  item record;
  revision context_revisions%ROWTYPE;
  raw bytea;
  starts integer[];
  excerpt text;
BEGIN
  FOR item IN SELECT * FROM inserted ORDER BY workspace_id, document_id, revision_id LOOP
    IF raw IS NULL OR (item.workspace_id, item.document_id, item.revision_id)
        <> (revision.workspace_id, revision.document_id, revision.id) THEN
      SELECT r.* INTO STRICT revision FROM context_revisions r
        WHERE (r.workspace_id, r.document_id, r.id) = (item.workspace_id, item.document_id, item.revision_id);
      raw := convert_to(revision.body, 'UTF8');
      starts := context_line_starts(revision.body);
    END IF;
    excerpt := context_span_text(raw, starts, item.anchor);
    IF TG_TABLE_NAME = 'context_chunks' THEN
      IF convert_to(item.content, 'UTF8') <> convert_to(excerpt, 'UTF8') THEN
        RAISE check_violation USING MESSAGE = '片段并非所标原文';
      END IF;
    ELSE
      PERFORM context_span_text(raw, starts, s) FROM unnest(item.exceptions) s;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER context_check_units AFTER INSERT ON context_evidence_units
  REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION context_guard_spans();
--> statement-breakpoint
CREATE TRIGGER context_check_chunks AFTER INSERT ON context_chunks
  REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION context_guard_spans();
--> statement-breakpoint
CREATE FUNCTION context_guard_coverage() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM context_chunks k JOIN context_evidence_units u USING (workspace_id, document_id, revision_id)
    WHERE (k.workspace_id, k.document_id, k.revision_id, k.build_id, k.attempt, k.ordinal, u.id)
        = (NEW.workspace_id, NEW.document_id, NEW.revision_id, NEW.build_id, NEW.attempt, NEW.ordinal, NEW.unit_id)
      AND EXISTS (SELECT FROM unnest(array_prepend(u.anchor, u.exceptions)) s
        WHERE s.start_offset < (k.anchor).end_offset AND (k.anchor).start_offset < s.end_offset)
  ) THEN RAISE check_violation USING MESSAGE = '片段必须与主条款或必要例外相交'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER context_coverage_guard AFTER INSERT ON context_chunk_units
  FOR EACH ROW EXECUTE FUNCTION context_guard_coverage();
--> statement-breakpoint
CREATE FUNCTION context_check_attempt() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s context_build_stages%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE check_violation USING MESSAGE = '片段和映射只允许追加';
  END IF;
  IF TG_OP = 'DELETE' THEN
    SELECT * INTO STRICT s FROM context_build_stages
      WHERE (workspace_id, build_id, stage) = (OLD.workspace_id, OLD.build_id, 'index') FOR SHARE;
    IF s.attempt = OLD.attempt AND s.status = 'running' AND s.lease_until > clock_timestamp() THEN
      RAISE check_violation USING MESSAGE = '不得清理租约有效的尝试';
    END IF;
    IF s.attempt = OLD.attempt AND s.status = 'done' AND EXISTS (
      SELECT FROM context_publications p WHERE p.workspace_id=OLD.workspace_id AND p.document_id=OLD.document_id
        AND OLD.build_id IN (p.active_build_id, p.desired_build_id)
    ) THEN RAISE check_violation USING MESSAGE = '不得清理当前或待发布的胜出尝试'; END IF;
    RETURN OLD;
  END IF;
  SELECT * INTO STRICT s FROM context_build_stages
    WHERE (workspace_id, build_id, stage) = (NEW.workspace_id, NEW.build_id, 'index') FOR SHARE;
  IF s.status <> 'running' OR s.attempt <> NEW.attempt OR s.lease_until <= clock_timestamp() THEN
    RAISE check_violation USING MESSAGE = '只能写入租约有效的当前尝试';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER context_chunk_attempt BEFORE INSERT OR DELETE ON context_chunks
  FOR EACH ROW EXECUTE FUNCTION context_check_attempt();
--> statement-breakpoint
CREATE TRIGGER context_mapping_attempt BEFORE INSERT OR UPDATE OR DELETE ON context_chunk_units
  FOR EACH ROW EXECUTE FUNCTION context_check_attempt();
--> statement-breakpoint
REVOKE TRUNCATE ON context_representation_ids FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION context_guard_representation_id() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  RAISE check_violation USING MESSAGE = '已使用的摘要版本键不可修改或删除';
END $$;
--> statement-breakpoint
CREATE TRIGGER context_representation_id_guard BEFORE UPDATE OR DELETE ON context_representation_ids
  FOR EACH STATEMENT EXECUTE FUNCTION context_guard_representation_id();
--> statement-breakpoint
CREATE FUNCTION context_guard_representation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.unit_ids <> ARRAY(SELECT u.id FROM context_evidence_units u
        WHERE u.workspace_id = NEW.workspace_id AND u.id = ANY(NEW.unit_ids) ORDER BY u.id) THEN
      RAISE check_violation USING MESSAGE = '清单必须按单元排序、去重并全部属于当前空间';
    END IF;
    INSERT INTO context_representation_ids VALUES (NEW.workspace_id, NEW.id);
    NEW.content_sha256 := sha256(convert_to(NEW.content, 'UTF8'));
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND OLD.retired_at IS NOT NULL THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND OLD.retired_at IS NULL AND NEW.retired_at IS NOT NULL THEN
    OLD.retired_at := NEW.retired_at;
    IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NEW; END IF;
  END IF;
  RAISE check_violation USING MESSAGE = '只能整份退役再清理，不能改写已发布表达';
END $$;
--> statement-breakpoint
CREATE TRIGGER context_representation_guard BEFORE INSERT OR UPDATE OR DELETE ON context_representations
  FOR EACH ROW EXECUTE FUNCTION context_guard_representation();
--> statement-breakpoint
CREATE FUNCTION context_project_dependencies() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO context_dependencies (workspace_id, representation_id, document_id, revision_id, unit_id)
    SELECT u.workspace_id, NEW.id, u.document_id, u.revision_id, u.id FROM context_evidence_units u
    WHERE u.workspace_id = NEW.workspace_id AND u.id = ANY(NEW.unit_ids);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER context_project AFTER INSERT ON context_representations
  FOR EACH ROW EXECUTE FUNCTION context_project_dependencies();
--> statement-breakpoint
CREATE FUNCTION context_guard_dependency() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' AND EXISTS (SELECT FROM context_representations s
      WHERE (s.workspace_id, s.id) = (NEW.workspace_id, NEW.representation_id)
        AND NEW.unit_id = ANY(s.unit_ids)) THEN RETURN NEW; END IF;
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT FROM context_representations s
      WHERE (s.workspace_id, s.id) = (OLD.workspace_id, OLD.representation_id)) THEN RETURN OLD; END IF;
  RAISE check_violation USING MESSAGE = '不得单独改动依赖投影';
END $$;
--> statement-breakpoint
CREATE TRIGGER context_dependency_guard BEFORE INSERT OR UPDATE OR DELETE ON context_dependencies
  FOR EACH ROW EXECUTE FUNCTION context_guard_dependency();
--> statement-breakpoint
CREATE FUNCTION context_read_summary(
  p_workspace uuid, p_collections uuid[], p_roles uuid[], p_departments uuid[],
  p_id uuid, p_reported uuid[], p_valid_at timestamptz, p_known_at timestamptz
) RETURNS TABLE (content text, evidence jsonb, valid_from timestamptz, valid_to timestamptz,
  accepted_at timestamptz, replaced_at timestamptz)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT s.content, jsonb_agg(to_jsonb(u) - 'exceptions_sha256' ORDER BY u.id), max(r.valid_from), min(r.valid_to),
    max(a.accepted_at), min(a.replaced_at)
  FROM context_representations s
  JOIN context_evidence_units u ON u.workspace_id = s.workspace_id AND u.id = ANY(s.unit_ids)
  JOIN context_revisions r ON (r.workspace_id, r.document_id, r.id) = (u.workspace_id, u.document_id, u.revision_id)
  JOIN context_documents d ON (d.workspace_id, d.id) = (r.workspace_id, r.document_id)
  JOIN context_adoptions a ON (a.workspace_id, a.document_id, a.revision_id) = (r.workspace_id, r.document_id, r.id)
  WHERE (s.workspace_id, s.id) = (p_workspace, p_id) AND s.retired_at IS NULL
    AND isfinite(p_valid_at) AND isfinite(p_known_at)
    AND s.unit_ids = p_reported
    AND s.unit_ids = ARRAY(SELECT e.unit_id FROM context_dependencies e
      WHERE (e.workspace_id, e.representation_id) = (s.workspace_id, s.id) ORDER BY e.unit_id)
    AND d.enabled AND d.collection_id = ANY(p_collections) AND r.revoked_at IS NULL
    AND context_audience_matches(d.workspace_id, d.id, p_roles, p_departments)
    AND tstzrange(r.valid_from, r.valid_to, '[)') @> p_valid_at
    AND tstzrange(a.accepted_at, a.replaced_at, '[)') @> p_known_at
  GROUP BY s.workspace_id, s.id
  HAVING array_agg(u.id ORDER BY u.id) = s.unit_ids
$$;
--> statement-breakpoint
CREATE FUNCTION context_read_summary(
  p_workspace uuid, p_collections uuid[], p_roles uuid[], p_departments uuid[], p_id uuid, p_reported uuid[]
) RETURNS TABLE (content text, evidence jsonb, valid_from timestamptz, valid_to timestamptz,
  accepted_at timestamptz, replaced_at timestamptz)
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH sample AS MATERIALIZED (SELECT clock_timestamp() AS at_time)
  SELECT summary.* FROM sample CROSS JOIN LATERAL context_read_summary(
    p_workspace, p_collections, p_roles, p_departments, p_id, p_reported, sample.at_time, sample.at_time
  ) summary
$$;
--> statement-breakpoint
CREATE FUNCTION context_write_units(w uuid,d uuid,r uuid,items jsonb)
RETURNS SETOF context_evidence_units LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE matched bigint;
BEGIN
  IF jsonb_typeof(items) IS DISTINCT FROM 'array' OR jsonb_array_length(items)=0 THEN
    RAISE check_violation USING MESSAGE='批写需要非空数组';
  END IF;
  INSERT INTO context_evidence_units(workspace_id,document_id,revision_id,anchor,exceptions,heading_path)
    SELECT w,d,r,x.anchor,x.exceptions,x.heading_path
    FROM jsonb_to_recordset(items) AS x(anchor context_span,exceptions context_span[],heading_path text[])
    ORDER BY x.anchor,x.exceptions
    ON CONFLICT ON CONSTRAINT context_unit_identity DO NOTHING;
  RETURN QUERY
    SELECT u.* FROM jsonb_array_elements(items) WITH ORDINALITY AS j(item,pos)
    CROSS JOIN LATERAL jsonb_to_record(j.item) AS x(anchor context_span,exceptions context_span[],heading_path text[])
    JOIN context_evidence_units u ON (u.workspace_id,u.document_id,u.revision_id,u.anchor)=(w,d,r,x.anchor)
      AND u.exceptions_sha256=sha256(convert_to(x.exceptions::text, 'UTF8'))
      AND u.exceptions=x.exceptions AND u.heading_path=x.heading_path
    ORDER BY j.pos;
  GET DIAGNOSTICS matched = ROW_COUNT;
  IF matched IS DISTINCT FROM jsonb_array_length(items) THEN
    RAISE check_violation USING MESSAGE='重复单元的例外或标题路径不一致';
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION context_write_chunks(w uuid,d uuid,r uuid,b uuid,n integer,items jsonb)
RETURNS SETOF context_chunks LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE matched bigint;
BEGIN
  IF jsonb_typeof(items) IS DISTINCT FROM 'array' OR jsonb_array_length(items)=0 THEN
    RAISE check_violation USING MESSAGE='批写需要非空数组';
  END IF;
  INSERT INTO context_chunks(workspace_id,document_id,revision_id,build_id,attempt,ordinal,content,anchor)
    SELECT w,d,r,b,n,x.ordinal,x.content,x.anchor
    FROM jsonb_to_recordset(items) AS x(ordinal integer,content text,anchor context_span)
    ORDER BY x.ordinal
    ON CONFLICT ON CONSTRAINT context_chunks_pkey DO NOTHING;
  RETURN QUERY
    SELECT k.* FROM jsonb_array_elements(items) WITH ORDINALITY AS j(item,pos)
    CROSS JOIN LATERAL jsonb_to_record(j.item) AS x(ordinal integer,content text,anchor context_span)
    JOIN context_chunks k ON (k.workspace_id,k.build_id,k.attempt,k.ordinal,k.document_id,k.revision_id)
      =(w,b,n,x.ordinal,d,r) AND k.content=x.content AND k.anchor=x.anchor
    ORDER BY j.pos;
  GET DIAGNOSTICS matched = ROW_COUNT;
  IF matched IS DISTINCT FROM jsonb_array_length(items) THEN
    RAISE check_violation USING MESSAGE='同一尝试的片段序号已绑定其他正文或锚点';
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION context_search_chunks(
  p_workspace uuid, p_collections uuid[], p_roles uuid[], p_departments uuid[],
  p_term text, p_limit integer, p_at timestamptz
) RETURNS SETOF context_chunks
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  -- 业务时点来自请求，采纳与在线指针使用本语句的最新状态。
  WITH sample AS MATERIALIZED (SELECT clock_timestamp() AS known_at),
  allowed AS MATERIALIZED (
    SELECT d.workspace_id,d.id,r.id AS revision_id,p.active_build_id
    FROM context_documents d
    JOIN context_collections c ON (c.workspace_id,c.id)=(d.workspace_id,d.collection_id)
    JOIN context_publications p ON (p.workspace_id,p.document_id)=(d.workspace_id,d.id)
    -- 限定在候选文档内查当前采纳，避免通用计划先扫描整个空间。
    CROSS JOIN LATERAL (
      SELECT a.revision_id FROM context_adoptions a
      WHERE (a.workspace_id,a.document_id)=(d.workspace_id,d.id)
        AND a.accepted_at <= (SELECT known_at FROM sample)
        AND (a.replaced_at IS NULL OR (SELECT known_at FROM sample) < a.replaced_at)
      ORDER BY a.accepted_at DESC LIMIT 1
    ) a
    JOIN context_revisions r ON (r.workspace_id,r.document_id,r.id)=(d.workspace_id,d.id,a.revision_id)
    WHERE d.workspace_id=p_workspace AND d.collection_id=ANY(p_collections) AND d.enabled
      AND CASE WHEN c.audience='all' AND d.audience='inherit' THEN true
               ELSE context_audience_matches(d.workspace_id,d.id,p_roles,p_departments) END
      AND r.revoked_at IS NULL
      AND isfinite(p_at)
      AND (r.valid_from IS NULL OR r.valid_from <= p_at) AND (r.valid_to IS NULL OR p_at < r.valid_to)
  ), active AS MATERIALIZED (
    SELECT b.workspace_id,b.document_id,b.revision_id,b.id,b.attempt
    FROM allowed d JOIN context_ready_builds b
      ON (b.workspace_id,b.document_id,b.revision_id,b.id)=(d.workspace_id,d.id,d.revision_id,d.active_build_id)
  ), selected AS MATERIALIZED (
    -- 先排轻量键。映射存在性在 LIMIT 之前确认，缺失时继续找下一条，正文最后回表。
    SELECT hits.* FROM (
      SELECT k.workspace_id,k.build_id,k.document_id,k.attempt,k.ordinal,
             strpos(k.content,p_term) AS position
      FROM active b JOIN context_chunks k
        ON (k.workspace_id,k.document_id,k.revision_id,k.build_id,k.attempt)
         = (b.workspace_id,b.document_id,b.revision_id,b.id,b.attempt)
      WHERE strpos(k.content,p_term)>0
      ORDER BY position,k.document_id,k.ordinal
    ) hits
    CROSS JOIN LATERAL (
      SELECT 1 FROM context_chunk_units m
      WHERE (m.workspace_id,m.build_id,m.attempt,m.ordinal)
          = (hits.workspace_id,hits.build_id,hits.attempt,hits.ordinal)
      LIMIT 1
    ) mapped
    ORDER BY hits.position,hits.document_id,hits.ordinal
    LIMIT p_limit
  )
  SELECT k.* FROM selected h JOIN context_chunks k USING(workspace_id,build_id,attempt,ordinal)
  ORDER BY h.position,h.document_id,h.ordinal
$$;
--> statement-breakpoint
CREATE FUNCTION context_visible_chunks(
  p_workspace uuid, p_collections uuid[], p_roles uuid[], p_departments uuid[], p_at timestamptz DEFAULT clock_timestamp()
) RETURNS SETOF context_chunks
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT * FROM context_search_chunks(p_workspace,p_collections,p_roles,p_departments,'',NULL,p_at)
$$;
--> statement-breakpoint
CREATE FUNCTION context_lookup(
  p_workspace uuid, p_collections uuid[], p_roles uuid[], p_departments uuid[],
  p_term text, p_limit integer, p_at timestamptz DEFAULT clock_timestamp()
) RETURNS SETOF context_chunks
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT * FROM context_search_chunks(p_workspace,p_collections,p_roles,p_departments,p_term,
    CASE WHEN context_nonblank(p_term) THEN greatest(0,p_limit) ELSE 0 END,p_at)
$$;
--> statement-breakpoint
CREATE FUNCTION context_chunks_by_keys(w uuid, collections uuid[], roles uuid[], departments uuid[],
  keys jsonb, at_time timestamptz)
RETURNS SETOF context_chunks LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp AS $$
  WITH sample AS MATERIALIZED (SELECT clock_timestamp() AS known_at)
  SELECT hit.* FROM jsonb_array_elements(keys) WITH ORDINALITY AS j(item,pos)
  CROSS JOIN LATERAL jsonb_to_record(j.item)
    AS q(workspace_id uuid,document_id uuid,revision_id uuid,build_id uuid,attempt integer,ordinal integer)
  CROSS JOIN LATERAL (
    SELECT k.* FROM context_chunks k
    JOIN context_documents d ON (d.workspace_id,d.id)=(k.workspace_id,k.document_id)
    JOIN context_publications p ON (p.workspace_id,p.document_id,p.active_build_id)
      =(k.workspace_id,k.document_id,k.build_id)
    JOIN context_ready_builds b ON (b.workspace_id,b.document_id,b.revision_id,b.id,b.attempt)
      =(k.workspace_id,k.document_id,k.revision_id,k.build_id,k.attempt)
    JOIN context_revisions r ON (r.workspace_id,r.document_id,r.id)=(k.workspace_id,k.document_id,k.revision_id)
    WHERE (k.workspace_id,k.build_id,k.attempt,k.ordinal,k.document_id,k.revision_id)
      =(q.workspace_id,q.build_id,q.attempt,q.ordinal,q.document_id,q.revision_id)
      AND k.workspace_id=w AND d.enabled AND d.collection_id=ANY(collections)
      AND context_audience_matches(w,d.id,roles,departments)
      AND r.revoked_at IS NULL AND isfinite(at_time)
      AND (r.valid_from IS NULL OR r.valid_from<=at_time) AND (r.valid_to IS NULL OR at_time<r.valid_to)
      AND EXISTS (SELECT FROM context_adoptions a
        WHERE (a.workspace_id,a.document_id,a.revision_id)=(w,d.id,r.id)
          AND a.accepted_at <= (SELECT known_at FROM sample)
          AND (a.replaced_at IS NULL OR (SELECT known_at FROM sample) < a.replaced_at))
      AND EXISTS (SELECT FROM context_chunk_units m
        WHERE (m.workspace_id,m.build_id,m.attempt,m.ordinal)=(w,k.build_id,k.attempt,k.ordinal))
    LIMIT 1
  ) hit ORDER BY j.pos
$$;
--> statement-breakpoint
DO $$ DECLARE
  target text;
  owner_id oid := (SELECT oid FROM pg_roles WHERE rolname=current_user);
  relation_ids regclass[] := ARRAY['public.context_workspaces','public.context_collections','public.context_documents','public.context_collection_targets','public.context_document_targets','public.context_revisions','public.context_adoptions','public.context_builds','public.context_publications','public.context_build_stages','public.context_index_attempts','public.context_ready_builds','public.context_evidence_units','public.context_chunks','public.context_chunk_units','public.context_representation_ids','public.context_representations','public.context_dependencies','public.context_search_groups','public.context_search_chunks','public.context_vector_spaces','public.context_vector_batches','public.context_embeddings'];
  function_ids regprocedure[] := ARRAY['public.context_nonblank(text)','public.context_line_starts(text)','public.context_span_text(bytea,integer[],public.context_span)','public.context_span_text(text,public.context_span)','public.context_audience_matches(uuid,uuid,uuid[],uuid[])','public.context_read_summary(uuid,uuid[],uuid[],uuid[],uuid,uuid[])','public.context_read_summary(uuid,uuid[],uuid[],uuid[],uuid,uuid[],timestamptz,timestamptz)','public.context_lookup(uuid,uuid[],uuid[],uuid[],text,integer,timestamptz)','public.context_search_chunks(uuid,uuid[],uuid[],uuid[],text,integer,timestamptz)','public.context_visible_chunks(uuid,uuid[],uuid[],uuid[],timestamptz)','public.context_chunks_by_keys(uuid,uuid[],uuid[],uuid[],jsonb,timestamptz)','public.context_request_build(uuid,uuid,uuid,uuid,text,text,text,bytea,uuid)','public.context_index_receipt(uuid,uuid,integer)','public.context_claim_stage(uuid,uuid,text)','public.context_ack_stage(uuid,uuid,text,integer,text,bytea,text)','public.context_ack_index(uuid,uuid,integer,bigint,bytea,bigint,bytea)','public.context_write_units(uuid,uuid,uuid,jsonb)','public.context_write_chunks(uuid,uuid,uuid,uuid,integer,jsonb)','public.context_publish_build(uuid,uuid,uuid,bigint,integer)','public.context_guard_revision()','public.context_guard_adoption()','public.context_guard_identity()','public.context_prepare_span()','public.context_guard_spans()','public.context_guard_coverage()','public.context_check_attempt()','public.context_guard_representation_id()','public.context_guard_representation()','public.context_project_dependencies()','public.context_guard_dependency()'];
BEGIN
  IF EXISTS (SELECT FROM pg_class WHERE oid=ANY(relation_ids) AND relowner<>owner_id)
    OR EXISTS (SELECT FROM pg_proc WHERE oid=ANY(function_ids) AND proowner<>owner_id)
    OR EXISTS (SELECT FROM pg_type WHERE oid='public.context_span'::regtype AND typowner<>owner_id)
    THEN RAISE EXCEPTION '必须使用上下文对象的所有者执行授权'; END IF;
  FOR target IN
    SELECT 'PUBLIC' UNION SELECT format('%I',rolname) FROM pg_roles
    WHERE oid <> owner_id AND oid IN (
  WITH permissions AS (
    SELECT relacl AS acl FROM pg_class WHERE oid=ANY(relation_ids)
    UNION ALL SELECT attacl FROM pg_attribute WHERE attrelid=ANY(relation_ids)
    UNION ALL SELECT proacl FROM pg_proc WHERE oid=ANY(function_ids)
    UNION ALL SELECT typacl FROM pg_type WHERE oid='public.context_span'::regtype
  )
  SELECT DISTINCT grantee FROM permissions CROSS JOIN LATERAL aclexplode(acl)
  WHERE grantee <> 0 AND grantee <> owner_id)
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.context_workspaces, public.context_collections, public.context_documents, public.context_collection_targets, public.context_document_targets, public.context_revisions, public.context_adoptions, public.context_builds, public.context_publications, public.context_build_stages, public.context_index_attempts, public.context_ready_builds, public.context_evidence_units, public.context_chunks, public.context_chunk_units, public.context_representation_ids, public.context_representations, public.context_dependencies, public.context_search_groups, public.context_search_chunks, public.context_vector_spaces, public.context_vector_batches, public.context_embeddings FROM %s', target);
    EXECUTE format('REVOKE ALL ON FUNCTION public.context_nonblank(text), public.context_line_starts(text), public.context_span_text(bytea,integer[],public.context_span), public.context_span_text(text,public.context_span), public.context_audience_matches(uuid,uuid,uuid[],uuid[]), public.context_read_summary(uuid,uuid[],uuid[],uuid[],uuid,uuid[]), public.context_read_summary(uuid,uuid[],uuid[],uuid[],uuid,uuid[],timestamptz,timestamptz), public.context_lookup(uuid,uuid[],uuid[],uuid[],text,integer,timestamptz), public.context_search_chunks(uuid,uuid[],uuid[],uuid[],text,integer,timestamptz), public.context_visible_chunks(uuid,uuid[],uuid[],uuid[],timestamptz), public.context_chunks_by_keys(uuid,uuid[],uuid[],uuid[],jsonb,timestamptz), public.context_request_build(uuid,uuid,uuid,uuid,text,text,text,bytea,uuid), public.context_index_receipt(uuid,uuid,integer), public.context_claim_stage(uuid,uuid,text), public.context_ack_stage(uuid,uuid,text,integer,text,bytea,text), public.context_ack_index(uuid,uuid,integer,bigint,bytea,bigint,bytea), public.context_write_units(uuid,uuid,uuid,jsonb), public.context_write_chunks(uuid,uuid,uuid,uuid,integer,jsonb), public.context_publish_build(uuid,uuid,uuid,bigint,integer), public.context_guard_revision(), public.context_guard_adoption(), public.context_guard_identity(), public.context_prepare_span(), public.context_guard_spans(), public.context_guard_coverage(), public.context_check_attempt(), public.context_guard_representation_id(), public.context_guard_representation(), public.context_project_dependencies(), public.context_guard_dependency() FROM %s', target);
    EXECUTE format('REVOKE ALL ON TYPE public.context_span FROM %s', target);
  END LOOP;
END $$;
