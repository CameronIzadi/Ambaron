CREATE TABLE "owner_faults" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"fault" text NOT NULL,
	"about" text NOT NULL,
	"state" text DEFAULT 'stored' NOT NULL,
	"stored_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"refusal" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX "owner_faults_once" ON "owner_faults" USING btree ("fault","about");--> statement-breakpoint
CREATE INDEX "owner_faults_state" ON "owner_faults" USING btree ("state","stored_at");