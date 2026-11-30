CREATE TABLE "pass_asks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"search_id" uuid,
	"state" text,
	"zip" text NOT NULL,
	"outcome" text NOT NULL,
	"last_ask_key" text NOT NULL,
	"last_ask_arrival" bigint NOT NULL,
	"first_asked_at" timestamp with time zone NOT NULL,
	"last_asked_at" timestamp with time zone NOT NULL,
	"asks" integer DEFAULT 1 NOT NULL,
	"reach_at" timestamp with time zone,
	"dealers_with_car" integer,
	"dealers_looked" integer,
	"reachable" integer,
	"by_agreed" integer,
	"by_published" integer,
	"not_reachable" integer,
	"said_no" integer,
	"not_known" integer,
	"dealers_with_car_floor" boolean,
	"dealers_found" integer,
	"reach_members" jsonb
);
--> statement-breakpoint
ALTER TABLE "dealers" ADD COLUMN "site_claimed_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dealers" ADD COLUMN "site_claim_token" uuid;--> statement-breakpoint
ALTER TABLE "pass_asks" ADD CONSTRAINT "pass_asks_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pass_asks_customer" ON "pass_asks" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "pass_asks_outcome_state" ON "pass_asks" USING btree ("outcome","state");