ALTER TABLE "conversations" ADD COLUMN "provider_health" text;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "provider_health_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "paced_since" timestamp with time zone;--> statement-breakpoint
-- The texting provider's word on a chat's health (docs/alerts.md, "Pacing"), written only by
-- owner-role code (recordChatHealth in src/alerts/store.ts). The run role gets no UPDATE on any
-- of the three: its one column grant on conversations stays provider_chat_id
-- (0001_row_security.sql), so a run may read them and never write them. The status is one of the
-- four the provider documents, lower-cased, and a status is never stored without the time the
-- provider says it changed, nor that time without a status. Written with coalesce so that no
-- part of it can be NULL: a CHECK that comes out NULL lets the row through.
ALTER TABLE conversations ADD CONSTRAINT conversations_provider_health_check
  CHECK (
    (provider_health IS NULL AND provider_health_at IS NULL)
    OR (coalesce(provider_health IN ('healthy', 'at_risk', 'critical', 'opted_out'), false)
        AND provider_health_at IS NOT NULL)
  );
