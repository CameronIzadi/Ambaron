CREATE TABLE "picture_uploads" (
	"attachment_id" uuid PRIMARY KEY NOT NULL,
	"action_id" uuid NOT NULL,
	"message_ref" text,
	"due_at" timestamp with time zone NOT NULL,
	"claimed_at" timestamp with time zone,
	"outcome" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "picture_uploads_due" ON "picture_uploads" USING btree ("due_at") WHERE "picture_uploads"."claimed_at" is null;--> statement-breakpoint
CREATE INDEX "picture_uploads_message" ON "picture_uploads" USING btree ("message_ref");--> statement-breakpoint
CREATE INDEX "picture_uploads_action" ON "picture_uploads" USING btree ("action_id");