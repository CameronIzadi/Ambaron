CREATE TABLE "check_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"address_hash" text,
	"outcome" text,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "check_attempts_address_created" ON "check_attempts" USING btree ("address_hash","created_at");--> statement-breakpoint
CREATE INDEX "check_attempts_created" ON "check_attempts" USING btree ("created_at");