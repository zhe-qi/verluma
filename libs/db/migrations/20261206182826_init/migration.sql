CREATE TYPE "ai_approval_status" AS ENUM('not_required', 'pending', 'approved', 'rejected', 'expired');--> statement-breakpoint
CREATE TYPE "ai_conversation_status" AS ENUM('active', 'archived');--> statement-breakpoint
CREATE TYPE "ai_message_finish_reason" AS ENUM('stop', 'tool_calls', 'length', 'content_filter', 'aborted', 'error');--> statement-breakpoint
CREATE TYPE "ai_message_role" AS ENUM('user', 'assistant', 'system');--> statement-breakpoint
CREATE TYPE "ai_tool_execution_status" AS ENUM('pending', 'running', 'succeeded', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "ai_tool_risk_tier" AS ENUM('read', 'client', 'write');--> statement-breakpoint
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
CREATE TYPE "resource_purpose" AS ENUM('general', 'avatar', 'export_artifact', 'import_source', 'import_error_report');--> statement-breakpoint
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
	"page_context" jsonb,
	"model_id" text,
	"finish_reason" "ai_message_finish_reason",
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"latency_ms" integer,
	"trace_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_messages_conversation_sequence_uq" UNIQUE("conversation_id","sequence"),
	CONSTRAINT "ai_messages_sequence_positive" CHECK ("sequence" >= 1),
	CONSTRAINT "ai_messages_input_tokens_non_negative" CHECK ("input_tokens" >= 0),
	CONSTRAINT "ai_messages_output_tokens_non_negative" CHECK ("output_tokens" >= 0),
	CONSTRAINT "ai_messages_latency_ms_non_negative" CHECK ("latency_ms" >= 0)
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
	"device_public_key" text,
	"device_refresh_slot" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_dbsc_binding_consistent" CHECK (NOT "device_bound" OR ("device_public_key" IS NOT NULL AND "device_refresh_slot" IS NOT NULL))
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
	"user_id" uuid,
	"role_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_roles_pk" PRIMARY KEY("user_id","role_id")
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"name" text NOT NULL,
	"email" text,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"username" text,
	"display_username" text,
	"department_id" uuid,
	"status" "record_status" DEFAULT 'active'::"record_status" NOT NULL,
	"is_super_admin" boolean DEFAULT false NOT NULL,
	"two_factor_enabled" boolean DEFAULT false NOT NULL,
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
	"publisher_id" uuid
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
	"ai_execution_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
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
	"scope_enforced" boolean DEFAULT true NOT NULL,
	"status" "export_job_status" DEFAULT 'pending'::"export_job_status" NOT NULL,
	"format" "export_file_format" DEFAULT 'csv'::"export_file_format" NOT NULL,
	"filters" jsonb,
	"resource_id" uuid,
	"row_count" integer,
	"error_message" text,
	"completed_at" timestamp with time zone,
	CONSTRAINT "export_jobs_row_count_non_negative" CHECK ("row_count" IS NULL OR "row_count" >= 0)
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
	"total_rows" integer,
	"success_rows" integer,
	"failed_rows" integer,
	"error_resource_id" uuid,
	"error_message" text,
	"completed_at" timestamp with time zone,
	CONSTRAINT "import_jobs_rows_non_negative" CHECK (("total_rows" IS NULL OR "total_rows" >= 0)
        AND ("success_rows" IS NULL OR "success_rows" >= 0)
        AND ("failed_rows" IS NULL OR "failed_rows" >= 0)),
	CONSTRAINT "import_jobs_rows_within_total" CHECK ("total_rows" IS NULL
        OR COALESCE("success_rows", 0) + COALESCE("failed_rows", 0) <= "total_rows")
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
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processing_started_at" timestamp with time zone,
	"processed_at" timestamp with time zone,
	CONSTRAINT "webhook_events_attempts_non_negative" CHECK ("attempts" >= 0)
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
	"status" "record_status" DEFAULT 'active'::"record_status" NOT NULL,
	"leader_user_id" uuid
);
--> statement-breakpoint
CREATE TABLE "role_departments" (
	"role_id" uuid,
	"department_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "role_departments_pk" PRIMARY KEY("role_id","department_id")
);
--> statement-breakpoint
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
	"permissions" text[] DEFAULT '{}'::text[] NOT NULL,
	"is_system" boolean DEFAULT false NOT NULL,
	"status" "record_status" DEFAULT 'active'::"record_status" NOT NULL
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
	"is_default" boolean DEFAULT false NOT NULL,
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
	"purpose" "resource_purpose" DEFAULT 'general'::"resource_purpose" NOT NULL,
	"checksum_sha256" text,
	"etag" text,
	"version_id" text,
	"owner_id" uuid,
	"department_id" uuid,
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
CREATE TABLE "rls_opt_in_records" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"tenant_id" uuid NOT NULL,
	"label" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "rls_opt_in_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "rls_opt_in_records" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "ai_conversations_user_active_idx" ON "ai_conversations" ("user_id","last_message_at" DESC NULLS LAST) WHERE "deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "ai_conversations_dept_created_idx" ON "ai_conversations" ("department_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_conversations_created_at_idx" ON "ai_conversations" ("created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_messages_trace_id_idx" ON "ai_messages" ("trace_id");--> statement-breakpoint
CREATE INDEX "ai_messages_dept_created_idx" ON "ai_messages" ("department_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_tool_exec_audit_logs_audit_id_idx" ON "ai_tool_execution_audit_logs" ("audit_log_id");--> statement-breakpoint
CREATE INDEX "ai_tool_executions_pending_idx" ON "ai_tool_executions" ("actor_id","approval_status","expires_at") WHERE "approval_status" = 'pending';--> statement-breakpoint
CREATE INDEX "ai_tool_executions_actor_created_idx" ON "ai_tool_executions" ("actor_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_tool_executions_approved_by_idx" ON "ai_tool_executions" ("approved_by") WHERE "approved_by" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ai_tool_executions_dept_created_idx" ON "ai_tool_executions" ("department_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_tool_executions_tool_created_idx" ON "ai_tool_executions" ("tool_name","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ai_tool_executions_message_id_idx" ON "ai_tool_executions" ("message_id");--> statement-breakpoint
CREATE INDEX "account_user_id_idx" ON "account" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "account_provider_account_uq" ON "account" ("provider_id","account_id");--> statement-breakpoint
CREATE INDEX "passkey_user_id_idx" ON "passkey" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "passkey_credential_id_uq" ON "passkey" ("credential_id");--> statement-breakpoint
CREATE UNIQUE INDEX "session_token_uq" ON "session" ("token");--> statement-breakpoint
CREATE INDEX "session_user_id_idx" ON "session" ("user_id");--> statement-breakpoint
CREATE INDEX "session_expires_at_idx" ON "session" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "two_factor_user_id_uq" ON "two_factor" ("user_id");--> statement-breakpoint
CREATE INDEX "user_roles_role_id_idx" ON "user_roles" ("role_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_email_uq" ON "user" ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "user_username_uq" ON "user" ("username");--> statement-breakpoint
CREATE INDEX "user_department_id_idx" ON "user" ("department_id");--> statement-breakpoint
CREATE INDEX "user_status_idx" ON "user" ("status");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" ("identifier");--> statement-breakpoint
CREATE INDEX "verification_expires_at_idx" ON "verification" ("expires_at");--> statement-breakpoint
CREATE INDEX "notice_reads_user_id_idx" ON "notice_reads" ("user_id");--> statement-breakpoint
CREATE INDEX "notices_status_pinned_published_idx" ON "notices" ("status","is_pinned","published_at") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "notices_active_created_idx" ON "notices" ("created_at") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "notices_publisher_id_idx" ON "notices" ("publisher_id");--> statement-breakpoint
CREATE INDEX "user_notifications_recipient_created_idx" ON "user_notifications" ("recipient_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "user_notifications_recipient_unread_idx" ON "user_notifications" ("recipient_id","created_at" DESC NULLS LAST) WHERE ("read_at" is null);--> statement-breakpoint
CREATE INDEX "audit_logs_actor_id_idx" ON "audit_logs" ("actor_id");--> statement-breakpoint
CREATE INDEX "audit_logs_department_id_idx" ON "audit_logs" ("department_id");--> statement-breakpoint
CREATE INDEX "audit_logs_resource_idx" ON "audit_logs" ("resource_type","resource_id");--> statement-breakpoint
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs" ("created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_trace_id_idx" ON "audit_logs" ("trace_id");--> statement-breakpoint
CREATE INDEX "export_jobs_owner_id_idx" ON "export_jobs" ("owner_id");--> statement-breakpoint
CREATE INDEX "export_jobs_department_id_idx" ON "export_jobs" ("department_id");--> statement-breakpoint
CREATE INDEX "export_jobs_resource_id_idx" ON "export_jobs" ("resource_id");--> statement-breakpoint
CREATE INDEX "export_jobs_status_created_idx" ON "export_jobs" ("status","created_at");--> statement-breakpoint
CREATE INDEX "export_jobs_active_updated_idx" ON "export_jobs" ("status","updated_at") WHERE "status" IN ('pending', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_scope_key_uq" ON "idempotency_keys" ("scope","key");--> statement-breakpoint
CREATE INDEX "idempotency_keys_expires_at_idx" ON "idempotency_keys" ("expires_at");--> statement-breakpoint
CREATE INDEX "import_jobs_owner_id_idx" ON "import_jobs" ("owner_id");--> statement-breakpoint
CREATE INDEX "import_jobs_department_id_idx" ON "import_jobs" ("department_id");--> statement-breakpoint
CREATE INDEX "import_jobs_source_resource_id_idx" ON "import_jobs" ("source_resource_id");--> statement-breakpoint
CREATE INDEX "import_jobs_source_object_key_idx" ON "import_jobs" ("source_object_key");--> statement-breakpoint
CREATE INDEX "import_jobs_error_resource_id_idx" ON "import_jobs" ("error_resource_id");--> statement-breakpoint
CREATE INDEX "import_jobs_status_created_idx" ON "import_jobs" ("status","created_at");--> statement-breakpoint
CREATE INDEX "import_jobs_active_updated_idx" ON "import_jobs" ("status","updated_at") WHERE "status" IN ('pending', 'running');--> statement-breakpoint
CREATE INDEX "login_logs_user_id_idx" ON "login_logs" ("user_id");--> statement-breakpoint
CREATE INDEX "login_logs_department_id_idx" ON "login_logs" ("department_id");--> statement-breakpoint
CREATE INDEX "login_logs_event_type_created_idx" ON "login_logs" ("event_type","created_at");--> statement-breakpoint
CREATE INDEX "login_logs_username_created_idx" ON "login_logs" ("username","created_at");--> statement-breakpoint
CREATE INDEX "login_logs_ip_address_created_idx" ON "login_logs" ("ip_address","created_at");--> statement-breakpoint
CREATE INDEX "login_logs_created_at_idx" ON "login_logs" ("created_at");--> statement-breakpoint
CREATE INDEX "login_logs_trace_id_idx" ON "login_logs" ("trace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_events_dedup_uq" ON "webhook_events" ("provider","merchant_account","event_id");--> statement-breakpoint
CREATE INDEX "webhook_events_reconcile_idx" ON "webhook_events" ("status","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "departments_code_active_uq" ON "departments" ("code") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "departments_parent_id_idx" ON "departments" ("parent_id");--> statement-breakpoint
CREATE INDEX "departments_leader_user_id_idx" ON "departments" ("leader_user_id") WHERE "leader_user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "departments_list_order_idx" ON "departments" ("ancestors","sort_order","id") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "departments_ancestors_pattern_idx" ON "departments" ("ancestors" text_pattern_ops);--> statement-breakpoint
CREATE INDEX "departments_status_sort_idx" ON "departments" ("status","sort_order");--> statement-breakpoint
CREATE INDEX "role_departments_department_id_idx" ON "role_departments" ("department_id");--> statement-breakpoint
CREATE UNIQUE INDEX "roles_code_active_uq" ON "roles" ("code") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "roles_status_idx" ON "roles" ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "dict_items_type_value_active_uq" ON "dict_items" ("dict_type_id","value") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "dict_items_type_sort_idx" ON "dict_items" ("dict_type_id","sort_order");--> statement-breakpoint
CREATE UNIQUE INDEX "dict_types_code_active_uq" ON "dict_types" ("code") WHERE ("deleted_at" is null);--> statement-breakpoint
CREATE INDEX "dict_types_status_sort_idx" ON "dict_types" ("status","sort_order");--> statement-breakpoint
CREATE UNIQUE INDEX "params_key_uq" ON "params" ("key");--> statement-breakpoint
CREATE INDEX "params_public_idx" ON "params" ("is_public");--> statement-breakpoint
CREATE INDEX "params_public_key_idx" ON "params" ("key") WHERE "is_public";--> statement-breakpoint
CREATE INDEX "params_created_at_id_idx" ON "params" ("created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "resources_object_key_uq" ON "resources" ("object_key");--> statement-breakpoint
CREATE INDEX "resources_owner_id_idx" ON "resources" ("owner_id");--> statement-breakpoint
CREATE INDEX "resources_department_id_idx" ON "resources" ("department_id");--> statement-breakpoint
CREATE INDEX "resources_status_created_idx" ON "resources" ("status","created_at");--> statement-breakpoint
CREATE INDEX "resources_purpose_created_idx" ON "resources" ("purpose","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "storage_delete_queue_object_key_uq" ON "storage_delete_queue" ("object_key");--> statement-breakpoint
CREATE INDEX "storage_delete_queue_next_retry_idx" ON "storage_delete_queue" ("next_retry_at");--> statement-breakpoint
CREATE INDEX "rls_opt_in_records_tenant_id_idx" ON "rls_opt_in_records" ("tenant_id");--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_conversation_id_ai_conversations_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "ai_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ai_tool_execution_audit_logs" ADD CONSTRAINT "ai_tool_execution_audit_logs_yK6aiplNYs9T_fkey" FOREIGN KEY ("execution_id") REFERENCES "ai_tool_executions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_tool_execution_audit_logs" ADD CONSTRAINT "ai_tool_execution_audit_logs_audit_log_id_audit_logs_id_fkey" FOREIGN KEY ("audit_log_id") REFERENCES "audit_logs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_conversation_id_ai_conversations_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "ai_conversations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_message_id_ai_messages_id_fkey" FOREIGN KEY ("message_id") REFERENCES "ai_messages"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_actor_id_user_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ai_tool_executions" ADD CONSTRAINT "ai_tool_executions_approved_by_user_id_fkey" FOREIGN KEY ("approved_by") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "passkey" ADD CONSTRAINT "passkey_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "two_factor" ADD CONSTRAINT "two_factor_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_id_roles_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "notice_reads" ADD CONSTRAINT "notice_reads_notice_id_notices_id_fkey" FOREIGN KEY ("notice_id") REFERENCES "notices"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notice_reads" ADD CONSTRAINT "notice_reads_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notices" ADD CONSTRAINT "notices_publisher_id_user_id_fkey" FOREIGN KEY ("publisher_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_recipient_id_user_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_id_user_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "import_jobs" ADD CONSTRAINT "import_jobs_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "import_jobs" ADD CONSTRAINT "import_jobs_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "import_jobs" ADD CONSTRAINT "import_jobs_source_resource_id_resources_id_fkey" FOREIGN KEY ("source_resource_id") REFERENCES "resources"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "import_jobs" ADD CONSTRAINT "import_jobs_error_resource_id_resources_id_fkey" FOREIGN KEY ("error_resource_id") REFERENCES "resources"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "login_logs" ADD CONSTRAINT "login_logs_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "login_logs" ADD CONSTRAINT "login_logs_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "departments" ADD CONSTRAINT "departments_parent_id_departments_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "departments"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "role_departments" ADD CONSTRAINT "role_departments_role_id_roles_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "role_departments" ADD CONSTRAINT "role_departments_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dict_items" ADD CONSTRAINT "dict_items_dict_type_id_dict_types_id_fkey" FOREIGN KEY ("dict_type_id") REFERENCES "dict_types"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "resources" ADD CONSTRAINT "resources_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "resources" ADD CONSTRAINT "resources_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
CREATE POLICY "rls_opt_in_tenant_isolation" ON "rls_opt_in_records" AS PERMISSIVE FOR ALL TO public USING (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)) WITH CHECK (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid));--> statement-breakpoint
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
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
      AND table_name NOT IN ('ai_conversations', 'ai_tool_executions')
  LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
      t || '_set_updated_at', t
    );
  END LOOP;
END $$;
