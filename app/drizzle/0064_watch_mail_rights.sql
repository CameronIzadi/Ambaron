-- The free watch by email (docs/alerts.md, "Alerts by email"): the new kind of action, and the
-- rights on the columns 0063_watch_mail.sql adds. Hand-written, as 0001_row_security.sql is:
-- drizzle-kit does not manage these.
--
-- mail.send is an email to a customer's own proved address: a search's alert, its first cars, the
-- note that it was paused, or the reminder of a free quarter. It is recorded once, before it is
-- sent, through the outbox, like a text; its cars are named by their stored rows and the email is
-- written from them at send time. A run records one for its own customer, as it records a text,
-- under the same rights: it may insert an action and move its status.
ALTER TABLE actions DROP CONSTRAINT actions_kind_check;
--> statement-breakpoint
ALTER TABLE actions ADD CONSTRAINT actions_kind_check
  CHECK (kind IN ('message.send', 'payment.make', 'signin.link', 'contact.share', 'email.send',
    'refund.make', 'outreach.start', 'mail.send'));
--> statement-breakpoint
-- The customer's switch for email, their last sign of reading it, and a search's switch for its
-- alert email are written only by the owner role: from the stop page a link in an email opens,
-- from a press of a car's link, a signed-in visit or a change to a search on the website, and from
-- the idle pause. Nothing said in a conversation can turn email back on. The run role may read
-- them; these statements change nothing in force, since the run role has never had UPDATE on
-- these tables beyond the columns 0001 and 0020 name. They state the rule where the columns'
-- rights are decided.
REVOKE UPDATE (mail_off_at, mail_active_at) ON customers FROM ambaron_app;
--> statement-breakpoint
REVOKE UPDATE (mail_off_at) ON searches FROM ambaron_app;
