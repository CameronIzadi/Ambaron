-- Row security, grants, value checks and triggers. Hand-written: drizzle-kit does not
-- manage these. 0000_tables.sql makes the tables, and this file makes everything else.
--
-- Every run works as the role ambaron_app with app.customer_id set for one transaction.
-- Under that role a query can see and change only that customer's rows, even if the code
-- forgets a WHERE clause. With the role set and no customer id, a query sees nothing.
--
-- The role's rights are also narrow. It may update only the columns named below, so a run
-- cannot move a row to another customer, rewrite an action after it is recorded, or raise
-- how far an event is trusted.
--
-- The connection's own role (the table owner) is used only by the event router, the
-- approval-link lookup, the sweeps, the runner's claim of an event, the website's account
-- service, and migrations.
--
-- Limit of this design: the run role is entered with SET ROLE on the owner's connection,
-- and RESET ROLE would leave it. Ambaron never runs SQL written by the model, so this guards
-- against coding mistakes, not against injected SQL. A hosted deployment should give runs
-- their own login that cannot become the owner.

-- Roles belong to the whole server, so another database on it may have made the role
-- already, and the user that runs this may already be a member of it. Both are checked so
-- that a second database neither fails nor draws a notice from the server.
--
-- A role that is there already is not trusted by its name. Row security is all that keeps
-- one buyer's rows from another's, and a superuser or a role with BYPASSRLS skips it, so
-- such a role, or one that can make roles, databases or replication connections, stops the
-- migration. So does one that can log in: it is entered only with SET ROLE, and a login
-- would let a connection hold its rights with no customer chosen by our code. And the membership is proved by entering the role, because a membership that
-- cannot SET the role would pass the check below and then fail every run.
DO $$
DECLARE
  existing record;
BEGIN
  SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
    INTO existing FROM pg_roles WHERE rolname = 'ambaron_app';
  IF NOT FOUND THEN
    CREATE ROLE ambaron_app NOLOGIN;
  ELSIF existing.rolsuper OR existing.rolbypassrls OR existing.rolcreaterole
     OR existing.rolcreatedb OR existing.rolreplication OR existing.rolcanlogin THEN
    RAISE EXCEPTION 'the role ambaron_app already exists with rights a run must not have: it must not be a superuser or have LOGIN, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION';
  END IF;
  -- The owner enters the run role with SET ROLE, so it must be a member. Asked of
  -- pg_auth_members and not pg_has_role, which says yes to a superuser that is not one.
  IF NOT EXISTS (
    SELECT FROM pg_auth_members m
    WHERE m.roleid = (SELECT oid FROM pg_roles WHERE rolname = 'ambaron_app')
      AND m.member = (SELECT oid FROM pg_roles WHERE rolname = CURRENT_USER)
  ) THEN
    GRANT ambaron_app TO CURRENT_USER;
  END IF;
  BEGIN
    SET LOCAL ROLE ambaron_app;
    RESET ROLE;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE EXCEPTION 'the user that runs the migrations cannot enter the role ambaron_app: its membership must allow SET';
  END;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO ambaron_app;
--> statement-breakpoint
CREATE FUNCTION app_customer_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('app.customer_id', true), '')::uuid $$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_customer_id() TO ambaron_app;
--> statement-breakpoint
-- Values the code relies on.
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'payment.make', 'signin.link', 'contact.share'));
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_status_check
  CHECK (status IN ('awaiting_approval', 'approved', 'sending', 'sent', 'unknown', 'failed', 'cancelled'));
--> statement-breakpoint
ALTER TABLE events ADD CONSTRAINT events_status_check
  CHECK (status IN ('received', 'processing', 'done', 'failed', 'dropped'));
--> statement-breakpoint
-- 'alert' is a run started by a check of car listings (docs/alerts.md). It is not among the
-- sources of a task or an observation below: an alert run writes neither.
ALTER TABLE events ADD CONSTRAINT events_trust_check
  CHECK (trust IN ('customer', 'third_party', 'system', 'alert'));
--> statement-breakpoint
ALTER TABLE tasks ADD CONSTRAINT tasks_source_check
  CHECK (source IN ('customer', 'third_party', 'system'));
