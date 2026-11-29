CREATE TYPE "data_scope_type" AS ENUM('ALL', 'DEPT_AND_CHILDREN', 'DEPT_ONLY', 'CUSTOM', 'SELF_ONLY');--> statement-breakpoint
CREATE TYPE "export_file_format" AS ENUM('csv', 'xlsx');--> statement-breakpoint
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
	"counter" integer NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"aaguid" text,
	CONSTRAINT "passkey_counter_non_negative" CHECK ("counter" >= 0)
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
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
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
	"created_at" timestamptz DEFAULT now() NOT NULL,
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
	"read_at" timestamptz DEFAULT now() NOT NULL,
	CONSTRAINT "notice_reads_pk" PRIMARY KEY("notice_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "notices" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamptz DEFAULT now() NOT NULL,
	"updated_at" timestamptz DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"deleted_at" timestamptz,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"notice_type" "notice_type" DEFAULT 'announcement'::"notice_type" NOT NULL,
	"status" "notice_status" DEFAULT 'draft'::"notice_status" NOT NULL,
	"target_scope" "notice_target_scope" DEFAULT 'all'::"notice_target_scope" NOT NULL,
	"target_department_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"target_role_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"is_pinned" boolean DEFAULT false NOT NULL,
	"published_at" timestamptz,
	"revoked_at" timestamptz,
	"publisher_id" uuid
);
--> statement-breakpoint
CREATE TABLE "user_notifications" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamptz DEFAULT now() NOT NULL,
	"recipient_id" uuid NOT NULL,
	"category" "notification_category" DEFAULT 'system'::"notification_category" NOT NULL,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"action_url" text,
	"meta" jsonb,
	"read_at" timestamptz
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
	"created_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "export_jobs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamptz DEFAULT now() NOT NULL,
	"updated_at" timestamptz DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"owner_id" uuid NOT NULL,
	"department_id" uuid,
	"job_type" text NOT NULL,
	"status" "export_job_status" DEFAULT 'pending'::"export_job_status" NOT NULL,
	"format" "export_file_format" DEFAULT 'csv'::"export_file_format" NOT NULL,
	"filters" jsonb,
	"resource_id" uuid,
	"row_count" integer,
	"error_message" text,
	"completed_at" timestamptz,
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
	"expires_at" timestamptz NOT NULL,
	"created_at" timestamptz DEFAULT now() NOT NULL,
	"updated_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "import_jobs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamptz DEFAULT now() NOT NULL,
	"updated_at" timestamptz DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"owner_id" uuid NOT NULL,
	"department_id" uuid,
	"job_type" text NOT NULL,
	"status" "import_job_status" DEFAULT 'pending'::"import_job_status" NOT NULL,
	"original_filename" text NOT NULL,
	"source_object_key" text NOT NULL,
	"total_rows" integer,
	"success_rows" integer,
	"failed_rows" integer,
	"error_resource_id" uuid,
	"error_message" text,
	"completed_at" timestamptz,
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
	"created_at" timestamptz DEFAULT now() NOT NULL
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
	"received_at" timestamptz DEFAULT now() NOT NULL,
	"processing_started_at" timestamptz,
	"processed_at" timestamptz,
	CONSTRAINT "webhook_events_attempts_non_negative" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "departments" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamptz DEFAULT now() NOT NULL,
	"updated_at" timestamptz DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"deleted_at" timestamptz,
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
	"created_at" timestamptz DEFAULT now() NOT NULL,
	CONSTRAINT "role_departments_pk" PRIMARY KEY("role_id","department_id")
);
--> statement-breakpoint
CREATE TABLE "roles" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"created_at" timestamptz DEFAULT now() NOT NULL,
	"updated_at" timestamptz DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"deleted_at" timestamptz,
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
	"created_at" timestamptz DEFAULT now() NOT NULL,
	"updated_at" timestamptz DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"deleted_at" timestamptz,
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
	"created_at" timestamptz DEFAULT now() NOT NULL,
	"updated_at" timestamptz DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"deleted_at" timestamptz,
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
	"created_at" timestamptz DEFAULT now() NOT NULL,
	"updated_at" timestamptz DEFAULT now() NOT NULL,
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
	"created_at" timestamptz DEFAULT now() NOT NULL,
	"updated_at" timestamptz DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"deleted_at" timestamptz,
	"object_key" text NOT NULL,
	"original_name" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"visibility" "resource_visibility" DEFAULT 'private'::"resource_visibility" NOT NULL,
	"status" "resource_upload_status" DEFAULT 'pending'::"resource_upload_status" NOT NULL,
	"checksum_sha256" text,
	"etag" text,
	"owner_id" uuid,
	"department_id" uuid,
	CONSTRAINT "resources_size_bytes_non_negative" CHECK ("size_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "rls_opt_in_records" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"tenant_id" uuid NOT NULL,
	"label" text NOT NULL,
	"created_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "rls_opt_in_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "rls_opt_in_records" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "account_user_id_idx" ON "account" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "account_provider_account_uq" ON "account" ("provider_id","account_id");--> statement-breakpoint
CREATE INDEX "passkey_user_id_idx" ON "passkey" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "passkey_credential_id_uq" ON "passkey" ("credential_id");--> statement-breakpoint
CREATE UNIQUE INDEX "session_token_uq" ON "session" ("token");--> statement-breakpoint
CREATE INDEX "session_user_id_idx" ON "session" ("user_id");--> statement-breakpoint
CREATE INDEX "session_expires_at_idx" ON "session" ("expires_at");--> statement-breakpoint
CREATE INDEX "two_factor_secret_idx" ON "two_factor" ("secret");--> statement-breakpoint
CREATE INDEX "two_factor_user_id_idx" ON "two_factor" ("user_id");--> statement-breakpoint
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
CREATE INDEX "user_notifications_recipient_read_created_idx" ON "user_notifications" ("recipient_id","read_at","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_actor_id_idx" ON "audit_logs" ("actor_id");--> statement-breakpoint
CREATE INDEX "audit_logs_department_id_idx" ON "audit_logs" ("department_id");--> statement-breakpoint
CREATE INDEX "audit_logs_resource_idx" ON "audit_logs" ("resource_type","resource_id");--> statement-breakpoint
CREATE INDEX "audit_logs_created_at_idx" ON "audit_logs" ("created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_trace_id_idx" ON "audit_logs" ("trace_id");--> statement-breakpoint
CREATE INDEX "export_jobs_owner_id_idx" ON "export_jobs" ("owner_id");--> statement-breakpoint
CREATE INDEX "export_jobs_department_id_idx" ON "export_jobs" ("department_id");--> statement-breakpoint
CREATE INDEX "export_jobs_resource_id_idx" ON "export_jobs" ("resource_id");--> statement-breakpoint
CREATE INDEX "export_jobs_status_created_idx" ON "export_jobs" ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_scope_key_uq" ON "idempotency_keys" ("scope","key");--> statement-breakpoint
CREATE INDEX "idempotency_keys_expires_at_idx" ON "idempotency_keys" ("expires_at");--> statement-breakpoint
CREATE INDEX "import_jobs_owner_id_idx" ON "import_jobs" ("owner_id");--> statement-breakpoint
CREATE INDEX "import_jobs_department_id_idx" ON "import_jobs" ("department_id");--> statement-breakpoint
CREATE INDEX "import_jobs_error_resource_id_idx" ON "import_jobs" ("error_resource_id");--> statement-breakpoint
CREATE INDEX "import_jobs_status_created_idx" ON "import_jobs" ("status","created_at");--> statement-breakpoint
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
CREATE INDEX "departments_ancestors_idx" ON "departments" ("ancestors");--> statement-breakpoint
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
CREATE INDEX "rls_opt_in_records_tenant_id_idx" ON "rls_opt_in_records" ("tenant_id");--> statement-breakpoint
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
ALTER TABLE "import_jobs" ADD CONSTRAINT "import_jobs_error_resource_id_resources_id_fkey" FOREIGN KEY ("error_resource_id") REFERENCES "resources"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "login_logs" ADD CONSTRAINT "login_logs_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "login_logs" ADD CONSTRAINT "login_logs_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "departments" ADD CONSTRAINT "departments_parent_id_departments_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "departments"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "role_departments" ADD CONSTRAINT "role_departments_role_id_roles_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "role_departments" ADD CONSTRAINT "role_departments_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "dict_items" ADD CONSTRAINT "dict_items_dict_type_id_dict_types_id_fkey" FOREIGN KEY ("dict_type_id") REFERENCES "dict_types"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "resources" ADD CONSTRAINT "resources_owner_id_user_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "resources" ADD CONSTRAINT "resources_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;--> statement-breakpoint
CREATE POLICY "rls_opt_in_tenant_isolation" ON "rls_opt_in_records" AS PERMISSIVE FOR ALL TO public USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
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
  LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
      t || '_set_updated_at', t
    );
  END LOOP;
END $$;