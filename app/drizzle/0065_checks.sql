CREATE TABLE "checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"document_type" text NOT NULL,
	"state" text,
	"result" jsonb NOT NULL,
	"share_token" text,
	"shared_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "checks_share_token_unique" UNIQUE("share_token")
);
--> statement-breakpoint
CREATE INDEX "checks_expires" ON "checks" USING btree ("expires_at");