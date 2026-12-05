ALTER TABLE "dealers" ADD COLUMN "address_mail" text;--> statement-breakpoint
ALTER TABLE "dealers" ADD COLUMN "address_mail_checked_at" timestamp with time zone;
--> statement-breakpoint
-- Hand-written below the generated lines: what one MX lookup said of a published address's
-- domain (src/dealers/mail-servers.ts), set exactly when an address is. A row with an address
-- from before this migration was never looked up: it is "not_known", which reachOf never uses,
-- and it is looked up when the dealer's site is next read.
UPDATE dealers SET address_mail = 'not_known', address_mail_checked_at = now()
  WHERE published_address IS NOT NULL;
--> statement-breakpoint
ALTER TABLE dealers ADD CONSTRAINT dealers_address_mail_check
  CHECK ((published_address IS NULL) = (address_mail IS NULL)
    AND (address_mail IS NULL) = (address_mail_checked_at IS NULL)
    AND (address_mail IS NULL OR address_mail IN ('accepts', 'null_mx', 'no_mx', 'no_domain',
      'not_known')));
--> statement-breakpoint
-- A run may read address_mail: reachOf uses the address only when it is "accepts". Not when it
-- was looked up, for the reason the dealer list's migration gives for every time.
GRANT SELECT (address_mail) ON dealers TO ambaron_app;
--> statement-breakpoint
-- Two more reasons a dealer cannot be written to: its address's domain takes no mail, or the
-- lookup did not say.
ALTER TABLE pass_dealers DROP CONSTRAINT pass_dealers_check;
--> statement-breakpoint
ALTER TABLE pass_dealers ADD CONSTRAINT pass_dealers_check
  CHECK ((pass_id IS NOT NULL OR search_id IS NOT NULL)
    AND reach IN ('agreed_address', 'published_sales_address', 'internet_sales_person',
      'not_reachable', 'suppressed')
    AND (reach = 'not_reachable') = (reach_reason IS NOT NULL)
    AND (reach_reason IS NULL OR reach_reason IN ('no_visible_address', 'no_mail_server',
      'mail_server_not_known', 'site_refused', 'site_unreadable', 'no_website', 'not_read_yet'))
    AND (refused_step IS NULL OR (reach_reason = 'site_refused'
      AND refused_step IN ('robots', 'home', 'later_page')))
    AND has_form IN ('yes', 'no', 'unknown')
    AND form_demands_phone IN ('yes', 'no', 'unknown'));