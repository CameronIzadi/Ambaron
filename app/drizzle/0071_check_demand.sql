CREATE TABLE "check_demand" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"check_id" uuid,
	"kind" text NOT NULL,
	"state" text,
	"total_band_cents" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "check_demand" ADD CONSTRAINT "check_demand_check_id_checks_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."checks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "check_demand_created" ON "check_demand" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "check_demand_check" ON "check_demand" USING btree ("check_id");