CREATE TYPE "watermark_scene" AS ENUM('page', 'export');--> statement-breakpoint
CREATE TABLE "watermark_records" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7(),
	"payload_id" integer GENERATED ALWAYS AS IDENTITY (sequence name "watermark_records_payload_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"trace_code" text NOT NULL,
	"scene" "watermark_scene" NOT NULL,
	"user_id" uuid,
	"department_id" uuid,
	"page_path" text NOT NULL,
	"session_id" text,
	"trace_id" text NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"file_sha256" text,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "watermark_records_payload_id_positive" CHECK ("payload_id" >= 1)
);
--> statement-breakpoint
ALTER TABLE "export_jobs" ADD COLUMN "watermark_record_id" uuid;--> statement-breakpoint
ALTER TABLE "export_jobs" ADD COLUMN "trace_code" text;--> statement-breakpoint
-- Drizzle 迁移运行于事务内无法使用 CONCURRENTLY，新增可空列索引在低写入窗口建索引且带锁超时保护
-- squawk-ignore require-concurrent-index-creation
CREATE INDEX "export_jobs_watermark_record_id_idx" ON "export_jobs" ("watermark_record_id");--> statement-breakpoint
CREATE UNIQUE INDEX "watermark_records_trace_code_uq" ON "watermark_records" ("trace_code");--> statement-breakpoint
CREATE UNIQUE INDEX "watermark_records_payload_id_uq" ON "watermark_records" ("payload_id");--> statement-breakpoint
CREATE INDEX "watermark_records_user_issued_idx" ON "watermark_records" ("user_id","issued_at");--> statement-breakpoint
CREATE INDEX "watermark_records_file_sha256_idx" ON "watermark_records" ("file_sha256");--> statement-breakpoint
CREATE INDEX "watermark_records_issued_at_idx" ON "watermark_records" ("issued_at");--> statement-breakpoint
-- 指向本迁移新建表 watermark_records 的新增全空列外键，migrate.ts 已附带 lock_timeout/statement_timeout 保护
-- squawk-ignore constraint-missing-not-valid,adding-foreign-key-constraint
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_watermark_record_id_watermark_records_id_fkey" FOREIGN KEY ("watermark_record_id") REFERENCES "watermark_records"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "watermark_records" ADD CONSTRAINT "watermark_records_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "watermark_records" ADD CONSTRAINT "watermark_records_department_id_departments_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE SET NULL;