CREATE TABLE "google_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"sub" text NOT NULL,
	"email" text NOT NULL,
	"email_authoritative" boolean NOT NULL,
	"asked_at" timestamp with time zone NOT NULL,
	"allowed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "web_sessions" ADD COLUMN "google_link_id" uuid;--> statement-breakpoint
ALTER TABLE "google_links" ADD CONSTRAINT "google_links_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "google_links_customer" ON "google_links" USING btree ("customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "google_links_sub" ON "google_links" USING btree ("sub");--> statement-breakpoint
ALTER TABLE "web_sessions" ADD CONSTRAINT "web_sessions_google_link_id_google_links_id_fk" FOREIGN KEY ("google_link_id") REFERENCES "public"."google_links"("id") ON DELETE cascade ON UPDATE no action;