--> statement-breakpoint
ALTER TABLE observations ADD CONSTRAINT observations_source_check
  CHECK (source IN ('customer', 'third_party', 'system'));
--> statement-breakpoint
-- "model_set_aside" is an answer of the first model that asked for a tool that acts, kept
-- apart so that a reader of 'model' steps never takes its tool calls for ones carried out.
ALTER TABLE run_steps ADD CONSTRAINT run_steps_kind_check
  CHECK (kind IN ('context', 'model', 'model_set_aside', 'tool_result'));
--> statement-breakpoint
ALTER TABLE run_steps ADD CONSTRAINT run_steps_step_check
  CHECK (step > 0);
--> statement-breakpoint
-- A new kind of timer is added here, in a new migration, and in TimerKind in the schema.
ALTER TABLE timers ADD CONSTRAINT timers_kind_check
  CHECK (kind IN ('still_looking'));
--> statement-breakpoint
-- The provider's id for the buyer's chat goes into the path of a request to the provider, so only
-- a UUID is ever stored.
ALTER TABLE conversations ADD CONSTRAINT conversations_provider_chat_id_check
  CHECK (provider_chat_id IS NULL OR provider_chat_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$');
--> statement-breakpoint
ALTER TABLE turned_away ADD CONSTRAINT turned_away_status_check
  CHECK (answer_status IN ('sending', 'sent', 'failed', 'unknown'));
--> statement-breakpoint
ALTER TABLE turned_away ADD CONSTRAINT turned_away_phone_check
  CHECK (phone ~ '^\+[1-9][0-9]{6,14}$');
--> statement-breakpoint
-- A product's picture goes out by the address stored here, so each address column holds
-- an https address or nothing. Which hosts are allowed is the desk's job: it differs by
-- provider.
ALTER TABLE products ADD CONSTRAINT products_price_check
  CHECK (price_cents >= 0);
--> statement-breakpoint
ALTER TABLE products ADD CONSTRAINT products_page_url_check
  CHECK (page_url IS NULL OR page_url ~ '^https://[^[:space:]]+$');
--> statement-breakpoint
ALTER TABLE products ADD CONSTRAINT products_picture_url_check
  CHECK (picture_url IS NULL OR picture_url ~ '^https://[^[:space:]]+$');
--> statement-breakpoint
-- What a product says is fixed once written, because it is what the buyer is shown. A run may
-- only record, once, that it was shown. A grant says which columns may change, not in
-- which direction, so this trigger does. It holds for every role, the table owner included.
CREATE FUNCTION products_lifecycle() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.shown_at IS NOT NULL THEN
      RAISE EXCEPTION 'a product is written down before it is shown';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.shown_at IS NOT NULL AND NEW.shown_at IS DISTINCT FROM OLD.shown_at THEN
    RAISE EXCEPTION 'a product is recorded as shown once, and that record is not rewritten';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER products_lifecycle BEFORE INSERT OR UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION products_lifecycle();
--> statement-breakpoint
-- A buyer's plan is one of two words, and limits are read from it (docs/billing.md).
ALTER TABLE customers ADD CONSTRAINT customers_plan_check
  CHECK (plan IN ('free', 'plus'));
--> statement-breakpoint
-- A saved search (docs/searches.md). The radius is the one the provider takes, and the
-- buyer's free-text wishes are kept short.
ALTER TABLE searches ADD CONSTRAINT searches_status_check
  CHECK (status IN ('pending', 'active', 'paused', 'ended', 'replaced'));
--> statement-breakpoint
ALTER TABLE searches ADD CONSTRAINT searches_radius_check
  CHECK (radius_miles BETWEEN 1 AND 500);
--> statement-breakpoint
ALTER TABLE searches ADD CONSTRAINT searches_wishes_check
  CHECK (char_length(wishes) <= 300);
--> statement-breakpoint
-- A car in a buyer's search (docs/listings.md). Its photo and page go out by the addresses
-- stored here, so each holds an https address of at most 500 characters or nothing. The
-- rest of rule 5 (no credentials, no port) is the desk's job.
ALTER TABLE listings ADD CONSTRAINT listings_status_check
  CHECK (status IN ('considered', 'shown', 'passed', 'gone'));
--> statement-breakpoint
ALTER TABLE listings ADD CONSTRAINT listings_page_url_check
  CHECK (page_url IS NULL OR (page_url ~ '^https://[^[:space:]]+$' AND char_length(page_url) <= 500));
--> statement-breakpoint
ALTER TABLE listings ADD CONSTRAINT listings_photo_url_check
  CHECK (photo_url IS NULL OR (photo_url ~ '^https://[^[:space:]]+$' AND char_length(photo_url) <= 500));
--> statement-breakpoint
-- A run stores a car as the provider described it, never as one the buyer was already shown
-- or with a figure against similar cars: those are written later, by the step that records
-- the text as sent and by the check. A grant on a column list cannot say this, because
-- Drizzle names every column in an INSERT, with DEFAULT for those not given, and a column
-- named with DEFAULT needs the grant too. So this trigger does, for the run role only.
CREATE FUNCTION listings_stored_unshown() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF current_user = 'ambaron_app' AND (NEW.shown_at IS NOT NULL OR NEW.shown_seq IS NOT NULL
     OR NEW.shown_price IS NOT NULL OR NEW.similar_median IS NOT NULL
     OR NEW.similar_count IS NOT NULL) THEN
    RAISE EXCEPTION 'a run stores a car before it is shown, and with no figure against similar cars';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER listings_stored_unshown BEFORE INSERT ON listings
  FOR EACH ROW EXECUTE FUNCTION listings_stored_unshown();
--> statement-breakpoint
-- A call made for a search was made for that search's buyer. Without the buyer, the pairing
-- of the search with its customer below would not be checked at all, since a foreign key
-- with a null in it holds.
ALTER TABLE listing_calls ADD CONSTRAINT listing_calls_search_has_customer_check
  CHECK (search_id IS NULL OR customer_id IS NOT NULL);
--> statement-breakpoint
-- Linked rows must belong to the same customer. The plain foreign keys in 0000_tables.sql
-- would accept another customer's row id, because a foreign-key check does not go through
-- row security. These pair every link with the customer id. products_customer_and_id has
-- no link to it yet: it is there for the first table that points at a product.
CREATE UNIQUE INDEX runs_customer_and_id ON runs (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX actions_customer_and_id ON actions (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX conversations_customer_and_id ON conversations (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX events_customer_and_id ON events (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX products_customer_and_id ON products (customer_id, id);
--> statement-breakpoint
CREATE UNIQUE INDEX searches_customer_and_id ON searches (customer_id, id);
--> statement-breakpoint
-- No link to a listing yet: it is there for the first table that points at one.
CREATE UNIQUE INDEX listings_customer_and_id ON listings (customer_id, id);
--> statement-breakpoint
ALTER TABLE searches ADD CONSTRAINT searches_replaces_same_customer
  FOREIGN KEY (customer_id, replaces) REFERENCES searches (customer_id, id);
--> statement-breakpoint
ALTER TABLE searches ADD CONSTRAINT searches_read_back_action_id_same_customer
  FOREIGN KEY (customer_id, read_back_action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE listings ADD CONSTRAINT listings_search_id_same_customer
  FOREIGN KEY (customer_id, search_id) REFERENCES searches (customer_id, id);
--> statement-breakpoint
-- A call no buyer caused has no customer, and then this is not checked: with a null in
-- either column a foreign key holds by default.
ALTER TABLE listing_calls ADD CONSTRAINT listing_calls_search_id_same_customer
  FOREIGN KEY (customer_id, search_id) REFERENCES searches (customer_id, id);
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_run_id_same_customer
  FOREIGN KEY (customer_id, run_id) REFERENCES runs (customer_id, id);
--> statement-breakpoint
ALTER TABLE approvals ADD CONSTRAINT approvals_action_id_same_customer
  FOREIGN KEY (customer_id, action_id) REFERENCES actions (customer_id, id);
--> statement-breakpoint
ALTER TABLE messages ADD CONSTRAINT messages_conversation_id_same_customer
  FOREIGN KEY (customer_id, conversation_id) REFERENCES conversations (customer_id, id);
--> statement-breakpoint
ALTER TABLE runs ADD CONSTRAINT runs_event_id_same_customer
  FOREIGN KEY (customer_id, event_id) REFERENCES events (customer_id, id);
--> statement-breakpoint
ALTER TABLE run_steps ADD CONSTRAINT run_steps_run_id_same_customer
  FOREIGN KEY (customer_id, run_id) REFERENCES runs (customer_id, id);
--> statement-breakpoint
GRANT SELECT ON customers TO ambaron_app;
--> statement-breakpoint
-- The buyer's switch for the use of their conversations to improve Ambaron is
-- customers.improvement_off_at. A run may read it and gets no right to write it: the run
-- role may read customers and update one column, the timezone, below. Only the owner role changes it, from a
-- settings page the buyer signs in to, so nothing said in a conversation can. This statement
-- changes nothing that is in force. It is here so that the rule is stated where the
-- column's rights are decided.
REVOKE UPDATE (improvement_off_at) ON customers FROM ambaron_app;
--> statement-breakpoint
-- The same holds for the buyer's plan, when it last changed, and their switch for unasked
-- texts: only the owner role changes them, on a verified delivery from the payment
-- provider or on the buyer's own one-word message, read by code (docs/billing.md, rule 1, and
-- docs/alerts.md, rule 11). These statements change nothing that is in force either.
REVOKE UPDATE (plan, plan_changed_at, unasked_off_at) ON customers FROM ambaron_app;
--> statement-breakpoint
-- The one column of a customer a run may write: the buyer's timezone, which a tool sets from
-- the ZIP code of a search they save (docs/searches.md, rule 6).
GRANT UPDATE (timezone) ON customers TO ambaron_app;
--> statement-breakpoint
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON customers FOR ALL TO ambaron_app
  USING (id = app_customer_id()) WITH CHECK (id = app_customer_id());
--> statement-breakpoint
GRANT SELECT ON customer_identities TO ambaron_app;
--> statement-breakpoint
ALTER TABLE customer_identities ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON customer_identities FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON customer_cards TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (data, updated_at) ON customer_cards TO ambaron_app;
--> statement-breakpoint
ALTER TABLE customer_cards ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON customer_cards FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON conversations TO ambaron_app;
--> statement-breakpoint
-- The provider's id for the buyer's chat is written by the step that stores their text, which works
-- as the run role. No other column of a conversation may be changed by a run.
GRANT UPDATE (provider_chat_id) ON conversations TO ambaron_app;
--> statement-breakpoint
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON conversations FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- Messages are kept as stored, so the run role may add them but never change or delete them.
GRANT SELECT, INSERT ON messages TO ambaron_app;
--> statement-breakpoint
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON messages FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A run may mark its event's progress and renew its hold on it. It can never change whose
-- event it is, what the event says, or how far it is trusted. events.arrival is numbered by
-- the database (GENERATED ALWAYS) and is not among these columns, so nobody writes it.
GRANT SELECT ON events TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (status, error, processed_at, claimed_at) ON events TO ambaron_app;
--> statement-breakpoint
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON events FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- runs.model is written when the run starts and changes once more, to the model the run
-- ended on, when a run moves from the first model to the acting model part-way.
GRANT SELECT, INSERT ON runs TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (model, steps, outcome, usage, finished_at) ON runs TO ambaron_app;
--> statement-breakpoint
ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON runs FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- run_steps holds what the model was given, what it answered and what code handed back,
-- one row per step. A run may add steps and read them. It gets no right to change or
-- delete one: a trace that could be rewritten afterwards would show nothing.
GRANT SELECT, INSERT ON run_steps TO ambaron_app;
--> statement-breakpoint
ALTER TABLE run_steps ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON run_steps FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON observations TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (confirmed_at) ON observations TO ambaron_app;
--> statement-breakpoint
ALTER TABLE observations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON observations FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
GRANT SELECT, INSERT ON tasks TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (status, due_at) ON tasks TO ambaron_app;
--> statement-breakpoint
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON tasks FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- An action's kind, key and payload are fixed once written. Only its progress can change.
-- actions.undelivered_at, a provider's later report that a text did not reach the buyer, is not
-- among these columns: only the owner role, acting on a report the provider signed, sets it.
GRANT SELECT, INSERT ON actions TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (status, error, provider_ref, sent_at, updated_at) ON actions TO ambaron_app;
--> statement-breakpoint
ALTER TABLE actions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON actions FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A link can be used or ended. What it approves cannot be rewritten.
GRANT SELECT, INSERT ON approvals TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (used_at, expires_at) ON approvals TO ambaron_app;
--> statement-breakpoint
ALTER TABLE approvals ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON approvals FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A timer is something to tell one customer at or after a time. Only the owner role, in
-- the housekeeping pass, writes one. A run may read its own customer's timers and note how
-- one ended, and nothing else: no run can make itself a reason to text the buyer.
GRANT SELECT ON timers TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (outcome, handled_at) ON timers TO ambaron_app;
--> statement-breakpoint
ALTER TABLE timers ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON timers FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- What a product says is fixed once written: a run may add one and may record that it was
-- shown, and the trigger products_lifecycle above lets that go one way only.
GRANT SELECT, INSERT ON products TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (shown_at) ON products TO ambaron_app;
--> statement-breakpoint
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON products FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A search is the model's reading of the buyer's words, so a run may write one, as pending,
-- with the text that reads it back, and may then move it along: its status, when it ended
-- and which action read it back. Its fields never change: a change is a new row. Everything
-- a check writes (when it is next due, its counts) is the owner role's.
GRANT SELECT, INSERT ON searches TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (status, ended_at, read_back_action_id) ON searches TO ambaron_app;
--> statement-breakpoint
ALTER TABLE searches ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON searches FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- A car's facts are a provider's, cleaned by the desk, and a run never rewrites them. A run
-- may store a search's first results and record that a car was shown or passed over. The
-- check, as the owner role, writes everything else.
GRANT SELECT, INSERT ON listings TO ambaron_app;
--> statement-breakpoint
GRANT UPDATE (status, shown_at, shown_seq, shown_price) ON listings TO ambaron_app;
--> statement-breakpoint
ALTER TABLE listings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON listings FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
-- What the listings provider cost, and the payment provider's ids for a buyer. Neither is
-- something a model needs. Each holds a customer id, so each has row security and a policy,
-- as signin_links does, and no grant at all: the policy is there so that a grant added by
-- mistake would still not show one customer another's rows.
ALTER TABLE listing_calls ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON listing_calls FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON listing_calls FROM ambaron_app;
--> statement-breakpoint
ALTER TABLE billing_accounts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON billing_accounts FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON billing_accounts FROM ambaron_app;
--> statement-breakpoint
-- The tables behind the website and the buyer's account. Sign-ups, sign-in links and sessions are
-- not something a model needs, and a run that could read or write one could sign a
-- browser in. So the run role is granted nothing on any of them, and only the owner role,
-- from the website's own code, touches them. test/account.test.ts asks the database itself.
--
-- signin_links and web_sessions hold a customer id, so they follow the rule of every such
-- table: row security, and a policy that would hold the run role to its own customer's
-- rows. With no grant the policy is never reached. It is there so that a grant added by
-- mistake later would still not show one customer another's rows.
ALTER TABLE signin_links ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON signin_links FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON signin_links FROM ambaron_app;
--> statement-breakpoint
ALTER TABLE web_sessions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY customer_scope ON web_sessions FOR ALL TO ambaron_app
  USING (customer_id = app_customer_id()) WITH CHECK (customer_id = app_customer_id());
--> statement-breakpoint
REVOKE ALL ON web_sessions FROM ambaron_app;
--> statement-breakpoint
-- signups is nobody's yet: a row is an email address waiting for a first text. It has no customer
-- id, so there is nothing for a policy to compare. Row security with no policy at all
-- means that even a mistaken grant would show the run role no row.
ALTER TABLE signups ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON signups FROM ambaron_app;
--> statement-breakpoint
-- turned_away is nobody's either: a number that texted without signing up, when it was
-- last answered and a count. Only the router, as the owner role, touches it.
ALTER TABLE turned_away ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON turned_away FROM ambaron_app;
