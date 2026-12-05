CREATE TABLE "pass_acceptances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"pass_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"action_id" uuid NOT NULL,
	"ordinal" smallint NOT NULL,
	"accepted_at" timestamp with time zone NOT NULL,
	"fell_through_at" timestamp with time zone,
	"fell_question_action_id" uuid,
	"fell_question_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "pass_acceptances" ADD CONSTRAINT "pass_acceptances_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pass_acceptances" ADD CONSTRAINT "pass_acceptances_pass_id_passes_id_fk" FOREIGN KEY ("pass_id") REFERENCES "public"."passes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pass_acceptances" ADD CONSTRAINT "pass_acceptances_thread_id_dealer_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."dealer_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pass_acceptances" ADD CONSTRAINT "pass_acceptances_quote_id_dealer_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."dealer_quotes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pass_acceptances" ADD CONSTRAINT "pass_acceptances_action_id_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pass_acceptances" ADD CONSTRAINT "pass_acceptances_fell_question_action_id_actions_id_fk" FOREIGN KEY ("fell_question_action_id") REFERENCES "public"."actions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pass_acceptances_pass_ordinal" ON "pass_acceptances" USING btree ("pass_id","ordinal");--> statement-breakpoint
CREATE UNIQUE INDEX "pass_acceptances_one_live" ON "pass_acceptances" USING btree ("pass_id") WHERE "pass_acceptances"."fell_through_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "pass_acceptances_action" ON "pass_acceptances" USING btree ("action_id");--> statement-breakpoint
CREATE INDEX "pass_acceptances_customer" ON "pass_acceptances" USING btree ("customer_id");
--> statement-breakpoint
-- What follows is hand-written, as 0054_dealer_reply_asks_rights.sql is: drizzle-kit does not
-- manage values, paired links, rules or rights. An acceptance is the owner's to write
-- (src/dealers/reply-asks.ts, in the transaction that takes the buyer's YES): the run role may read
-- its own and write none. A pass holds at most two (ordinal 1, and 2 after its one reopening) and at
-- most one that has not fallen through (the two unique indexes above).
ALTER TABLE pass_acceptances ADD CONSTRAINT pass_acceptances_values_check
  CHECK (
    ordinal IN (1, 2)
    AND ((fell_question_action_id IS NULL) = (fell_question_at IS NULL))
  );
--> statement-breakpoint
-- Every link is paired with the customer id, as in 0001_row_security.sql. The pass's, the thread's
-- and the quote's cascade, so a buyer's deletion that removes their pass rows removes these with
-- them.
ALTER TABLE pass_acceptances ADD CONSTRAINT pass_acceptances_pass_id_same_customer
  FOREIGN KEY (customer_id, pass_id) REFERENCES passes (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE pass_acceptances ADD CONSTRAINT pass_acceptances_thread_id_same_customer
  FOREIGN KEY (customer_id, thread_id) REFERENCES dealer_threads (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE pass_acceptances ADD CONSTRAINT pass_acceptances_quote_id_same_customer
  FOREIGN KEY (customer_id, quote_id) REFERENCES dealer_quotes (customer_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE pass_acceptances ADD CONSTRAINT pass_acceptances_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE pass_acceptances ADD CONSTRAINT pass_acceptances_fell_question_action_id_same_customer
  FOREIGN KEY (customer_id, fell_question_action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
-- An acceptance is of a thread of its own pass, its quote is of that thread, its email is that
-- thread's acceptance email, and its question is a text to the buyer: whoever writes it.
CREATE FUNCTION pass_acceptances_hold_together() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NOT EXISTS (
       SELECT FROM dealer_threads t
        WHERE t.id = NEW.thread_id AND t.customer_id = NEW.customer_id
          AND t.pass_id = NEW.pass_id) THEN
    RAISE EXCEPTION 'an acceptance''s thread is of its own pass';
  END IF;
  IF NOT EXISTS (
       SELECT FROM dealer_quotes q
        WHERE q.id = NEW.quote_id AND q.customer_id = NEW.customer_id
          AND q.thread_id = NEW.thread_id) THEN
    RAISE EXCEPTION 'an acceptance''s quote is of its own thread';
  END IF;
  IF NOT EXISTS (
       SELECT FROM actions a
        WHERE a.id = NEW.action_id AND a.customer_id = NEW.customer_id
          AND a.kind = 'email.send'
          AND a.payload ->> 'threadId' = NEW.thread_id::text
          AND a.payload ->> 'askKind' = 'accept') THEN
    RAISE EXCEPTION 'an acceptance''s email is its thread''s acceptance email';
  END IF;
  IF NEW.fell_question_action_id IS NOT NULL AND NOT EXISTS (
       SELECT FROM actions q
        WHERE q.id = NEW.fell_question_action_id AND q.customer_id = NEW.customer_id
          AND q.kind = 'message.send') THEN
    RAISE EXCEPTION 'an acceptance''s question is a text to the buyer';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER pass_acceptances_hold_together
  BEFORE INSERT OR UPDATE ON pass_acceptances
  FOR EACH ROW EXECUTE FUNCTION pass_acceptances_hold_together();
--> statement-breakpoint
-- An acceptance keeps what it accepted, and a deal that fell through stays fallen through.
CREATE FUNCTION pass_acceptances_keep() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.pass_id IS DISTINCT FROM OLD.pass_id
     OR NEW.thread_id IS DISTINCT FROM OLD.thread_id OR NEW.quote_id IS DISTINCT FROM OLD.quote_id
     OR NEW.action_id IS DISTINCT FROM OLD.action_id OR NEW.ordinal IS DISTINCT FROM OLD.ordinal
     OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at THEN
    RAISE EXCEPTION 'an acceptance keeps its pass, thread, quote, email, place and time';
  END IF;
  IF OLD.fell_through_at IS NOT NULL AND NEW.fell_through_at IS DISTINCT FROM OLD.fell_through_at THEN
    RAISE EXCEPTION 'a deal that fell through stays fallen through';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER pass_acceptances_keep BEFORE UPDATE ON pass_acceptances
  FOR EACH ROW EXECUTE FUNCTION pass_acceptances_keep();
--> statement-breakpoint
-- A run may read the buyer's acceptances, for the note and the lock, and write none.
GRANT SELECT ON pass_acceptances TO ambaron_app;
--> statement-breakpoint
ALTER TABLE pass_acceptances ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON pass_acceptances FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());