CREATE TABLE IF NOT EXISTS "outbox_events" (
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
	"last_error" text
);
--> statement-breakpoint
ALTER TABLE "resources" ADD COLUMN IF NOT EXISTS "extra" jsonb
  CONSTRAINT "resources_extra_object" CHECK (jsonb_typeof("extra") = 'object');--> statement-breakpoint
-- 同一事务内重设相同的文本默认值，旧枚举默认值须先解除。
-- squawk-ignore ban-drop-default
ALTER TABLE "resources" ALTER COLUMN "purpose" DROP DEFAULT;--> statement-breakpoint
-- 保留全部用途字面值，资源表在迁移窗口内持锁转换。
-- squawk-ignore changing-column-type
ALTER TABLE "resources" ALTER COLUMN "purpose" SET DATA TYPE text USING "purpose"::text;--> statement-breakpoint
ALTER TABLE "resources" ALTER COLUMN "purpose" SET DEFAULT 'general';--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "outbox_events_pending_dedupe_uq" ON "outbox_events" ("task_name","dedupe_key") WHERE "delivered_at" IS NULL AND "dedupe_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outbox_events_due_idx" ON "outbox_events" ("next_attempt_at","id") WHERE "delivered_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outbox_events_delivered_idx" ON "outbox_events" ("delivered_at") WHERE "delivered_at" IS NOT NULL;--> statement-breakpoint
-- 资源列与默认值已转换为文本，使用 RESTRICT 保留依赖检查。
-- squawk-ignore ban-drop-type
DROP TYPE IF EXISTS "resource_purpose";
