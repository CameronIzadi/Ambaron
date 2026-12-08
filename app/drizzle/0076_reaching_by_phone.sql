CREATE TABLE "dealer_phones" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dealer_id" uuid NOT NULL,
	"phone" text NOT NULL,
	"purpose" text NOT NULL,
	"source" text NOT NULL,
	"source_url" text,
	"takes_texts" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dealer_text_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"dealer_id" uuid NOT NULL,
	"number_id" uuid NOT NULL,
	"our_phone" text NOT NULL,
	"their_phone" text NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"released_at" timestamp with time zone,
	"release_reason" text
);
--> statement-breakpoint
CREATE TABLE "dealer_texts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"from_phone" text NOT NULL,
	"to_phone" text NOT NULL,
	"body" text NOT NULL,
	"provider_ref" text,
	"action_id" uuid,
	"event_id" uuid,
	"after_release" boolean,
	"delivery" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "phone_lines" (
	"phone" text PRIMARY KEY NOT NULL,
	"line_type" text NOT NULL,
	"provider" text NOT NULL,
	"checked_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "phone_suppressions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" text NOT NULL,
	"channel" text NOT NULL,
	"phone" text,
	"party_kind" text,
	"party_ref" text,
	"reason" text NOT NULL,
	"source_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reach_asks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"pass_id" uuid,
	"thread_id" uuid,
	"kind" text NOT NULL,
	"action_id" uuid,
	"call_id" uuid,
	"question_action_id" uuid,
	"state" text DEFAULT 'waiting' NOT NULL,
	"yes_event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "text_numbers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"phone" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "voice_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"call_key" text NOT NULL,
	"purpose" text NOT NULL,
	"party_kind" text NOT NULL,
	"party_ref" text NOT NULL,
	"thread_id" uuid,
	"phone" text NOT NULL,
	"status" text NOT NULL,
	"refusal" text,
	"brief" jsonb NOT NULL,
	"not_before" timestamp with time zone NOT NULL,
	"not_after" timestamp with time zone NOT NULL,
	"provider" text,
	"provider_call_id" text,
	"outcome_kind" text,
	"outcome" jsonb,
	"connected" boolean,
	"duration_seconds" integer,
	"cost_cents" integer,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_at" timestamp with time zone,
	"placed_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"report_seq" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dealer_emails" ADD COLUMN "via" text DEFAULT 'email' NOT NULL;--> statement-breakpoint
ALTER TABLE "dealer_phones" ADD CONSTRAINT "dealer_phones_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_text_lines" ADD CONSTRAINT "dealer_text_lines_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_text_lines" ADD CONSTRAINT "dealer_text_lines_thread_id_dealer_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."dealer_threads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_text_lines" ADD CONSTRAINT "dealer_text_lines_dealer_id_dealers_id_fk" FOREIGN KEY ("dealer_id") REFERENCES "public"."dealers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_text_lines" ADD CONSTRAINT "dealer_text_lines_number_id_text_numbers_id_fk" FOREIGN KEY ("number_id") REFERENCES "public"."text_numbers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_texts" ADD CONSTRAINT "dealer_texts_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_texts" ADD CONSTRAINT "dealer_texts_thread_id_dealer_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."dealer_threads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_texts" ADD CONSTRAINT "dealer_texts_line_id_dealer_text_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."dealer_text_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_texts" ADD CONSTRAINT "dealer_texts_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dealer_texts" ADD CONSTRAINT "dealer_texts_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reach_asks" ADD CONSTRAINT "reach_asks_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reach_asks" ADD CONSTRAINT "reach_asks_pass_id_passes_id_fk" FOREIGN KEY ("pass_id") REFERENCES "public"."passes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reach_asks" ADD CONSTRAINT "reach_asks_thread_id_dealer_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."dealer_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reach_asks" ADD CONSTRAINT "reach_asks_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reach_asks" ADD CONSTRAINT "reach_asks_question_action_id_actions_id_fk" FOREIGN KEY ("question_action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_calls" ADD CONSTRAINT "voice_calls_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_phones_dealer_phone" ON "dealer_phones" USING btree ("dealer_id","phone");--> statement-breakpoint
CREATE INDEX "dealer_phones_phone" ON "dealer_phones" USING btree ("phone");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_text_lines_live_number_dealer" ON "dealer_text_lines" USING btree ("number_id","dealer_id") WHERE "dealer_text_lines"."released_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_text_lines_live_number_phone" ON "dealer_text_lines" USING btree ("our_phone","their_phone") WHERE "dealer_text_lines"."released_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_text_lines_live_thread" ON "dealer_text_lines" USING btree ("thread_id") WHERE "dealer_text_lines"."released_at" is null;--> statement-breakpoint
CREATE INDEX "dealer_text_lines_pair" ON "dealer_text_lines" USING btree ("our_phone","their_phone","opened_at");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_texts_action" ON "dealer_texts" USING btree ("action_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dealer_texts_event" ON "dealer_texts" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "dealer_texts_thread" ON "dealer_texts" USING btree ("thread_id","created_at");--> statement-breakpoint
CREATE INDEX "dealer_texts_provider_ref" ON "dealer_texts" USING btree ("provider_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "phone_suppressions_phone" ON "phone_suppressions" USING btree ("phone","channel") WHERE "phone_suppressions"."scope" = 'phone';--> statement-breakpoint
CREATE UNIQUE INDEX "phone_suppressions_party" ON "phone_suppressions" USING btree ("party_kind","party_ref","channel") WHERE "phone_suppressions"."scope" = 'party';--> statement-breakpoint
CREATE UNIQUE INDEX "reach_asks_one_waiting" ON "reach_asks" USING btree ("customer_id") WHERE "reach_asks"."state" = 'waiting';--> statement-breakpoint
CREATE UNIQUE INDEX "reach_asks_action" ON "reach_asks" USING btree ("action_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reach_asks_call" ON "reach_asks" USING btree ("call_id");--> statement-breakpoint
CREATE UNIQUE INDEX "text_numbers_phone" ON "text_numbers" USING btree ("phone");--> statement-breakpoint
CREATE UNIQUE INDEX "voice_calls_key" ON "voice_calls" USING btree ("call_key");--> statement-breakpoint
CREATE UNIQUE INDEX "voice_calls_provider_call" ON "voice_calls" USING btree ("provider","provider_call_id") WHERE "voice_calls"."provider_call_id" is not null;--> statement-breakpoint
CREATE INDEX "voice_calls_customer" ON "voice_calls" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "voice_calls_party" ON "voice_calls" USING btree ("party_kind","party_ref","created_at");--> statement-breakpoint
CREATE INDEX "voice_calls_status" ON "voice_calls" USING btree ("status");