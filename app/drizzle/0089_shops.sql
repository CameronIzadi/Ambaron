CREATE TABLE "shop_call_asks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"search_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"ask_key" text NOT NULL,
	"shop_ids" uuid[] NOT NULL,
	"purpose" text NOT NULL,
	"first_name" text,
	"digest" text NOT NULL,
	"question_action_id" uuid,
	"state" text DEFAULT 'waiting' NOT NULL,
	"answer_event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "shop_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"origin" text NOT NULL,
	"origin_ref" text,
	"ask_id" uuid,
	"shop_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"phone" text NOT NULL,
	"phone_confirmed" boolean NOT NULL,
	"job" text NOT NULL,
	"model_year" integer NOT NULL,
	"make" text NOT NULL,
	"model" text NOT NULL,
	"trim" text,
	"mileage" integer,
	"first_name" text,
	"not_before" timestamp with time zone NOT NULL,
	"not_after" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'approved' NOT NULL,
	"refusal" text,
	"placed_at" timestamp with time zone,
	"outcome_kind" text,
	"outcome" jsonb,
	"outcome_at" timestamp with time zone,
	"told_action_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shop_lookups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"state" text NOT NULL,
	"cost_micros" integer
);
--> statement-breakpoint
CREATE TABLE "shop_searches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"search_key" text NOT NULL,
	"state" text NOT NULL,
	"car_id" uuid,
	"model_year" integer NOT NULL,
	"make" text NOT NULL,
	"model" text NOT NULL,
	"trim" text,
	"job" text NOT NULL,
	"zip" text NOT NULL,
	"shown" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"left_out" text[] DEFAULT '{}'::text[] NOT NULL,
	"cost_micros" integer,
	"failure" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "shops" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"street" text,
	"city" text,
	"zip" text,
	"phone" text NOT NULL,
	"phone_confirmed_at" timestamp with time zone,
	"phone_bad_at" timestamp with time zone,
	"website" text,
	"source_url" text,
	"kind" text NOT NULL,
	"site_state" text NOT NULL,
	"hours" jsonb NOT NULL,
	"hours_source" text NOT NULL,
	"time_zone" text NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"asked_not_to_call_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"calls_count" integer DEFAULT 0 NOT NULL,
	"last_outcome" text,
	"last_outcome_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "shop_call_asks" ADD CONSTRAINT "shop_call_asks_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_call_asks" ADD CONSTRAINT "shop_call_asks_search_id_shop_searches_id_fk" FOREIGN KEY ("search_id") REFERENCES "public"."shop_searches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_call_asks" ADD CONSTRAINT "shop_call_asks_question_action_id_actions_id_fk" FOREIGN KEY ("question_action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_calls" ADD CONSTRAINT "shop_calls_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_calls" ADD CONSTRAINT "shop_calls_ask_id_shop_call_asks_id_fk" FOREIGN KEY ("ask_id") REFERENCES "public"."shop_call_asks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_calls" ADD CONSTRAINT "shop_calls_shop_id_shops_id_fk" FOREIGN KEY ("shop_id") REFERENCES "public"."shops"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_calls" ADD CONSTRAINT "shop_calls_told_action_id_actions_id_fk" FOREIGN KEY ("told_action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_searches" ADD CONSTRAINT "shop_searches_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "shop_call_asks_key" ON "shop_call_asks" USING btree ("customer_id","ask_key");--> statement-breakpoint
CREATE UNIQUE INDEX "shop_call_asks_one_waiting" ON "shop_call_asks" USING btree ("customer_id") WHERE "shop_call_asks"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX "shop_calls_customer" ON "shop_calls" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "shop_calls_ask" ON "shop_calls" USING btree ("ask_id");--> statement-breakpoint
CREATE INDEX "shop_calls_shop" ON "shop_calls" USING btree ("shop_id");--> statement-breakpoint
CREATE INDEX "shop_lookups_at" ON "shop_lookups" USING btree ("at");--> statement-breakpoint
CREATE UNIQUE INDEX "shop_searches_key" ON "shop_searches" USING btree ("customer_id","search_key");--> statement-breakpoint
CREATE INDEX "shop_searches_customer" ON "shop_searches" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "shops_phone" ON "shops" USING btree ("phone");