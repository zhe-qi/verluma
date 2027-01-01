CREATE FUNCTION public.context_nonblank(value text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT btrim(value, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF') <> ''
$$;
--> statement-breakpoint
CREATE TYPE context_span AS (
  start_offset integer, end_offset integer, start_line integer, end_line integer
);
--> statement-breakpoint
CREATE TYPE "ai_approval_status" AS ENUM('not_required', 'pending', 'approved', 'rejected', 'expired');--> statement-breakpoint
CREATE TYPE "ai_conversation_status" AS ENUM('active', 'archived');--> statement-breakpoint
CREATE TYPE "ai_message_finish_reason" AS ENUM('stop', 'tool_calls', 'length', 'content_filter', 'aborted', 'error');--> statement-breakpoint
CREATE TYPE "ai_message_role" AS ENUM('user', 'assistant', 'system');--> statement-breakpoint
CREATE TYPE "ai_tool_execution_status" AS ENUM('pending', 'running', 'succeeded', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "ai_tool_risk_tier" AS ENUM('read', 'client', 'preference', 'write');--> statement-breakpoint
CREATE TYPE "data_scope_type" AS ENUM('ALL', 'DEPT_AND_CHILDREN', 'DEPT_ONLY', 'CUSTOM', 'SELF_ONLY');--> statement-breakpoint
CREATE TYPE "export_file_format" AS ENUM('csv', 'xlsx');--> statement-breakpoint
CREATE TYPE "export_job_source" AS ENUM('admin', 'a2a');--> statement-breakpoint
CREATE TYPE "export_job_status" AS ENUM('pending', 'running', 'succeeded', 'failed');--> statement-breakpoint
CREATE TYPE "idempotency_status" AS ENUM('in_flight', 'succeeded', 'failed');--> statement-breakpoint
CREATE TYPE "import_job_status" AS ENUM('pending', 'running', 'succeeded', 'partial_failed', 'failed');--> statement-breakpoint
CREATE TYPE "login_log_event" AS ENUM('login_success', 'login_failed', 'account_disabled', 'account_locked', 'session_revoked', 'logout');--> statement-breakpoint
CREATE TYPE "login_log_status" AS ENUM('success', 'failed');--> statement-breakpoint
CREATE TYPE "notice_status" AS ENUM('draft', 'published', 'revoked');--> statement-breakpoint
CREATE TYPE "notice_target_scope" AS ENUM('all', 'departments', 'roles');--> statement-breakpoint
CREATE TYPE "notice_type" AS ENUM('announcement', 'maintenance', 'security');--> statement-breakpoint
CREATE TYPE "notification_category" AS ENUM('system', 'export', 'import', 'security');--> statement-breakpoint
CREATE TYPE "param_value_type" AS ENUM('string', 'number', 'boolean', 'json');--> statement-breakpoint
CREATE TYPE "record_status" AS ENUM('active', 'disabled');--> statement-breakpoint
CREATE TYPE "resource_upload_status" AS ENUM('pending', 'uploaded');--> statement-breakpoint
CREATE TYPE "resource_visibility" AS ENUM('private', 'public');--> statement-breakpoint
CREATE TYPE "webhook_event_status" AS ENUM('received', 'processing', 'processed', 'failed');--> statement-breakpoint
CREATE TABLE "ai_conversations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"user_id" uuid NOT NULL,
	"department_id" uuid,
	"title" text NOT NULL,
	"status" "ai_conversation_status" DEFAULT 'active'::"ai_conversation_status" NOT NULL,
	"model_id" text NOT NULL,
	"egress_policy_id" text NOT NULL,
	"entry_route" text,
	"message_count" integer DEFAULT 0 NOT NULL,
	"total_input_tokens" integer DEFAULT 0 NOT NULL,
	"total_output_tokens" integer DEFAULT 0 NOT NULL,
	"last_message_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_conversations_message_count_non_negative" CHECK ("message_count" >= 0),
	CONSTRAINT "ai_conversations_input_tokens_non_negative" CHECK ("total_input_tokens" >= 0),
	CONSTRAINT "ai_conversations_output_tokens_non_negative" CHECK ("total_output_tokens" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ai_messages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"conversation_id" uuid NOT NULL,
	"department_id" uuid,
	"sequence" integer NOT NULL,
	"role" "ai_message_role" NOT NULL,
	"parts" jsonb NOT NULL,
	"source_execution_ids" uuid[],
	"search_text" text DEFAULT '' NOT NULL,
	"model_id" text,
	"finish_reason" "ai_message_finish_reason",
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"latency_ms" integer,
	"trace_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_messages_owner_uq" UNIQUE("conversation_id","id"),
	CONSTRAINT "ai_messages_conversation_sequence_uq" UNIQUE("conversation_id","sequence"),
	CONSTRAINT "ai_messages_sequence_positive" CHECK ("sequence" >= 1),
	CONSTRAINT "ai_messages_input_tokens_non_negative" CHECK ("input_tokens" >= 0),
	CONSTRAINT "ai_messages_output_tokens_non_negative" CHECK ("output_tokens" >= 0),
	CONSTRAINT "ai_messages_latency_ms_non_negative" CHECK ("latency_ms" >= 0)
);
--> statement-breakpoint
CREATE TABLE "ai_runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"actor_id" uuid NOT NULL,
	"department_id" uuid,
	"tab_id" uuid NOT NULL,
	"view_version" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"call_id" uuid NOT NULL,
	"last_receipt_hash" text,
	"state" jsonb NOT NULL,
	"trace_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ai_runs_version_positive" CHECK ("version" > 0 AND "view_version" > 0)
);
--> statement-breakpoint
CREATE TABLE "ai_tool_execution_audit_logs" (
	"execution_id" uuid,
	"audit_log_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_tool_execution_audit_logs_pkey" PRIMARY KEY("execution_id","audit_log_id")
);
--> statement-breakpoint
CREATE TABLE "ai_tool_executions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"conversation_id" uuid NOT NULL,
	"message_id" uuid,
	"tool_call_id" text NOT NULL,
	"actor_id" uuid NOT NULL,
	"department_id" uuid,
	"tool_name" text NOT NULL,
	"risk_tier" "ai_tool_risk_tier" NOT NULL,
	"required_permission" text NOT NULL,
	"args_json" jsonb NOT NULL,
	"approval_status" "ai_approval_status" NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"execution_status" "ai_tool_execution_status" NOT NULL,
	"result_summary" jsonb,
	"scope_snapshot" jsonb,
	"snapshot_json" jsonb,
	"proposal_json" jsonb,
	"error_code" text,
	"error_message" text,
	"duration_ms" integer,
	"trace_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_tool_executions_conversation_tool_call_uq" UNIQUE("conversation_id","tool_call_id"),
	CONSTRAINT "ai_tool_executions_duration_ms_non_negative" CHECK ("duration_ms" >= 0)
);
--> statement-breakpoint
CREATE TABLE "approval_business_executions" (
	"instance_id" uuid PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "approval_notifications" (
	"event_id" uuid,
	"recipient_id" uuid,
	"notification_id" uuid NOT NULL UNIQUE,
	CONSTRAINT "approval_notifications_pkey" PRIMARY KEY("event_id","recipient_id")
);
--> statement-breakpoint
CREATE TABLE "approval_active_definitions" (
	"business_type" text PRIMARY KEY,
	"definition_id" uuid NOT NULL UNIQUE
);
--> statement-breakpoint
CREATE TABLE "approval_assignments" (
	"node_id" uuid,
	"user_id" uuid,
	CONSTRAINT "approval_assignments_pkey" PRIMARY KEY("node_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "approval_definitions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"key" text NOT NULL UNIQUE,
	"name" text NOT NULL,
	"business_type" text NOT NULL,
	"graph" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"published_version" integer,
	CONSTRAINT "approval_definitions_type_uq" UNIQUE("business_type","id")
);
--> statement-breakpoint
CREATE TABLE "approval_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"instance_id" uuid NOT NULL,
	"node_id" uuid,
	"actor_id" uuid,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "approval_instances" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"definition_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"definition_name" text NOT NULL,
	"business_type" text NOT NULL,
	"business_id" text NOT NULL,
	"business_version" text NOT NULL,
	"summary" text NOT NULL,
	"fields" jsonb NOT NULL,
	"applicant_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"execution_status" text DEFAULT 'none' NOT NULL,
	"execution_error" text,
	"current_node_id" uuid,
	"resubmission_of" uuid,
	CONSTRAINT "approval_instances_state_ck" CHECK (("status"='pending' and "execution_status"='none') or ("status" in ('approved','rejected','withdrawn','expired') and "execution_status" in ('pending','succeeded','failed') and "current_node_id" is null))
);
--> statement-breakpoint
CREATE TABLE "approval_nodes" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"instance_id" uuid NOT NULL,
	"step_id" text NOT NULL,
	"title" text NOT NULL,
	"quorum" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_reminded_at" timestamp with time zone,
	CONSTRAINT "approval_nodes_owner_uq" UNIQUE("instance_id","id"),
	CONSTRAINT "approval_nodes_step_uq" UNIQUE("instance_id","step_id"),
	CONSTRAINT "approval_nodes_status_ck" CHECK ("status" in ('active','approved','rejected','withdrawn','expired') and "quorum">0)
);
--> statement-breakpoint
CREATE TABLE "approval_versions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"definition_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"graph" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_versions_number_uq" UNIQUE("definition_id","version"),
	CONSTRAINT "approval_versions_identity_uq" UNIQUE("id","definition_id","version")
);
--> statement-breakpoint
CREATE TABLE "approval_votes" (
	"node_id" uuid,
	"user_id" uuid,
	"decision" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_votes_pkey" PRIMARY KEY("node_id","user_id"),
	CONSTRAINT "approval_votes_reason_ck" CHECK ("decision"='approve' or ("decision"='reject' and "reason" is not null and length(trim("reason"))>0))
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"actor_id" uuid,
	"actor_name" text NOT NULL,
	"department_id" uuid,
	"action" text NOT NULL,
	"resource_type" text NOT NULL,
	"resource_id" text,
	"trace_id" text NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"before_snapshot" jsonb,
	"after_snapshot" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "login_logs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"user_id" uuid,
	"username" text NOT NULL,
	"user_name" text,
	"department_id" uuid,
	"event_type" "login_log_event" NOT NULL,
	"status" "login_log_status" NOT NULL,
	"failure_reason" text,
	"ip_address" text,
	"user_agent" text,
	"trace_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "account" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "passkey" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"name" text,
	"public_key" text NOT NULL,
	"user_id" uuid NOT NULL,
	"credential_id" text NOT NULL,
	"counter" bigint NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"aaguid" text,
	CONSTRAINT "passkey_counter_non_negative" CHECK ("counter" >= 0 AND "counter" <= 4294967295)
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"expires_at" timestamp with time zone NOT NULL,
	"token" text NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" uuid NOT NULL,
	"device_bound" boolean DEFAULT false NOT NULL,
	"public_key" text,
	"refresh_slot" bigint DEFAULT 0 NOT NULL,
	"last_active_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_dbsc_binding_consistent" CHECK ("device_bound" = ("public_key" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "two_factor" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"secret" text NOT NULL,
	"backup_codes" text NOT NULL,
	"user_id" uuid NOT NULL,
	"verified" boolean DEFAULT true NOT NULL,
	"failed_verification_count" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	CONSTRAINT "two_factor_failed_count_non_negative" CHECK ("failed_verification_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "user_roles" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"department_id" uuid,
	"expires_at" timestamp with time zone,
	"source" text DEFAULT 'manual' NOT NULL,
	"source_id" text DEFAULT 'manual' NOT NULL,
	"user_id" uuid NOT NULL,
	"role_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_roles_grant_uq" UNIQUE NULLS NOT DISTINCT("user_id","role_id","department_id","source","source_id"),
	CONSTRAINT "user_roles_source_ck" CHECK (("source" = 'manual' and "source_id" = 'manual' and "expires_at" is null)
        or ("source" <> 'manual' and btrim("source") <> ''
          and btrim("source_id") not in ('', 'manual')
          and "department_id" is not null and "expires_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"name" text NOT NULL,
	"email" text,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"username" text NOT NULL,
	"display_username" text,
	"status" "record_status" DEFAULT 'active'::"record_status" NOT NULL,
	"enterprise_managed" boolean DEFAULT false NOT NULL,
	"is_super_admin" boolean DEFAULT false NOT NULL,
	"two_factor_enabled" boolean DEFAULT false NOT NULL,
	"session_epoch" integer DEFAULT 0 NOT NULL,
	"must_change_password" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone,
	"deleted_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_owners" (
	"user_id" uuid PRIMARY KEY,
	"bank" uuid NOT NULL UNIQUE,
	"version" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_owner_version" CHECK ("version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "memory_sources" (
	"document" uuid PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"preference" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"synced_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"cleaned_at" timestamp with time zone,
	"claim" uuid,
	"next_attempt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_sources_version" UNIQUE("user_id","version"),
	CONSTRAINT "memory_sources_lifecycle" CHECK ("version" > 0 AND (
    ("revoked_at" IS NULL AND "cleaned_at" IS NULL AND "preference" IS NOT NULL
      AND "preference" IN ('table','list','examples','definition','checklist','summary'))
    OR ("revoked_at" IS NOT NULL AND "preference" IS NULL)))
);
--> statement-breakpoint
CREATE TABLE "context_adoptions" (
	"workspace_id" uuid,
	"document_id" uuid,
	"revision_id" uuid,
	"accepted_at" timestamp with time zone,
	"replaced_at" timestamp with time zone,
	CONSTRAINT "context_adoptions_pkey" PRIMARY KEY("workspace_id","document_id","revision_id","accepted_at"),
	CONSTRAINT "context_adoptions_accepted_at_check" CHECK (isfinite("accepted_at")),
	CONSTRAINT "context_adoptions_check" CHECK (isfinite("replaced_at") AND "accepted_at"<"replaced_at")
);
--> statement-breakpoint
CREATE TABLE "context_build_stages" (
	"workspace_id" uuid,
	"build_id" uuid,
	"stage" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"failure_kind" text,
	"result_sha256" bytea,
	"target" text GENERATED ALWAYS AS (CASE WHEN attempt > 0 THEN
    workspace_id::text || '/' || build_id::text || '/' || stage || '/' || attempt::text END) STORED,
	CONSTRAINT "context_build_stages_pkey" PRIMARY KEY("workspace_id","build_id","stage"),
	CONSTRAINT "context_build_stages_stage_check" CHECK ("stage" IN ('parse','index')),
	CONSTRAINT "context_build_stages_status_check" CHECK ("status" IN ('pending','running','retryable','failed','done')),
	CONSTRAINT "context_build_stages_attempt_check" CHECK ("attempt">=0),
	CONSTRAINT "context_build_stages_lease_until_check" CHECK (isfinite("lease_until")),
	CONSTRAINT "context_build_stages_failure_kind_check" CHECK ("failure_kind"<>''),
	CONSTRAINT "context_build_stages_result_sha256_check" CHECK (octet_length("result_sha256")=32),
	CONSTRAINT "context_build_stages_check" CHECK (("status"='pending') = ("attempt"=0)),
	CONSTRAINT "context_build_stages_check1" CHECK (("status"='running') = ("lease_until" IS NOT NULL)),
	CONSTRAINT "context_build_stages_check2" CHECK (("status" IN ('retryable','failed')) = ("failure_kind" IS NOT NULL)),
	CONSTRAINT "context_build_stages_check3" CHECK (("status"='done') = ("result_sha256" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "context_builds" (
	"workspace_id" uuid,
	"document_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"id" uuid DEFAULT uuidv7(),
	"publish_seq" bigint NOT NULL,
	"actor_id" uuid NOT NULL,
	"request_key" text NOT NULL,
	"request_sha256" bytea NOT NULL,
	"parser_version" text NOT NULL,
	"splitter_version" text NOT NULL,
	"config_sha256" bytea NOT NULL,
	"released_at" timestamp with time zone,
	CONSTRAINT "context_builds_pkey" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "context_builds_workspace_id_document_id_actor_id_request_ke_key" UNIQUE("workspace_id","document_id","actor_id","request_key"),
	CONSTRAINT "context_builds_workspace_id_document_id_publish_seq_key" UNIQUE("workspace_id","document_id","publish_seq"),
	CONSTRAINT "context_builds_workspace_id_document_id_publish_seq_id_key" UNIQUE("workspace_id","document_id","publish_seq","id"),
	CONSTRAINT "context_builds_workspace_id_document_id_revision_id_id_key" UNIQUE("workspace_id","document_id","revision_id","id"),
	CONSTRAINT "context_builds_publish_seq_check" CHECK ("publish_seq">0),
	CONSTRAINT "context_builds_request_key_check" CHECK (context_nonblank("request_key") AND length("request_key") BETWEEN 1 AND 200),
	CONSTRAINT "context_builds_request_sha256_check" CHECK (octet_length("request_sha256")=32),
	CONSTRAINT "context_builds_parser_version_check" CHECK (context_nonblank("parser_version")),
	CONSTRAINT "context_builds_splitter_version_check" CHECK (context_nonblank("splitter_version")),
	CONSTRAINT "context_builds_config_sha256_check" CHECK (octet_length("config_sha256")=32)
);
--> statement-breakpoint
CREATE TABLE "context_chunk_units" (
	"workspace_id" uuid,
	"document_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"build_id" uuid,
	"attempt" integer,
	"ordinal" integer,
	"unit_id" uuid,
	CONSTRAINT "context_chunk_units_pkey" PRIMARY KEY("workspace_id","build_id","attempt","ordinal","unit_id")
);
--> statement-breakpoint
CREATE TABLE "context_chunks" (
	"workspace_id" uuid,
	"document_id" uuid,
	"revision_id" uuid,
	"build_id" uuid,
	"attempt" integer,
	"ordinal" integer,
	"content" text NOT NULL,
	"anchor" context_span NOT NULL,
	"content_sha256" bytea NOT NULL,
	CONSTRAINT "context_chunks_pkey" PRIMARY KEY("workspace_id","build_id","attempt","ordinal","document_id","revision_id"),
	CONSTRAINT "context_chunks_ordinal_check" CHECK ("ordinal">=0)
);
--> statement-breakpoint
CREATE TABLE "context_collection_targets" (
	"workspace_id" uuid,
	"collection_id" uuid,
	"audience" text NOT NULL,
	"target_id" uuid,
	CONSTRAINT "context_collection_targets_pkey" PRIMARY KEY("workspace_id","collection_id","target_id"),
	CONSTRAINT "context_collection_targets_audience_check" CHECK ("audience" IN ('roles','departments'))
);
--> statement-breakpoint
CREATE TABLE "context_collections" (
	"workspace_id" uuid,
	"id" uuid DEFAULT uuidv7(),
	"name" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"department_id" uuid,
	"classification" text NOT NULL,
	"egress_policy_id" text DEFAULT 'local' NOT NULL,
	"audience" text NOT NULL,
	"policy_epoch" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "context_collections_pkey" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "context_collections_workspace_id_id_audience_key" UNIQUE("workspace_id","id","audience"),
	CONSTRAINT "context_collections_name_check" CHECK (context_nonblank("name")),
	CONSTRAINT "context_collections_classification_check" CHECK (context_nonblank("classification")),
	CONSTRAINT "context_collections_egress_policy_id_check" CHECK (context_nonblank("egress_policy_id")),
	CONSTRAINT "context_collections_audience_check" CHECK ("audience" IN ('all','roles','departments'))
);
--> statement-breakpoint
CREATE TABLE "context_dependencies" (
	"workspace_id" uuid,
	"representation_id" uuid,
	"document_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"unit_id" uuid,
	CONSTRAINT "context_dependencies_pkey" PRIMARY KEY("workspace_id","representation_id","unit_id")
);
--> statement-breakpoint
CREATE TABLE "context_document_targets" (
	"workspace_id" uuid,
	"document_id" uuid,
	"audience" text NOT NULL,
	"target_id" uuid,
	CONSTRAINT "context_document_targets_pkey" PRIMARY KEY("workspace_id","document_id","target_id"),
	CONSTRAINT "context_document_targets_audience_check" CHECK ("audience" IN ('roles','departments'))
);
--> statement-breakpoint
CREATE TABLE "context_documents" (
	"workspace_id" uuid,
	"id" uuid DEFAULT uuidv7(),
	"collection_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"department_id" uuid,
	"classification" text NOT NULL,
	"egress_policy_id" text DEFAULT 'local' NOT NULL,
	"audience" text DEFAULT 'inherit' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"policy_epoch" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "context_documents_pkey" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "context_documents_workspace_id_id_audience_key" UNIQUE("workspace_id","id","audience"),
	CONSTRAINT "context_documents_classification_check" CHECK (context_nonblank("classification")),
	CONSTRAINT "context_documents_egress_policy_id_check" CHECK (context_nonblank("egress_policy_id")),
	CONSTRAINT "context_documents_audience_check" CHECK ("audience" IN ('inherit','roles','departments'))
);
--> statement-breakpoint
CREATE TABLE "context_embeddings" (
	"workspace_id" uuid,
	"space_id" text,
	"content_sha256" bytea,
	"dimensions" integer NOT NULL,
	"batch_id" uuid NOT NULL,
	"embedding" real[],
	CONSTRAINT "context_embeddings_pkey" PRIMARY KEY("workspace_id","space_id","content_sha256"),
	CONSTRAINT "context_embeddings_digest_check" CHECK (octet_length("content_sha256")=32),
	CONSTRAINT "context_embeddings_vector_check" CHECK ("embedding" IS NULL OR (
      cardinality("embedding")="dimensions" AND array_ndims("embedding")=1
      AND array_lower("embedding",1)=1 AND array_position("embedding",NULL) IS NULL
      AND 1.00001>=ALL("embedding") AND -1.00001<=ALL("embedding")
      AND NOT (0=ALL("embedding"))))
);
--> statement-breakpoint
CREATE TABLE "context_evidence_units" (
	"workspace_id" uuid,
	"document_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"id" uuid DEFAULT uuidv7(),
	"anchor" context_span NOT NULL,
	"exceptions" context_span[] DEFAULT '{}'::context_span[] NOT NULL,
	"heading_path" text[] DEFAULT '{}'::text[] NOT NULL,
	"exceptions_sha256" bytea NOT NULL,
	CONSTRAINT "context_evidence_units_pkey" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "context_evidence_units_workspace_id_document_id_revision_id_key" UNIQUE("workspace_id","document_id","revision_id","id"),
	CONSTRAINT "context_unit_identity" UNIQUE("workspace_id","document_id","revision_id","anchor","exceptions_sha256")
);
--> statement-breakpoint
CREATE TABLE "context_index_attempts" (
	"workspace_id" uuid,
	"build_id" uuid,
	"attempt" integer,
	CONSTRAINT "context_index_attempts_pkey" PRIMARY KEY("workspace_id","build_id","attempt"),
	CONSTRAINT "context_index_attempts_attempt_check" CHECK ("attempt">0)
);
--> statement-breakpoint
CREATE TABLE "context_publications" (
	"workspace_id" uuid,
	"document_id" uuid,
	"desired_build_id" uuid NOT NULL,
	"publish_seq" bigint NOT NULL,
	"active_build_id" uuid,
	"active_seq" bigint,
	CONSTRAINT "context_publications_pkey" PRIMARY KEY("workspace_id","document_id"),
	CONSTRAINT "context_publications_check" CHECK (("active_build_id" IS NULL) = ("active_seq" IS NULL) AND "active_seq"<="publish_seq")
);
--> statement-breakpoint
CREATE TABLE "context_representation_ids" (
	"workspace_id" uuid,
	"id" uuid,
	CONSTRAINT "context_representation_ids_pkey" PRIMARY KEY("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "context_representations" (
	"workspace_id" uuid,
	"id" uuid DEFAULT uuidv7(),
	"unit_ids" uuid[] NOT NULL,
	"policy_version" text NOT NULL,
	"content" text NOT NULL,
	"tier" text DEFAULT 'summary' NOT NULL,
	"content_sha256" bytea NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "context_representations_pkey" PRIMARY KEY("workspace_id","id"),
	CONSTRAINT "context_representations_unit_ids_check" CHECK (cardinality("unit_ids")>0),
	CONSTRAINT "context_representations_policy_version_check" CHECK (context_nonblank("policy_version")),
	CONSTRAINT "context_representations_content_check" CHECK (context_nonblank("content")),
	CONSTRAINT "context_representations_tier_check" CHECK ("tier"='summary'),
	CONSTRAINT "context_representations_retired_at_check" CHECK (isfinite("retired_at"))
);
--> statement-breakpoint
CREATE TABLE "context_revisions" (
	"workspace_id" uuid,
	"document_id" uuid,
	"id" uuid DEFAULT uuidv7(),
	"revision_no" bigint NOT NULL,
	"supersedes_id" uuid,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"content_sha256" bytea NOT NULL,
	"valid_from" timestamp with time zone,
	"valid_to" timestamp with time zone,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"source_bytes" bytea,
	"source_map" jsonb,
	CONSTRAINT "context_revisions_pkey" PRIMARY KEY("workspace_id","document_id","id"),
	CONSTRAINT "context_revisions_workspace_id_document_id_revision_no_key" UNIQUE("workspace_id","document_id","revision_no"),
	CONSTRAINT "context_revisions_revision_no_check" CHECK ("revision_no">0),
	CONSTRAINT "context_revisions_title_check" CHECK (context_nonblank("title")),
	CONSTRAINT "context_revisions_body_check" CHECK ("body"<>''),
	CONSTRAINT "context_revisions_source_check" CHECK (("source_bytes" IS NULL AND "source_map" IS NULL) OR
        ("source_bytes" IS NOT NULL AND octet_length("source_bytes") BETWEEN 1 AND 16777216
          AND "source_map" IS NOT NULL AND jsonb_typeof("source_map")='object')),
	CONSTRAINT "context_revisions_valid_from_check" CHECK (isfinite("valid_from")),
	CONSTRAINT "context_revisions_valid_to_check" CHECK (isfinite("valid_to")),
	CONSTRAINT "context_revisions_recorded_at_check" CHECK (isfinite("recorded_at")),
	CONSTRAINT "context_revisions_check" CHECK (isfinite("revoked_at") AND "revoked_at">="recorded_at"),
	CONSTRAINT "context_revisions_check1" CHECK ("valid_from"<"valid_to")
);
--> statement-breakpoint
CREATE TABLE "context_search_chunks" (
	"workspace_id" uuid,
	"build_id" uuid,
	"attempt" integer,
	"ordinal" integer,
	"document_id" uuid NOT NULL,
	"revision_id" uuid NOT NULL,
	"content_sha256" bytea NOT NULL,
	"terms" text[] NOT NULL,
	CONSTRAINT "context_search_chunks_pkey" PRIMARY KEY("workspace_id","build_id","attempt","ordinal"),
	CONSTRAINT "context_search_chunks_digest_check" CHECK (octet_length("content_sha256")=32)
);
--> statement-breakpoint
CREATE TABLE "context_search_groups" (
	"workspace_id" uuid,
	"build_id" uuid,
	"attempt" integer,
	"format" text NOT NULL,
	"chunk_count" integer NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "context_search_groups_pkey" PRIMARY KEY("workspace_id","build_id","attempt"),
	CONSTRAINT "context_search_groups_count_check" CHECK ("chunk_count">0),
	CONSTRAINT "context_search_groups_format_check" CHECK (length("format") BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE "context_vector_batches" (
	"workspace_id" uuid,
	"space_id" text,
	"id" uuid DEFAULT uuidv7(),
	"build_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"status" text NOT NULL,
	"size" integer NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"tokens" integer,
	"elapsed_ms" integer,
	"truncated" integer,
	"cost_cny" numeric(20,8),
	CONSTRAINT "context_vector_batches_pkey" PRIMARY KEY("workspace_id","space_id","id"),
	CONSTRAINT "context_vector_batches_state_check" CHECK ("status" IN ('claimed','dispatched','ready','failed','uncertain','discarded')
      AND "size" BETWEEN 1 AND 64 AND "lease_until">"started_at"
      AND ("finished_at" IS NULL)=("status" IN ('claimed','dispatched'))
      AND ("status"<>'ready' OR num_nonnulls("tokens","elapsed_ms","truncated","cost_cny")=4)
      AND "tokens">=0 AND "elapsed_ms">=0 AND "truncated" BETWEEN 0 AND "size" AND "cost_cny">=0)
);
--> statement-breakpoint
CREATE TABLE "context_vector_spaces" (
	"workspace_id" uuid,
	"space_id" text,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"version" text NOT NULL,
	"dimensions" integer NOT NULL,
	"normalization" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "context_vector_spaces_pkey" PRIMARY KEY("workspace_id","space_id"),
	CONSTRAINT "context_vector_spaces_dimension_key" UNIQUE("workspace_id","space_id","dimensions"),
	CONSTRAINT "context_vector_spaces_identity_check" CHECK ("space_id" ~ '^[a-f0-9]{64}$'
      AND length("provider") BETWEEN 1 AND 80 AND length("model") BETWEEN 1 AND 200
      AND length("version") BETWEEN 1 AND 200 AND "dimensions" BETWEEN 1 AND 2000
      AND "normalization"='l2')
);
--> statement-breakpoint
CREATE TABLE "context_workspaces" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"name" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	CONSTRAINT "context_workspaces_name_check" CHECK (context_nonblank("name"))
);
--> statement-breakpoint
CREATE TABLE "workbench_selections" (
	"user_id" uuid PRIMARY KEY,
	"version_id" uuid,
	"revision" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workbench_selections_revision" CHECK ("revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "workbench_versions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"user_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"source_version_id" uuid,
	"preset_revision" text,
	"conversation_id" uuid,
	"title" text NOT NULL,
	"definition" jsonb NOT NULL,
	"selected" boolean NOT NULL,
	"revision" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workbench_versions_request_uq" UNIQUE("user_id","request_id"),
	CONSTRAINT "workbench_versions_owner_uq" UNIQUE("user_id","id"),
	CONSTRAINT "workbench_versions_source" CHECK (("source_version_id" is null) <> ("preset_revision" is null)),
	CONSTRAINT "workbench_versions_size" CHECK (char_length("title") between 1 and 80 and "revision" >= 0)
);
--> statement-breakpoint
CREATE TABLE "department_leaders" (
	"department_id" uuid,
	"user_id" uuid,
	CONSTRAINT "department_leaders_pk" PRIMARY KEY("department_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "departments" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"deleted_at" timestamp with time zone,
	"parent_id" uuid,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"ancestors" text DEFAULT '/' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"status" "record_status" DEFAULT 'active'::"record_status" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "role_departments" (
	"role_id" uuid,
	"department_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "role_departments_pk" PRIMARY KEY("role_id","department_id")
);
--> statement-breakpoint
CREATE TABLE "user_departments" (
	"user_id" uuid,
	"department_id" uuid,
	"is_primary" boolean DEFAULT true NOT NULL,
	CONSTRAINT "user_departments_pk" PRIMARY KEY("user_id","department_id")
);
--> statement-breakpoint
CREATE TABLE "dict_items" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"deleted_at" timestamp with time zone,
	"dict_type_id" uuid NOT NULL,
	"value" text NOT NULL,
	"label" text NOT NULL,
	"description" text,
	"status" "record_status" DEFAULT 'active'::"record_status" NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"extra" jsonb
);
--> statement-breakpoint
CREATE TABLE "dict_types" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"deleted_at" timestamp with time zone,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"is_public" boolean DEFAULT false NOT NULL,
	"status" "record_status" DEFAULT 'active'::"record_status" NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "enterprise_connectors" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"tenant_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"enterprise_id" text NOT NULL,
	"app_id" text NOT NULL,
	"credentials" text NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	"last_success_at" timestamp with time zone,
	CONSTRAINT "enterprise_connectors_tenant_id_uq" UNIQUE("tenant_id","id"),
	CONSTRAINT "enterprise_connectors_app_uq" UNIQUE("tenant_id","platform","enterprise_id","app_id"),
	CONSTRAINT "enterprise_connectors_platform_ck" CHECK ("platform" in ('dingtalk','feishu','wecom'))
);
--> statement-breakpoint
ALTER TABLE "enterprise_connectors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "enterprise_identities" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"tenant_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"status" text NOT NULL,
	"department_ids" uuid[] NOT NULL,
	"verified_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "enterprise_identities_subject_uq" UNIQUE("tenant_id","connector_id","subject_type","subject_id"),
	CONSTRAINT "enterprise_identities_account_uq" UNIQUE("tenant_id","connector_id","user_id"),
	CONSTRAINT "enterprise_identities_status_ck" CHECK ("status" in ('active','left','out_of_scope','pending'))
);
--> statement-breakpoint
ALTER TABLE "enterprise_identities" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "enterprise_sync_runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"tenant_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"version" bigint NOT NULL,
	"actor_id" uuid NOT NULL,
	"state" text NOT NULL,
	"report" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "enterprise_sync_runs_version_uq" UNIQUE("tenant_id","connector_id","version"),
	CONSTRAINT "enterprise_sync_runs_state_ck" CHECK ("state" in ('failed','preview','applied','blocked','running'))
);
--> statement-breakpoint
ALTER TABLE "enterprise_sync_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "export_attempts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"job_id" uuid NOT NULL,
	"run_id" text NOT NULL,
	"object_key" text NOT NULL,
	"ended_at" timestamp with time zone,
	"outcome" text
);
--> statement-breakpoint
CREATE TABLE "export_jobs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"owner_id" uuid NOT NULL,
	"department_id" uuid,
	"job_type" text NOT NULL,
	"source" "export_job_source" DEFAULT 'admin'::"export_job_source" NOT NULL,
	"protocol_version" integer,
	"stage" text DEFAULT 'prepare' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"attempt_id" uuid,
	"run_id" text,
	"policy" jsonb,
	"deadline_at" timestamp with time zone,
	"snapshot_expires_at" timestamp with time zone,
	"snapshot_digest" text,
	"headers" jsonb,
	"approval_id" uuid,
	"status" "export_job_status" DEFAULT 'pending'::"export_job_status" NOT NULL,
	"format" "export_file_format" DEFAULT 'csv'::"export_file_format" NOT NULL,
	"filters" jsonb,
	"resource_id" uuid,
	"row_count" integer,
	"error_code" text,
	"error_message" text,
	"completed_at" timestamp with time zone,
	CONSTRAINT "export_jobs_row_count_non_negative" CHECK ("row_count" IS NULL OR "row_count" >= 0),
	CONSTRAINT "export_jobs_attempts_ck" CHECK ("attempts">=0),
	CONSTRAINT "export_jobs_lifecycle_ck" CHECK ("protocol_version" is distinct from 1 or (
      "stage" in ('prepare','approval','publish','done','cancelled')
      and ("status" in ('succeeded','failed')) = ("completed_at" is not null)
      and ("status"<>'succeeded' or "stage"='done')
      and ("status"<>'failed' or "stage" in ('done','cancelled'))))
);
--> statement-breakpoint
CREATE TABLE "export_records" (
	"job_id" uuid,
	"ordinal" integer,
	"cells" jsonb NOT NULL,
	CONSTRAINT "export_records_pkey" PRIMARY KEY("job_id","ordinal")
);
--> statement-breakpoint
CREATE TABLE "jwks" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"public_key" text NOT NULL,
	"private_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"alg" text,
	"crv" text
);
--> statement-breakpoint
CREATE TABLE "oauth_access_token" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"token" text NOT NULL,
	"client_id" text NOT NULL,
	"session_id" uuid,
	"user_id" uuid,
	"reference_id" text,
	"authorization_code_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"refresh_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked" timestamp with time zone,
	"confirmation" jsonb,
	"scopes" text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_client_resource" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"client_id" text NOT NULL,
	"resource_id" text NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_client" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"client_id" text NOT NULL,
	"client_secret" text,
	"client_discovery_id" text,
	"disabled" boolean DEFAULT false NOT NULL,
	"skip_consent" boolean,
	"enable_end_session" boolean,
	"subject_type" text,
	"scopes" text[],
	"client_credentials_scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"name" text,
	"uri" text,
	"icon" text,
	"contacts" text[],
	"tos" text,
	"policy" text,
	"software_id" text,
	"software_version" text,
	"software_statement" text,
	"redirect_uris" text[] NOT NULL,
	"post_logout_redirect_uris" text[],
	"backchannel_logout_uri" text,
	"backchannel_logout_session_required" boolean,
	"token_endpoint_auth_method" text,
	"application_type" text,
	"jwks" text,
	"jwks_uri" text,
	"grant_types" text[],
	"response_types" text[],
	"require_pkce" boolean,
	"dpop_bound_access_tokens" boolean DEFAULT false NOT NULL,
	"reference_id" text,
	"metadata" jsonb
);
--> statement-breakpoint
CREATE TABLE "oauth_consent" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"client_id" text NOT NULL,
	"user_id" uuid,
	"reference_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"scopes" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_refresh_token" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"token" text NOT NULL,
	"client_id" text NOT NULL,
	"session_id" uuid,
	"user_id" uuid NOT NULL,
	"reference_id" text,
	"authorization_code_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked" timestamp with time zone,
	"rotated_at" timestamp with time zone,
	"rotation_replay_response" text,
	"rotation_replay_expires_at" timestamp with time zone,
	"auth_time" timestamp with time zone,
	"confirmation" jsonb,
	"scopes" text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_resource" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"identifier" text NOT NULL,
	"name" text NOT NULL,
	"access_token_ttl" integer,
	"refresh_token_ttl" integer,
	"signing_algorithm" text,
	"signing_key_id" uuid,
	"allowed_scopes" text[],
	"custom_claims" jsonb,
	"dpop_bound_access_tokens_required" boolean DEFAULT false NOT NULL,
	"disabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"policy_version" integer DEFAULT 1 NOT NULL,
	"metadata" jsonb
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"status" "idempotency_status" DEFAULT 'in_flight'::"idempotency_status" NOT NULL,
	"lease_token" uuid,
	"response_status" integer,
	"response_headers" jsonb,
	"response_body" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "import_attempts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"job_id" uuid NOT NULL,
	"stage" text NOT NULL,
	"run_id" text NOT NULL,
	"queued_at" timestamp with time zone NOT NULL,
	"object_key" text,
	"error_code" text,
	"ended_at" timestamp with time zone,
	CONSTRAINT "import_attempts_stage_ck" CHECK ("stage" in ('preflight','commit','report'))
);
--> statement-breakpoint
CREATE TABLE "import_jobs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"owner_id" uuid NOT NULL,
	"department_id" uuid,
	"job_type" text NOT NULL,
	"status" "import_job_status" DEFAULT 'pending'::"import_job_status" NOT NULL,
	"original_filename" text NOT NULL,
	"source_object_key" text NOT NULL,
	"source_resource_id" uuid,
	"source_etag" text,
	"source_version_id" text,
	"validation" jsonb,
	"protocol_version" integer,
	"policy" jsonb,
	"stage" text DEFAULT 'preflight' NOT NULL,
	"report_status" text DEFAULT 'none' NOT NULL,
	"source_size" bigint,
	"snapshot" jsonb,
	"validation_id" uuid,
	"confirmation_digest" text,
	"confirmed_at" timestamp with time zone,
	"validated_rows" integer,
	"checkpoint" bigint DEFAULT 0 NOT NULL,
	"deadline_at" timestamp with time zone,
	"queued_at" timestamp with time zone,
	"attempt_id" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"run_id" text,
	"error_code" text,
	"total_rows" integer,
	"success_rows" integer,
	"failed_rows" integer,
	"error_resource_id" uuid,
	"error_message" text,
	"records_pruned_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	CONSTRAINT "import_jobs_source_identity_required" CHECK (COALESCE(NULLIF("source_etag", ''), NULLIF("source_version_id", '')) IS NOT NULL),
	CONSTRAINT "import_jobs_rows_non_negative" CHECK (("total_rows" IS NULL OR "total_rows" >= 0)
        AND ("success_rows" IS NULL OR "success_rows" >= 0)
        AND ("failed_rows" IS NULL OR "failed_rows" >= 0)),
	CONSTRAINT "import_jobs_rows_within_total" CHECK ("total_rows" IS NULL
        OR COALESCE("success_rows", 0) + COALESCE("failed_rows", 0) <= "total_rows"),
	CONSTRAINT "import_jobs_progress_ck" CHECK ("attempts">=0 and "checkpoint">=0 and ("validated_rows" is null or "validated_rows">=0) and ("source_size" is null or "source_size">=0)),
	CONSTRAINT "import_jobs_lifecycle_ck" CHECK ("protocol_version" is distinct from 1 or (
      "stage" in ('preflight','confirmation','commit','report','done','cancelled')
      and "report_status" in ('none','pending','running','succeeded','failed')
      and ("status" in ('succeeded','partial_failed','failed')) = ("completed_at" is not null)
      and ("completed_at" is null or "stage" in ('done','cancelled'))))
);
--> statement-breakpoint
CREATE TABLE "import_records" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"job_id" uuid NOT NULL,
	"validation_id" uuid NOT NULL,
	"sheet" text NOT NULL,
	"ordinal" bigint NOT NULL,
	"line" bigint NOT NULL,
	"username_key" text,
	"email_key" text,
	"accepted" boolean NOT NULL,
	"committed" boolean DEFAULT false NOT NULL,
	"field" text,
	"code" text,
	"reason" text,
	CONSTRAINT "import_records_location" CHECK ("sheet" <> '' and "ordinal" > 0 and "line" > 1)
);
--> statement-breakpoint
CREATE TABLE "state_sessions" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"token" text NOT NULL UNIQUE,
	"payload" text NOT NULL,
	"public_key" text,
	"refresh_slot" bigint DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notice_reads" (
	"notice_id" uuid,
	"user_id" uuid,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notice_reads_pk" PRIMARY KEY("notice_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "notices" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"deleted_at" timestamp with time zone,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"notice_type" "notice_type" DEFAULT 'announcement'::"notice_type" NOT NULL,
	"status" "notice_status" DEFAULT 'draft'::"notice_status" NOT NULL,
	"target_scope" "notice_target_scope" DEFAULT 'all'::"notice_target_scope" NOT NULL,
	"target_department_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"target_role_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"is_pinned" boolean DEFAULT false NOT NULL,
	"published_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"publisher_id" uuid,
	CONSTRAINT "notices_lifecycle_ck" CHECK (("status" = 'draft' and "published_at" is null and "revoked_at" is null)
        or ("status" = 'published' and "published_at" is not null and "revoked_at" is null)
        or ("status" = 'revoked' and "published_at" is not null and "revoked_at" is not null)),
	CONSTRAINT "notices_targets_ck" CHECK ((cardinality("target_department_ids") > 0) = ("target_scope" = 'departments')
        and (cardinality("target_role_ids") > 0) = ("target_scope" = 'roles'))
);
--> statement-breakpoint
CREATE TABLE "user_notifications" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"recipient_id" uuid NOT NULL,
	"category" "notification_category" DEFAULT 'system'::"notification_category" NOT NULL,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"action_url" text,
	"meta" jsonb,
	"read_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "outbox_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"task_name" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"dedupe_key" text,
	"input" jsonb NOT NULL,
	"trace_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	"last_error" text,
	CONSTRAINT "outbox_events_attempts_non_negative" CHECK ("attempts" >= 0),
	CONSTRAINT "outbox_events_input_object" CHECK (jsonb_typeof("input") = 'object')
);
--> statement-breakpoint
CREATE TABLE "params" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"value" text NOT NULL,
	"value_type" "param_value_type" DEFAULT 'string'::"param_value_type" NOT NULL,
	"description" text,
	"is_public" boolean DEFAULT false NOT NULL,
	"is_readonly" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "proposals" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"actor_id" uuid NOT NULL,
	"department_id" uuid,
	"authority_hash" text NOT NULL,
	"source" text NOT NULL,
	"client" text NOT NULL,
	"call_id" text NOT NULL,
	"delegation" jsonb,
	"retry_key" text NOT NULL UNIQUE,
	"change" jsonb NOT NULL,
	"diff" jsonb NOT NULL,
	"digest" text NOT NULL,
	"revision" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"reviewer_id" uuid,
	"submitted_at" timestamp with time zone,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"result" jsonb,
	"audit_ids" uuid[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "proposals_source_ck" CHECK ("source" in ('embedded','external')),
	CONSTRAINT "proposals_state_ck" CHECK ("state" in ('pending','review','confirmed','approved','cancelled','rejected','invalid'))
);
--> statement-breakpoint
CREATE TABLE "resources" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"deleted_at" timestamp with time zone,
	"object_key" text NOT NULL,
	"original_name" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"visibility" "resource_visibility" DEFAULT 'private'::"resource_visibility" NOT NULL,
	"status" "resource_upload_status" DEFAULT 'pending'::"resource_upload_status" NOT NULL,
	"purpose" text DEFAULT 'general' NOT NULL,
	"extra" jsonb,
	"checksum_sha256" text,
	"etag" text,
	"version_id" text,
	"owner_id" uuid,
	"department_id" uuid,
	CONSTRAINT "resources_extra_object" CHECK (jsonb_typeof("extra") = 'object'),
	CONSTRAINT "resources_size_bytes_non_negative" CHECK ("size_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "storage_delete_queue" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"object_key" text NOT NULL,
	"reason" text NOT NULL,
	"resource_id" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_retry_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storage_delete_queue_attempts_non_negative" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "storage_multipart_uploads" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"object_key" text NOT NULL,
	"upload_id" text NOT NULL,
	"next_retry_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rls_opt_in_records" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"tenant_id" uuid NOT NULL,
	"label" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "rls_opt_in_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "roles" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"deleted_at" timestamp with time zone,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"data_scope" "data_scope_type" DEFAULT 'SELF_ONLY'::"data_scope_type" NOT NULL,
	"scope_overrides" jsonb DEFAULT '[]' NOT NULL,
	"permissions" text[] DEFAULT '{}'::text[] NOT NULL,
	"is_system" boolean DEFAULT false NOT NULL,
	"status" "record_status" DEFAULT 'active'::"record_status" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "state_entries" (
	"key" text PRIMARY KEY,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "state_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"channel" text NOT NULL,
	"message" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "state_leases" (
	"resource" text PRIMARY KEY,
	"owner" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "state_usage" (
	"key" text PRIMARY KEY,
	"subject" text NOT NULL,
	"kind" text NOT NULL,
	"units" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_event_dedups" (
	"provider" text,
	"merchant_account" text,
	"event_id" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_event_dedups_pk" PRIMARY KEY("provider","merchant_account","event_id")
);
--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"provider" text NOT NULL,
	"merchant_account" text NOT NULL,
	"event_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" "webhook_event_status" DEFAULT 'received'::"webhook_event_status" NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"failure_retryable" boolean DEFAULT false NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processing_started_at" timestamp with time zone,
	"processed_at" timestamp with time zone,
	CONSTRAINT "webhook_events_attempts_non_negative" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE INDEX "ai_conversations_user_active_idx" ON "ai_conversations" ("user_id","last_message_at" DESC NULLS LAST) WHERE "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "ai_conversations_dept_created_idx" ON "ai_conversations" ("department_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_conversations_retention_idx" ON "ai_conversations" ("last_message_at","id");--> statement-breakpoint
CREATE INDEX "ai_conversations_created_at_idx" ON "ai_conversations" ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_messages_trace_id_idx" ON "ai_messages" ("trace_id");--> statement-breakpoint
CREATE INDEX "ai_messages_dept_created_idx" ON "ai_messages" ("department_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_runs_actor_created_idx" ON "ai_runs" ("actor_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_runs_created_idx" ON "ai_runs" ("created_at","id");--> statement-breakpoint
CREATE INDEX "ai_tool_exec_audit_logs_audit_id_idx" ON "ai_tool_execution_audit_logs" ("audit_log_id");--> statement-breakpoint
CREATE INDEX "ai_tool_executions_pending_idx" ON "ai_tool_executions" ("actor_id","approval_status","expires_at") WHERE "approval_status" = 'pending';--> statement-breakpoint
CREATE INDEX "ai_tool_executions_created_idx" ON "ai_tool_executions" ("created_at","id");--> statement-breakpoint
CREATE INDEX "ai_tool_executions_actor_created_idx" ON "ai_tool_executions" ("actor_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_tool_executions_approved_by_idx" ON "ai_tool_executions" ("approved_by") WHERE "approved_by" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ai_tool_executions_dept_created_idx" ON "ai_tool_executions" ("department_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_tool_executions_tool_created_idx" ON "ai_tool_executions" ("tool_name","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_tool_executions_message_id_idx" ON "ai_tool_executions" ("message_id");--> statement-breakpoint
CREATE INDEX "approval_notifications_recipient_idx" ON "approval_notifications" ("recipient_id");--> statement-breakpoint
CREATE INDEX "approval_assignments_user_idx" ON "approval_assignments" ("user_id","node_id");--> statement-breakpoint
CREATE INDEX "approval_definitions_list_idx" ON "approval_definitions" ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "approval_events_instance_idx" ON "approval_events" ("instance_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "approval_instances_active_business_uq" ON "approval_instances" ("business_type","business_id") WHERE "status"='pending';--> statement-breakpoint
CREATE INDEX "approval_instances_owner_list_idx" ON "approval_instances" ("applicant_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "approval_nodes_active_uq" ON "approval_nodes" ("instance_id") WHERE "status"='active';--> statement-breakpoint
CREATE INDEX "approval_versions_list_idx" ON "approval_versions" ("definition_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "approval_votes_user_idx" ON "approval_votes" ("user_id","node_id");--> statement-breakpoint
CREATE INDEX "audit_logs_actor_id_idx" ON "audit_logs" ("actor_id");--> statement-breakpoint
CREATE INDEX "audit_logs_department_id_idx" ON "audit_logs" ("department_id");--> statement-breakpoint
CREATE INDEX "audit_logs_resource_idx" ON "audit_logs" ("resource_type","resource_id");--> statement-breakpoint
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs" ("created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_trace_id_idx" ON "audit_logs" ("trace_id");--> statement-breakpoint
CREATE INDEX "login_logs_user_id_idx" ON "login_logs" ("user_id");--> statement-breakpoint
CREATE INDEX "login_logs_department_id_idx" ON "login_logs" ("department_id");--> statement-breakpoint
CREATE INDEX "login_logs_event_type_created_idx" ON "login_logs" ("event_type","created_at");--> statement-breakpoint
CREATE INDEX "login_logs_username_created_idx" ON "login_logs" ("username","created_at");--> statement-breakpoint
CREATE INDEX "login_logs_ip_address_created_idx" ON "login_logs" ("ip_address","created_at");--> statement-breakpoint
CREATE INDEX "login_logs_created_at_idx" ON "login_logs" ("created_at");--> statement-breakpoint
CREATE INDEX "login_logs_trace_id_idx" ON "login_logs" ("trace_id");--> statement-breakpoint
CREATE INDEX "account_user_id_idx" ON "account" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "account_provider_account_uq" ON "account" ("provider_id","account_id");--> statement-breakpoint
CREATE INDEX "passkey_user_id_idx" ON "passkey" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "passkey_credential_id_uq" ON "passkey" ("credential_id");--> statement-breakpoint
CREATE UNIQUE INDEX "session_token_uq" ON "session" ("token");--> statement-breakpoint
CREATE INDEX "session_user_expiry_idx" ON "session" ("user_id","expires_at");--> statement-breakpoint
CREATE INDEX "session_expires_at_idx" ON "session" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "two_factor_user_id_uq" ON "two_factor" ("user_id");--> statement-breakpoint
CREATE INDEX "user_roles_department_idx" ON "user_roles" ("department_id") WHERE "department_id" is not null;--> statement-breakpoint
CREATE INDEX "user_roles_role_id_idx" ON "user_roles" ("role_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_email_uq" ON "user" ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "user_username_uq" ON "user" ("username");--> statement-breakpoint
CREATE INDEX "user_live_created_idx" ON "user" ("created_at" DESC,"id") WHERE "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "user_live_super_admin_idx" ON "user" ("id") WHERE "is_super_admin" AND "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "user_status_idx" ON "user" ("status");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" ("identifier");--> statement-breakpoint
CREATE INDEX "verification_expires_at_idx" ON "verification" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_sources_current" ON "memory_sources" ("user_id") WHERE "revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "memory_sources_due" ON "memory_sources" ("next_attempt","document") WHERE "cleaned_at" IS NULL;--> statement-breakpoint
CREATE INDEX "context_adoptions_current_idx" ON "context_adoptions" ("workspace_id","document_id") WHERE ("replaced_at" is null);--> statement-breakpoint
CREATE INDEX "context_chunk_units_unit_idx" ON "context_chunk_units" ("workspace_id","unit_id");--> statement-breakpoint
CREATE INDEX "context_dependencies_revision_idx" ON "context_dependencies" ("workspace_id","document_id","revision_id");--> statement-breakpoint
CREATE INDEX "context_documents_collection_idx" ON "context_documents" ("workspace_id","collection_id");--> statement-breakpoint
CREATE INDEX "context_embeddings_batch_idx" ON "context_embeddings" ("workspace_id","space_id","batch_id");--> statement-breakpoint
CREATE INDEX "context_revisions_supersedes_idx" ON "context_revisions" ("workspace_id","document_id","supersedes_id") WHERE ("supersedes_id" is not null);--> statement-breakpoint
CREATE INDEX "context_search_chunks_terms_idx" ON "context_search_chunks" USING gin ("terms");--> statement-breakpoint
CREATE INDEX "context_search_chunks_digest_idx" ON "context_search_chunks" ("workspace_id","content_sha256","build_id","attempt","ordinal");--> statement-breakpoint
CREATE INDEX "context_vector_batches_build_idx" ON "context_vector_batches" ("workspace_id","build_id","attempt","space_id");--> statement-breakpoint
CREATE UNIQUE INDEX "context_workspaces_default_idx" ON "context_workspaces" ("is_default") WHERE "is_default";--> statement-breakpoint
CREATE INDEX "workbench_versions_history_idx" ON "workbench_versions" ("user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "department_leaders_user_id_idx" ON "department_leaders" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "departments_code_active_uq" ON "departments" ("code") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "departments_parent_id_idx" ON "departments" ("parent_id");--> statement-breakpoint
CREATE INDEX "departments_list_order_idx" ON "departments" ("ancestors","sort_order","id") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "departments_ancestors_pattern_idx" ON "departments" ("ancestors" text_pattern_ops);--> statement-breakpoint
CREATE INDEX "departments_status_sort_idx" ON "departments" ("status","sort_order");--> statement-breakpoint
CREATE INDEX "role_departments_department_id_idx" ON "role_departments" ("department_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_departments_primary_uq" ON "user_departments" ("user_id") WHERE "is_primary";--> statement-breakpoint
CREATE INDEX "user_departments_department_id_idx" ON "user_departments" ("department_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dict_items_type_value_active_uq" ON "dict_items" ("dict_type_id","value") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "dict_items_type_sort_idx" ON "dict_items" ("dict_type_id","sort_order");--> statement-breakpoint
CREATE UNIQUE INDEX "dict_types_code_active_uq" ON "dict_types" ("code") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "dict_types_status_sort_idx" ON "dict_types" ("status","sort_order");--> statement-breakpoint
CREATE INDEX "enterprise_identities_user_idx" ON "enterprise_identities" ("user_id");--> statement-breakpoint
CREATE INDEX "enterprise_sync_runs_actor_idx" ON "enterprise_sync_runs" ("actor_id");--> statement-breakpoint
CREATE INDEX "export_attempts_reclaim_idx" ON "export_attempts" ("job_id") WHERE "outcome" is distinct from 'succeeded' and "outcome" is distinct from 'reclaimed';--> statement-breakpoint
CREATE INDEX "export_attempts_job_idx" ON "export_attempts" ("job_id");--> statement-breakpoint
CREATE INDEX "export_jobs_snapshot_due_idx" ON "export_jobs" ("snapshot_expires_at","id") WHERE "status" in ('failed','succeeded') and "snapshot_expires_at" is not null;--> statement-breakpoint
CREATE INDEX "export_jobs_owner_id_idx" ON "export_jobs" ("owner_id");--> statement-breakpoint
CREATE INDEX "export_jobs_department_id_idx" ON "export_jobs" ("department_id");--> statement-breakpoint
CREATE INDEX "export_jobs_resource_id_idx" ON "export_jobs" ("resource_id");--> statement-breakpoint
CREATE INDEX "export_jobs_status_created_idx" ON "export_jobs" ("status","created_at");--> statement-breakpoint
CREATE INDEX "export_jobs_completed_idx" ON "export_jobs" ("completed_at","id") WHERE "status" IN ('succeeded', 'failed');--> statement-breakpoint
CREATE INDEX "export_jobs_active_updated_idx" ON "export_jobs" ("status","updated_at") WHERE "status" IN ('pending', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_access_token_token_uq" ON "oauth_access_token" ("token");--> statement-breakpoint
CREATE INDEX "oauth_access_token_client_user_idx" ON "oauth_access_token" ("client_id","user_id");--> statement-breakpoint
CREATE INDEX "oauth_access_token_session_idx" ON "oauth_access_token" ("session_id");--> statement-breakpoint
CREATE INDEX "oauth_access_token_user_idx" ON "oauth_access_token" ("user_id");--> statement-breakpoint
CREATE INDEX "oauth_access_token_code_idx" ON "oauth_access_token" ("authorization_code_id");--> statement-breakpoint
CREATE INDEX "oauth_access_token_refresh_idx" ON "oauth_access_token" ("refresh_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_client_resource_pair_uq" ON "oauth_client_resource" ("client_id","resource_id");--> statement-breakpoint
CREATE INDEX "oauth_client_resource_resource_idx" ON "oauth_client_resource" ("resource_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_client_client_id_uq" ON "oauth_client" ("client_id");--> statement-breakpoint
CREATE INDEX "oauth_client_user_id_idx" ON "oauth_client" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_consent_client_user_uq" ON "oauth_consent" ("client_id","user_id");--> statement-breakpoint
CREATE INDEX "oauth_consent_user_id_idx" ON "oauth_consent" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_refresh_token_token_uq" ON "oauth_refresh_token" ("token");--> statement-breakpoint
CREATE INDEX "oauth_refresh_token_client_user_idx" ON "oauth_refresh_token" ("client_id","user_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_token_session_idx" ON "oauth_refresh_token" ("session_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_token_user_idx" ON "oauth_refresh_token" ("user_id");--> statement-breakpoint
CREATE INDEX "oauth_refresh_token_code_idx" ON "oauth_refresh_token" ("authorization_code_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_resource_identifier_uq" ON "oauth_resource" ("identifier");--> statement-breakpoint
CREATE INDEX "oauth_resource_signing_key_idx" ON "oauth_resource" ("signing_key_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_scope_key_uq" ON "idempotency_keys" ("scope","key");--> statement-breakpoint
CREATE INDEX "idempotency_keys_expires_at_idx" ON "idempotency_keys" ("expires_at");--> statement-breakpoint
CREATE INDEX "import_attempts_job_idx" ON "import_attempts" ("job_id");--> statement-breakpoint
CREATE INDEX "import_jobs_prune_idx" ON "import_jobs" ("completed_at","id") WHERE "records_pruned_at" is null and "stage" in ('done','cancelled');--> statement-breakpoint
CREATE INDEX "import_jobs_owner_id_idx" ON "import_jobs" ("owner_id");--> statement-breakpoint
CREATE INDEX "import_jobs_department_id_idx" ON "import_jobs" ("department_id");--> statement-breakpoint
CREATE INDEX "import_jobs_source_resource_id_idx" ON "import_jobs" ("source_resource_id");--> statement-breakpoint
CREATE INDEX "import_jobs_source_object_key_idx" ON "import_jobs" ("source_object_key");--> statement-breakpoint
CREATE INDEX "import_jobs_error_resource_id_idx" ON "import_jobs" ("error_resource_id");--> statement-breakpoint
CREATE INDEX "import_jobs_status_created_idx" ON "import_jobs" ("status","created_at");--> statement-breakpoint
CREATE INDEX "import_jobs_completed_idx" ON "import_jobs" ("completed_at","id") WHERE "status" IN ('succeeded', 'partial_failed', 'failed');--> statement-breakpoint
CREATE INDEX "import_jobs_active_updated_idx" ON "import_jobs" ("status","updated_at") WHERE "status" IN ('pending', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX "import_records_order_uq" ON "import_records" ("job_id","validation_id","ordinal");--> statement-breakpoint
CREATE UNIQUE INDEX "import_records_username_uq" ON "import_records" ("validation_id","username_key") WHERE "username_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "import_records_email_uq" ON "import_records" ("validation_id","email_key") WHERE "email_key" is not null;--> statement-breakpoint
CREATE INDEX "import_records_issues_idx" ON "import_records" ("job_id","validation_id","ordinal") WHERE "code" is not null;--> statement-breakpoint
CREATE INDEX "state_sessions_user_idx" ON "state_sessions" ("user_id","expires_at");--> statement-breakpoint
CREATE INDEX "state_sessions_expiry_idx" ON "state_sessions" ("expires_at");--> statement-breakpoint
CREATE INDEX "notice_reads_user_id_idx" ON "notice_reads" ("user_id");--> statement-breakpoint
CREATE INDEX "notices_status_pinned_published_idx" ON "notices" ("status","is_pinned","published_at") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "notices_active_created_idx" ON "notices" ("created_at") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "notices_publisher_id_idx" ON "notices" ("publisher_id");--> statement-breakpoint
CREATE INDEX "user_notifications_retention_idx" ON "user_notifications" ("created_at","id");--> statement-breakpoint
CREATE INDEX "user_notifications_recipient_created_idx" ON "user_notifications" ("recipient_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "user_notifications_recipient_unread_idx" ON "user_notifications" ("recipient_id","created_at" DESC NULLS LAST) WHERE ("read_at" is null);--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_events_pending_dedupe_uq" ON "outbox_events" ("task_name","dedupe_key") WHERE "delivered_at" IS NULL AND "dedupe_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "outbox_events_due_idx" ON "outbox_events" ("next_attempt_at","id") WHERE "delivered_at" IS NULL;--> statement-breakpoint
CREATE INDEX "outbox_events_delivered_idx" ON "outbox_events" ("delivered_at") WHERE "delivered_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "params_key_uq" ON "params" ("key");--> statement-breakpoint
CREATE INDEX "params_public_idx" ON "params" ("is_public");--> statement-breakpoint
CREATE INDEX "params_public_key_idx" ON "params" ("key") WHERE "is_public";--> statement-breakpoint
CREATE INDEX "params_created_at_id_idx" ON "params" ("created_at","id");--> statement-breakpoint
CREATE INDEX "proposals_actor_idx" ON "proposals" ("actor_id","id");--> statement-breakpoint
CREATE INDEX "proposals_reviewer_idx" ON "proposals" ("reviewer_id","id");--> statement-breakpoint
CREATE INDEX "proposals_decider_idx" ON "proposals" ("decided_by");--> statement-breakpoint
CREATE UNIQUE INDEX "resources_object_key_uq" ON "resources" ("object_key");--> statement-breakpoint
CREATE INDEX "resources_pending_reap_idx" ON "resources" ("purpose","created_at","id") WHERE "status"='pending' and "deleted_at" is null;--> statement-breakpoint
CREATE INDEX "resources_owner_id_idx" ON "resources" ("owner_id");--> statement-breakpoint
CREATE INDEX "resources_department_id_idx" ON "resources" ("department_id");--> statement-breakpoint
CREATE INDEX "resources_status_created_idx" ON "resources" ("status","created_at");--> statement-breakpoint
CREATE INDEX "resources_purpose_created_idx" ON "resources" ("purpose","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "storage_delete_queue_object_key_uq" ON "storage_delete_queue" ("object_key");--> statement-breakpoint
CREATE INDEX "storage_delete_queue_next_retry_idx" ON "storage_delete_queue" ("next_retry_at");--> statement-breakpoint
CREATE UNIQUE INDEX "storage_multipart_identity_uq" ON "storage_multipart_uploads" ("object_key","upload_id");--> statement-breakpoint
CREATE INDEX "storage_multipart_due_idx" ON "storage_multipart_uploads" ("next_retry_at");--> statement-breakpoint
CREATE INDEX "rls_opt_in_records_tenant_id_idx" ON "rls_opt_in_records" ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "roles_code_active_uq" ON "roles" ("code") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "roles_status_idx" ON "roles" ("status");--> statement-breakpoint
CREATE INDEX "state_entries_expiry_idx" ON "state_entries" ("expires_at");--> statement-breakpoint
CREATE INDEX "state_events_expiry_idx" ON "state_events" ("expires_at");--> statement-breakpoint
CREATE INDEX "state_leases_expiry_idx" ON "state_leases" ("expires_at");--> statement-breakpoint
CREATE INDEX "state_usage_subject_idx" ON "state_usage" ("subject","kind","expires_at");--> statement-breakpoint
CREATE INDEX "state_usage_expiry_idx" ON "state_usage" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_events_dedup_uq" ON "webhook_events" ("provider","merchant_account","event_id");--> statement-breakpoint
CREATE INDEX "webhook_events_received_idx" ON "webhook_events" ("received_at","id");--> statement-breakpoint
CREATE INDEX "webhook_events_reconcile_idx" ON "webhook_events" ("status","received_at");--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_conversation_id_ai_conversations_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "ai_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_runs" ADD CONSTRAINT "ai_runs_actor_id_user_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "ai_tool_execution_audit_logs" ADD CONSTRAINT "ai_tool_execution_audit_logs_audit_log_id_audit_logs_id_fkey" FOREIGN KEY ("audit_log_id") REFERENCES "audit_logs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_conversation_id_ai_conversations_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "ai_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_message_id_ai_messages_id_fkey" FOREIGN KEY ("message_id") REFERENCES "ai_messages"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_actor_id_user_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_approved_by_user_id_fkey" FOREIGN KEY ("approved_by") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_message_owner_fk" FOREIGN KEY ("conversation_id","message_id") REFERENCES "ai_messages"("conversation_id","id");--> statement-breakpoint
ALTER TABLE "approval_business_executions" ADD CONSTRAINT "approval_business_executions_RUd650niCbzR_fkey" FOREIGN KEY ("instance_id") REFERENCES "approval_instances"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approval_notifications" ADD CONSTRAINT "approval_notifications_event_id_approval_events_id_fkey" FOREIGN KEY ("event_id") REFERENCES "approval_events"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "approval_notifications" ADD CONSTRAINT "approval_notifications_recipient_id_user_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "approval_notifications" ADD CONSTRAINT "approval_notifications_rGrvzdbqNt0J_fkey" FOREIGN KEY ("notification_id") REFERENCES "user_notifications"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "approval_active_definitions" ADD CONSTRAINT "approval_active_definitions_OrIkLJrum616_fkey" FOREIGN KEY ("definition_id") REFERENCES "approval_definitions"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approval_active_definitions" ADD CONSTRAINT "approval_active_definitions_type_fk" FOREIGN KEY ("business_type","definition_id") REFERENCES "approval_definitions"("business_type","id");--> statement-breakpoint
ALTER TABLE "approval_assignments" ADD CONSTRAINT "approval_assignments_node_id_approval_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "approval_nodes"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approval_assignments" ADD CONSTRAINT "approval_assignments_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approval_events" ADD CONSTRAINT "approval_events_instance_id_approval_instances_id_fkey" FOREIGN KEY ("instance_id") REFERENCES "approval_instances"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approval_events" ADD CONSTRAINT "approval_events_node_id_approval_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "approval_nodes"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approval_events" ADD CONSTRAINT "approval_events_actor_id_user_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approval_events" ADD CONSTRAINT "approval_events_owner_fk" FOREIGN KEY ("instance_id","node_id") REFERENCES "approval_nodes"("instance_id","id");--> statement-breakpoint
ALTER TABLE "approval_instances" ADD CONSTRAINT "approval_instances_applicant_id_user_id_fkey" FOREIGN KEY ("applicant_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approval_instances" ADD CONSTRAINT "approval_instances_resubmission_of_approval_instances_id_fkey" FOREIGN KEY ("resubmission_of") REFERENCES "approval_instances"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approval_instances" ADD CONSTRAINT "approval_instances_version_fk" FOREIGN KEY ("version_id","definition_id","version") REFERENCES "approval_versions"("id","definition_id","version") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approval_instances" ADD CONSTRAINT "approval_instances_type_fk" FOREIGN KEY ("business_type","definition_id") REFERENCES "approval_definitions"("business_type","id");--> statement-breakpoint
ALTER TABLE "approval_instances" ADD CONSTRAINT "approval_instances_node_fk" FOREIGN KEY ("id","current_node_id") REFERENCES "approval_nodes"("instance_id","id");--> statement-breakpoint
ALTER TABLE "approval_nodes" ADD CONSTRAINT "approval_nodes_instance_id_approval_instances_id_fkey" FOREIGN KEY ("instance_id") REFERENCES "approval_instances"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approval_versions" ADD CONSTRAINT "approval_versions_definition_id_approval_definitions_id_fkey" FOREIGN KEY ("definition_id") REFERENCES "approval_definitions"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "approval_votes" ADD CONSTRAINT "approval_votes_05Qa1GgVJxlK_fkey" FOREIGN KEY ("node_id","user_id") REFERENCES "approval_assignments"("node_id","user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_id_user_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "login_logs" ADD CONSTRAINT "login_logs_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "passkey" ADD CONSTRAINT "passkey_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "two_factor" ADD CONSTRAINT "two_factor_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_id_roles_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_owners" ADD CONSTRAINT "memory_owners_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "memory_sources" ADD CONSTRAINT "memory_sources_user_id_memory_owners_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "memory_owners"("user_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "context_adoptions" ADD CONSTRAINT "context_adoptions_workspace_id_document_id_revision_id_fkey" FOREIGN KEY ("workspace_id","document_id","revision_id") REFERENCES "context_revisions"("workspace_id","document_id","id");--> statement-breakpoint
ALTER TABLE "context_build_stages" ADD CONSTRAINT "context_build_stages_workspace_id_build_id_fkey" FOREIGN KEY ("workspace_id","build_id") REFERENCES "context_builds"("workspace_id","id");--> statement-breakpoint
ALTER TABLE "context_builds" ADD CONSTRAINT "context_builds_workspace_id_document_id_revision_id_fkey" FOREIGN KEY ("workspace_id","document_id","revision_id") REFERENCES "context_revisions"("workspace_id","document_id","id");--> statement-breakpoint
ALTER TABLE "context_chunk_units" ADD CONSTRAINT "context_chunk_units_workspace_id_build_id_attempt_ordinal__fkey" FOREIGN KEY ("workspace_id","build_id","attempt","ordinal","document_id","revision_id") REFERENCES "context_chunks"("workspace_id","build_id","attempt","ordinal","document_id","revision_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "context_chunk_units" ADD CONSTRAINT "context_chunk_units_workspace_id_document_id_revision_id_u_fkey" FOREIGN KEY ("workspace_id","document_id","revision_id","unit_id") REFERENCES "context_evidence_units"("workspace_id","document_id","revision_id","id");--> statement-breakpoint
ALTER TABLE "context_chunks" ADD CONSTRAINT "context_chunks_workspace_id_document_id_revision_id_build__fkey" FOREIGN KEY ("workspace_id","document_id","revision_id","build_id") REFERENCES "context_builds"("workspace_id","document_id","revision_id","id");--> statement-breakpoint
ALTER TABLE "context_chunks" ADD CONSTRAINT "context_chunks_workspace_id_build_id_attempt_fkey" FOREIGN KEY ("workspace_id","build_id","attempt") REFERENCES "context_index_attempts"("workspace_id","build_id","attempt");--> statement-breakpoint
ALTER TABLE "context_collection_targets" ADD CONSTRAINT "context_collection_targets_workspace_id_collection_id_audi_fkey" FOREIGN KEY ("workspace_id","collection_id","audience") REFERENCES "context_collections"("workspace_id","id","audience");--> statement-breakpoint
ALTER TABLE "context_collections" ADD CONSTRAINT "context_collections_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "context_workspaces"("id");--> statement-breakpoint
ALTER TABLE "context_dependencies" ADD CONSTRAINT "context_dependencies_workspace_id_representation_id_fkey" FOREIGN KEY ("workspace_id","representation_id") REFERENCES "context_representations"("workspace_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "context_dependencies" ADD CONSTRAINT "context_dependencies_workspace_id_document_id_revision_id__fkey" FOREIGN KEY ("workspace_id","document_id","revision_id","unit_id") REFERENCES "context_evidence_units"("workspace_id","document_id","revision_id","id");--> statement-breakpoint
ALTER TABLE "context_document_targets" ADD CONSTRAINT "context_document_targets_workspace_id_document_id_audience_fkey" FOREIGN KEY ("workspace_id","document_id","audience") REFERENCES "context_documents"("workspace_id","id","audience");--> statement-breakpoint
ALTER TABLE "context_documents" ADD CONSTRAINT "context_documents_workspace_id_collection_id_fkey" FOREIGN KEY ("workspace_id","collection_id") REFERENCES "context_collections"("workspace_id","id");--> statement-breakpoint
ALTER TABLE "context_embeddings" ADD CONSTRAINT "context_embeddings_space_fkey" FOREIGN KEY ("workspace_id","space_id","dimensions") REFERENCES "context_vector_spaces"("workspace_id","space_id","dimensions");--> statement-breakpoint
ALTER TABLE "context_embeddings" ADD CONSTRAINT "context_embeddings_batch_fkey" FOREIGN KEY ("workspace_id","space_id","batch_id") REFERENCES "context_vector_batches"("workspace_id","space_id","id");--> statement-breakpoint
ALTER TABLE "context_evidence_units" ADD CONSTRAINT "context_evidence_units_workspace_id_document_id_revision_i_fkey" FOREIGN KEY ("workspace_id","document_id","revision_id") REFERENCES "context_revisions"("workspace_id","document_id","id");--> statement-breakpoint
ALTER TABLE "context_index_attempts" ADD CONSTRAINT "context_index_attempts_workspace_id_build_id_fkey" FOREIGN KEY ("workspace_id","build_id") REFERENCES "context_builds"("workspace_id","id");--> statement-breakpoint
ALTER TABLE "context_publications" ADD CONSTRAINT "context_publications_workspace_id_document_id_publish_seq__fkey" FOREIGN KEY ("workspace_id","document_id","publish_seq","desired_build_id") REFERENCES "context_builds"("workspace_id","document_id","publish_seq","id");--> statement-breakpoint
ALTER TABLE "context_publications" ADD CONSTRAINT "context_publications_workspace_id_document_id_active_seq_a_fkey" FOREIGN KEY ("workspace_id","document_id","active_seq","active_build_id") REFERENCES "context_builds"("workspace_id","document_id","publish_seq","id");--> statement-breakpoint
ALTER TABLE "context_representations" ADD CONSTRAINT "context_representations_workspace_id_id_fkey" FOREIGN KEY ("workspace_id","id") REFERENCES "context_representation_ids"("workspace_id","id");--> statement-breakpoint
ALTER TABLE "context_revisions" ADD CONSTRAINT "context_revisions_workspace_id_document_id_fkey" FOREIGN KEY ("workspace_id","document_id") REFERENCES "context_documents"("workspace_id","id");--> statement-breakpoint
ALTER TABLE "context_revisions" ADD CONSTRAINT "context_revisions_workspace_id_document_id_supersedes_id_fkey" FOREIGN KEY ("workspace_id","document_id","supersedes_id") REFERENCES "context_revisions"("workspace_id","document_id","id");--> statement-breakpoint
ALTER TABLE "context_search_chunks" ADD CONSTRAINT "context_search_chunks_group_fkey" FOREIGN KEY ("workspace_id","build_id","attempt") REFERENCES "context_search_groups"("workspace_id","build_id","attempt") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "context_search_chunks" ADD CONSTRAINT "context_search_chunks_source_fkey" FOREIGN KEY ("workspace_id","build_id","attempt","ordinal","document_id","revision_id") REFERENCES "context_chunks"("workspace_id","build_id","attempt","ordinal","document_id","revision_id");--> statement-breakpoint
ALTER TABLE "context_search_groups" ADD CONSTRAINT "context_search_groups_attempt_fkey" FOREIGN KEY ("workspace_id","build_id","attempt") REFERENCES "context_index_attempts"("workspace_id","build_id","attempt");--> statement-breakpoint
ALTER TABLE "context_vector_batches" ADD CONSTRAINT "context_vector_batches_space_fkey" FOREIGN KEY ("workspace_id","space_id") REFERENCES "context_vector_spaces"("workspace_id","space_id");--> statement-breakpoint
ALTER TABLE "context_vector_batches" ADD CONSTRAINT "context_vector_batches_attempt_fkey" FOREIGN KEY ("workspace_id","build_id","attempt") REFERENCES "context_index_attempts"("workspace_id","build_id","attempt");--> statement-breakpoint
ALTER TABLE "context_vector_spaces" ADD CONSTRAINT "context_vector_spaces_workspace_fkey" FOREIGN KEY ("workspace_id") REFERENCES "context_workspaces"("id");--> statement-breakpoint
ALTER TABLE "workbench_selections" ADD CONSTRAINT "workbench_selections_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workbench_selections" ADD CONSTRAINT "workbench_selections_owner_fk" FOREIGN KEY ("user_id","version_id") REFERENCES "workbench_versions"("user_id","id");--> statement-breakpoint
ALTER TABLE "workbench_versions" ADD CONSTRAINT "workbench_versions_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "workbench_versions" ADD CONSTRAINT "workbench_versions_source_fk" FOREIGN KEY ("user_id","source_version_id") REFERENCES "workbench_versions"("user_id","id");--> statement-breakpoint
ALTER TABLE "department_leaders" ADD CONSTRAINT "department_leaders_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "department_leaders" ADD CONSTRAINT "department_leaders_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "departments" ADD CONSTRAINT "departments_parent_id_departments_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "departments"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "role_departments" ADD CONSTRAINT "role_departments_role_id_roles_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "role_departments" ADD CONSTRAINT "role_departments_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_departments" ADD CONSTRAINT "user_departments_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_departments" ADD CONSTRAINT "user_departments_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "dict_items" ADD CONSTRAINT "dict_items_dict_type_id_dict_types_id_fkey" FOREIGN KEY ("dict_type_id") REFERENCES "dict_types"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "enterprise_identities" ADD CONSTRAINT "enterprise_identities_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "enterprise_identities" ADD CONSTRAINT "enterprise_identities_05ouLov0ZUvz_fkey" FOREIGN KEY ("tenant_id","connector_id") REFERENCES "enterprise_connectors"("tenant_id","id");--> statement-breakpoint
ALTER TABLE "enterprise_sync_runs" ADD CONSTRAINT "enterprise_sync_runs_actor_id_user_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "enterprise_sync_runs" ADD CONSTRAINT "enterprise_sync_runs_cplviylCBPll_fkey" FOREIGN KEY ("tenant_id","connector_id") REFERENCES "enterprise_connectors"("tenant_id","id");--> statement-breakpoint
ALTER TABLE "export_attempts" ADD CONSTRAINT "export_attempts_job_id_export_jobs_id_fkey" FOREIGN KEY ("job_id") REFERENCES "export_jobs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "export_records" ADD CONSTRAINT "export_records_job_id_export_jobs_id_fkey" FOREIGN KEY ("job_id") REFERENCES "export_jobs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_client_id_oauth_client_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_session_id_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_refresh_id_oauth_refresh_token_id_fkey" FOREIGN KEY ("refresh_id") REFERENCES "oauth_refresh_token"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_client_resource" ADD CONSTRAINT "oauth_client_resource_client_id_oauth_client_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_client_resource" ADD CONSTRAINT "oauth_client_resource_dn2L1gs9Dolm_fkey" FOREIGN KEY ("resource_id") REFERENCES "oauth_resource"("identifier") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_consent" ADD CONSTRAINT "oauth_consent_client_id_oauth_client_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_consent" ADD CONSTRAINT "oauth_consent_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_client_id_oauth_client_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_session_id_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_resource" ADD CONSTRAINT "oauth_resource_signing_key_id_jwks_id_fkey" FOREIGN KEY ("signing_key_id") REFERENCES "jwks"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "import_attempts" ADD CONSTRAINT "import_attempts_job_id_import_jobs_id_fkey" FOREIGN KEY ("job_id") REFERENCES "import_jobs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "import_jobs" ADD CONSTRAINT "import_jobs_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "import_jobs" ADD CONSTRAINT "import_jobs_source_resource_id_resources_id_fkey" FOREIGN KEY ("source_resource_id") REFERENCES "resources"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "import_jobs" ADD CONSTRAINT "import_jobs_error_resource_id_resources_id_fkey" FOREIGN KEY ("error_resource_id") REFERENCES "resources"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "import_records" ADD CONSTRAINT "import_records_job_id_import_jobs_id_fkey" FOREIGN KEY ("job_id") REFERENCES "import_jobs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notice_reads" ADD CONSTRAINT "notice_reads_notice_id_notices_id_fkey" FOREIGN KEY ("notice_id") REFERENCES "notices"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notice_reads" ADD CONSTRAINT "notice_reads_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notices" ADD CONSTRAINT "notices_publisher_id_user_id_fkey" FOREIGN KEY ("publisher_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_recipient_id_user_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_actor_id_user_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_reviewer_id_user_id_fkey" FOREIGN KEY ("reviewer_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_decided_by_user_id_fkey" FOREIGN KEY ("decided_by") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "resources" ADD CONSTRAINT "resources_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
CREATE VIEW "context_ready_builds" WITH (security_invoker = true) AS (select "b"."workspace_id", "b"."document_id", "b"."revision_id", "b"."id", "b"."publish_seq", "i"."attempt", "i"."target", "i"."result_sha256" from "context_builds" "b" inner join "context_build_stages" "s" on ("s"."workspace_id","s"."build_id")=("b"."workspace_id","b"."id") inner join "context_build_stages" "i" on ("i"."workspace_id","i"."build_id")=("b"."workspace_id","b"."id") inner join "context_index_attempts" "a" on ("a"."workspace_id","a"."build_id","a"."attempt")=("i"."workspace_id","i"."build_id","i"."attempt") where "s"."stage"='parse' AND "s"."status"='done' AND "i"."stage"='index' AND "i"."status"='done');--> statement-breakpoint
CREATE POLICY "enterprise_connectors_tenant_isolation" ON "enterprise_connectors" AS PERMISSIVE FOR ALL TO public USING (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)) WITH CHECK (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid));--> statement-breakpoint
CREATE POLICY "enterprise_identities_tenant_isolation" ON "enterprise_identities" AS PERMISSIVE FOR ALL TO public USING (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)) WITH CHECK (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid));--> statement-breakpoint
CREATE POLICY "enterprise_sync_runs_tenant_isolation" ON "enterprise_sync_runs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)) WITH CHECK (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid));--> statement-breakpoint
CREATE POLICY "rls_opt_in_tenant_isolation" ON "rls_opt_in_records" AS PERMISSIVE FOR ALL TO public USING (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)) WITH CHECK (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid));