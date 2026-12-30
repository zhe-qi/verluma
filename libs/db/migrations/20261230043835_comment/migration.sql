-- 此文件由 db:comments:generate 自动生成，请勿手动修改。
COMMENT ON COLUMN "public"."webhook_events"."failure_retryable" IS '本次失败是否允许自动重试，仅失败状态下的明确许可生效';
