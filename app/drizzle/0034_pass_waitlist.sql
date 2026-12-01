CREATE TABLE "pass_waitlist" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid,
	"email" text,
	"email_key" text,
	"state" text NOT NULL,
	"address_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	"notified_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "pass_waitlist" ADD CONSTRAINT "pass_waitlist_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pass_waitlist_customer_state" ON "pass_waitlist" USING btree ("customer_id","state") WHERE "pass_waitlist"."customer_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "pass_waitlist_email_state" ON "pass_waitlist" USING btree ("email_key","state") WHERE "pass_waitlist"."email_key" is not null;--> statement-breakpoint
CREATE INDEX "pass_waitlist_state" ON "pass_waitlist" USING btree ("state");--> statement-breakpoint
CREATE INDEX "pass_waitlist_address_created" ON "pass_waitlist" USING btree ("address_hash","created_at");