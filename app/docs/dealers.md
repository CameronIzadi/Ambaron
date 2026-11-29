# The dealer channel: the contract

How Ambaron writes to dealers, and later to shippers, for a buyer who has a Buying Pass, and how their replies come back. The code is in `src/dealers/`. The provider is Amazon SES, with OpenEmail as the fallback behind the same adapter (Cameron's decision of 2026-11-29). **Nothing here has met a live service: no AWS account, identity, bucket or topic has been used, no email has been sent to anyone, and no delivery signed by SNS has been checked** ("What has met a live service" below). Written on 29 November 2026; rule 17 in `AGENTS.md` points here.

## Email only

The channel is email and nothing else (the decision of 2026-11-29). Dealers get no phone number from Ambaron and there are no calls. When a dealer asks to talk, Ambaron tells the buyer, who calls the dealer themself.

## What is built, and what is not

Built: the SES adapter (sending, and fetching one attachment), the check of SNS's signatures, the reader of SES's receipts, bounces and complaints, thread addresses and the two tables behind them, the outgoing email as a recorded action with its grant, and the webhook route with the router and the runner taking a dealer's email in and storing it.

Not built: who Ambaron writes to and when (choosing dealers, the waves), the buyer's tap on the first email, a dealer's run and its rules and tools (a dealer's email starts no model yet), acting on a bounce or a complaint (never writing to that address again), a dealer's no, reading or storing quotes, negotiation, closing a thread, the pass and its payment (the other worker's piece), OpenEmail, and any words a dealer or a buyer reads. No tool records an email to a dealer yet: only tests do. The pass's own event, `pass.changed` (`src/events/types.ts`), stays on `NOT_TAKEN_IN` in `src/events/router.ts` until the pass wires it.

## Rules

1. **An email to a dealer is an action** of kind `email.send`, recorded before it is sent and sent once, from `approved` only, by the outbox (`AGENTS.md`, rule 3). SES documents no idempotency key, so the adapter's `idempotent` is false and an unknown outcome is never tried again. An action approved and unsent after six hours is not sent. The provider's error is stripped of secrets before it is stored.
2. **It is approved only with the grant** `allowDealerEmail` in `src/agent/policy.ts`, which grants only when every fact code found holds: the dealer channel is on, the thread is the buyer's own and open, and outreach is allowed for the buyer now. `recordDealerEmail` (`src/dealers/outgoing.ts`) gathers those facts under the buyer's lock and records the action. Nothing a model wrote is among the facts.
3. **Outreach is the Buying Pass's to allow.** The seam is `DealerOutreach` in `src/dealers/outreach.ts`, one question asked inside a transaction: may Ambaron contact dealers for this buyer now? Its default, `noOutreach`, answers no; the lead wires it to the pass at the merge. The outbox asks it again in the step that claims an `email.send` for sending (`holdDealerEmail` in `src/actions/outbox.ts`, beside `holdUnasked`), so an email approved while a pass was live is not sent once it is not: it is settled as `failed` with the fixed reason `DEALER_EMAIL_HELD.outreach`.
4. **No address is ever taken from a payload, a tool or a model.** `DealerEmailPayload` (`src/actions/payloads.ts`) is a strict object of the thread's id, a subject, the text and, optionally, the stored email it answers; any other field is refused. When the outbox sends, `dealerEmailFor` reads the thread's row and writes From (our address) and To (theirs), In-Reply-To (the Message-ID of the email it answers, or the thread's latest when it names none) and References (the thread's Message-IDs in the order the database stored them, the first and the latest, `REFERENCES_MAX` in all).
5. **A sent email is stored in its thread** (`dealer_emails`, direction `out`), with the Message-ID and the reference the provider reported, in the same step that records the action as sent.
6. **An unknown or failed email writes no text to the buyer** in this piece. It is left on the action's record (`status`, `error`) for the run that owns the thread, which a later piece builds. `recordNotice` returns nothing for it, as for a text.
7. **With `DEALER_EMAIL=off` there is no adapter**: an `email.send` cannot be approved (`DEALER_EMAIL_REFUSED.off`), and one found approved is settled as `failed` with `DEALER_EMAIL_HELD.off`, never left waiting.
8. **A thread's address names its buyer, and nothing else in an email does.** The router finds the buyer from the open or closed thread whose `our_address` is the event's `to`, compared lower-cased and whole (`threadOwner` in `src/events/router.ts`). Mail for an address that is no thread's leaves no event, no message and no run, with one fixed log line, as a text from an unknown number does.
9. **A dealer's email is outside content.** Its event's trust is `dealer`. The reader makes it fit to store and caps it; the router removes card numbers and our own links (`redactInbound`) before the event is stored; it is stored as it arrived, with its attachments by reference only, fetched only when a step needs one.
10. **A dealer's email starts no model run yet.** `buildContext` still refuses a dealer's run, no tool names trust `dealer`, and `executeTool` refuses every tool there. The runner stores the email in its thread (`storeInboundEmail` in `src/dealers/inbound.ts`), once for its event, marked with SES's verdicts, whether the sender is the thread's `their_address`, and whether it came after the thread was closed. Nothing is sent to anyone and the buyer is told nothing.
11. **Emails are kept as stored.** The run role may read and add rows of `dealer_threads` and `dealer_emails` and may never change or delete one. It cannot write a thread's status or close one: closing is code's, as the owner role. A bounce or a complaint is recorded on an outgoing email's `delivery` by the owner role alone (`Outbox.markEmailDelivery`).

## The adapter

`DealerEmailAdapter` in `src/dealers/types.ts`, on the texting adapter's conventions. Amazon SES is `SesDealerEmail` in `src/dealers/ses.ts`; the stand-in is `FakeDealerEmail` in `src/dealers/fake.ts`.

- **`send`**: `emailFault` first, and a fault is a `DefiniteFailure` that reaches no `fetch`. Then one `POST /v2/email/outbound-emails` (SendEmail) to `email.<region>.amazonaws.com`, signed with AWS Signature Version 4 by `aws4fetch` and sent through the `fetch` the adapter is given, with a ten-second limit. Simple content: a quoted display name (`DEALER_EMAIL_FROM_NAME`) and the thread's address as From, the subject and a plain-text body in UTF-8, and In-Reply-To and References as custom headers. SES's header page lists the custom headers it refuses with Simple content, and these two are not among them, so no raw MIME is built. No HTML part, and no Reply-To: the From address is the thread's. References keeps the first id and the latest that fit SES's limit of 996 characters for a header's name and value.
- **What SES's answer means**: a `DefiniteFailure` only for an error type the API reference documents as a refusal, under its own HTTP status (`REFUSALS` in `ses.ts`: a bad request, a rejected message, an unverified MAIL FROM domain, a suspended or paused account, a limit, a missing resource, the credentials refused, a body too large). A throttle (`TooManyRequestsException`, `ThrottlingException`: neither page says nothing was accepted), a 5xx, an answer that cannot be read, and a request that failed or timed out are unknown. An error carries fixed words, the status and our own number, never SES's words.
- **The Message-ID**: SES replaces any Message-ID it is given. The adapter reports `<id@email.amazonses.com>` in us-east-1 and `<id@<region>.amazonses.com>` elsewhere, from the id SendEmail returns (`sentMessageId`). **No AWS page read on 2026-11-29 states this form**: it comes from reports outside AWS's documentation and from memory, and the first live send must compare it with the header a dealer receives.
- **`fetchAttachment(ref, maxBytes)`**: a reference is `ses:<SES's id for the received mail>:<its place among the attachments, from 1>`, built by the reader from nothing a dealer chose. The stored message is read with one signed `GET` from `<bucket>.s3.<region>.amazonaws.com/<id>`, refused past `RAW_MESSAGE_MAX_BYTES` (25 MB) by its Content-Length before its body is read (and read no further than that when it gives none), parsed with `mailparser` exactly as the reader parses it, and that attachment returned, refused past `maxBytes` with a `DealerEmailError`.

## The webhook

`POST /webhooks/dealer-email`, registered when `DEALER_EMAIL` is `ses` or the stand-in. SES receives mail for the subdomain by a receipt rule that stores the raw message in S3 and publishes a notification to an SNS topic, which posts to this route. Bounces and complaints come from a configuration set's event destination, on the same topic or another (`SES_EVENTS_TOPIC_ARN`).

**The one difference from the Linq and Stripe routes.** SNS signs a canonical string made of some of the message's own fields with an X.509 certificate, not the raw HTTP body (AWS's documented scheme, "Verifying the signatures of Amazon SNS messages"). So the body is parsed as JSON before its signature can be checked. Until the check passes, only the fields the signature covers, the signature, its version and the certificate's address are read, and nothing is logged or stored.

The check (`SnsVerifier` in `src/dealers/sns.ts`) is built on `node:crypto` (`createVerify`, SHA1 for SignatureVersion 1 and SHA256 for 2), with the certificate fetched through the injected `fetch`. AWS's `sns-validator` was not used: it fetches the certificate with Node's `https` module and takes no `fetch`, so its tests would reach the network. In order:

1. A body over 1 MB is refused before it is parsed.
2. The covered fields are read: for a Notification Message, MessageId, Subject (when present), Timestamp, TopicArn, Type; for a confirmation Message, MessageId, SubscribeURL, Timestamp, Token, TopicArn, Type.
3. The certificate's address must be https on `sns.<region>.amazonaws.com` for our region, with no port, credentials, query or fragment, a path ending in `.pem`, and be written as the parser writes it. Anything else is refused before any request is made.
4. The TopicArn must be ours, and the Timestamp at most 65 minutes old or 5 minutes ahead (SNS retries an HTTP endpoint for at most 3,600 seconds and keeps the Timestamp).
5. The certificate is fetched once and kept by its address for an hour, and must be inside its dates. The signature is verified over the string to sign.

Then, in the order of the other routes:

- A delivery that fails the check gets one fixed 400 (`{"error":"the delivery was refused"}`) and reaches nothing.
- A `SubscriptionConfirmation` is confirmed with one `GET` of its SubscribeURL, only after the check and only when that address is https on the same SNS host. Nothing else is done with it.
- A received mail (`readSesNotice` in `src/dealers/ses-inbound.ts`): of the receipt only its recipients (the envelope addresses SES delivered for, which, and not the To header, name the thread), its action (the S3 action, in our bucket, its key SES's id for the mail) and its verdicts are read. A virus verdict that is not a pass drops the mail unread, with the fixed line `VIRUS_DROPPED`. The raw message is read from S3 and parsed with `mailparser`: the plain-text part, or the library's text made from the HTML when there is none, never HTML; a NUL or half a surrogate pair becomes U+FFFD, unseen and direction-override characters are removed (`src/dealers/clean-mail.ts`), and words over `DEALER_TEXT_MAX` are replaced whole by `DEALER_TOO_LONG_TEXT`, never cut; the subject likewise on its own cap. Attachments, a signature's inline images among them, are listed by reference, cleaned file name, type and size, at most `DEALER_ATTACHMENTS_MAX`, and none is read. `messageId`, `inReplyTo` and `references` are kept only when each is a Message-ID in our form. One `dealer.message` event is raised for each of our addresses the mail was for, its `externalId` SES's id and the address's local part, so a repeat delivery is dropped by the router's dedupe.
- A bounce or a complaint (by `eventType`, or `notificationType` without event publishing, from the events topic only) is handed to `Outbox.markEmailDelivery`, which marks the stored outgoing email once, and answered 200.
- Any other kind of notice is answered 200 and dropped. A mail that cannot be read from S3, or a notice that cannot be understood, is answered 500, so SNS tries again.

`DealerMessage` (`src/events/types.ts`) carries one optional field this piece added: `verdicts`, SES's spam, virus, SPF, DKIM and DMARC verdicts in the fixed words `pass`, `fail`, `gray` and `unknown`.

## The thread address

`threadAddress(domain)` in `src/dealers/threads.ts` makes `q-` and 80 random bits from `node:crypto`, written as sixteen characters of `ADDRESS_ALPHABET` (lower-case letters and digits with no `0`, `o`, `1` or `l`, so a dealer retyping it cannot misread one), at `DEALER_EMAIL_DOMAIN`: for example `q-7hk3mzq9rwd2xbnp@deals.ambaron.ai`. No `+`, which some dealers' forms and mail systems strip or refuse. It passes `emailFault`'s check. An address is unique in `dealer_threads` for good: a closed thread keeps its row and its address, and `openThread` tries a fresh one on a collision. An inbound address is compared lower-cased and whole; no part of it is read for meaning.

## What is stored, and who may write it

- **`dealer_threads`**: `id`, `customer_id`, `counterparty` (`dealer` or `shipper`), `our_address` (unique, lower case), `their_address` (lower case), `status` (`open` or `closed`, closed exactly when `closed_at` is set), `created_at`, `closed_at`. What a thread is about (the dealer, the car, the pass) is the next pieces' to add.
- **`dealer_emails`**: `id`, `seq` (the order the database stored them in), `customer_id`, `thread_id`, `direction` (`out` or `in`), `from_address`, `to_address`, `subject`, `text`, `attachments` (references), `message_id`, `in_reply_to`, `provider_ref`, `verdicts`, `sender_matches` and `after_close` (inbound only), `delivery` (outbound only: null, `bounced` or `complained`), `action_id` (outbound) or `event_id` (inbound), `created_at`. Unique on the action and on the event, so a second handling stores nothing twice. A CHECK holds each direction to its own columns.
- **Rights** (`drizzle/0009_dealer_channel_rights.sql`): row security on both, every link paired with the customer id, and for the run role `SELECT` and `INSERT` and nothing more. Triggers hold a run to opening a thread open (`dealer_threads_run_opens`) and to storing an email with no report of its delivery (`dealer_emails_run_stores`). The same migration allows `email.send` in `actions_kind_check`, allows `dealer` in `events_trust_check`, and adds `runs_trust_check`; both trust CHECKs name the five trusts of `Trust` in `src/db/schema.ts`, and `test/db-rights.test.ts` holds the two to each other.

## Settings

In the Buying Pass section of `src/config.ts` and `.env.example`, checked in `checkPassSettings`:

- `DEALER_EMAIL`: `off` (the default, valid in production), `ses`, or `stand-in` (refused in production).
- `DEALER_EMAIL_DOMAIN`: the subdomain thread addresses are on and mail is received for; lower case and dotted, needed with `ses`, with no real default. `ambaron.com` and every name under it are refused by name (that domain belongs to someone else), matched exactly or after a dot, so `ambaron.ai` and `deals.ambaron.ai` pass. The stand-in uses `dealers.stand-in.invalid` when it is unset.
- `DEALER_EMAIL_FROM_NAME`: the display name, `Ambaron` by default; ASCII letters, digits, spaces and `.&'-` only.
- `SES_REGION`, `SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`, `SES_INBOUND_BUCKET` (no dots: it is reached by virtual host) and `SES_INBOUND_TOPIC_ARN`, all given or none, exactly with `ses`; and the optional `SES_EVENTS_TOPIC_ARN` and `SES_CONFIGURATION_SET`. Both topics must be in `SES_REGION`. Errors name settings and never print a value.

## The written quote

Laid down with the seam and not used yet: `WrittenQuote` in `src/dealers/quotes.ts` (lines of a fixed kind with the dealer's label, cleaned and capped, and an amount in cents, negative only for a discount, a trade-in or "other"; the total the dealer stated, or none; where it was read from) and `checkQuote`, which says whether it is itemised (one price line, at least one tax or fee line, and a stated total), whether its lines add up to the total exactly, and every problem as a fixed code. Nothing reads a quote out of a stored email yet.

## The stand-in

`FakeDealerEmail` sends nothing and keeps what it was given. It also stands in for SES's way in: `receive` keeps a raw message as the receipt rule keeps it in S3 and returns the body SNS would post, and `report` does the same for a bounce or a complaint. It signs them with a self-signed certificate of its own (`src/dealers/stand-in-authority.ts`, a test key that guards nothing, valid 2020 to 2120), served at an address on the SNS host by its own `fetch`, so tests and local development go through the same check as a delivery from Amazon. In production that certificate is never served: the check fetches through the network, and production refuses the stand-in.

## Setting up Amazon SES

What Cameron does in AWS and DNS, in order, before `DEALER_EMAIL=ses`. Read from AWS's documentation on 2026-11-29 only where it says so; the rest is marked **not confirmed on a page**. The domain is `ambaron.ai` and the dealer subdomain `deals.ambaron.ai`.

1. **Choose a region that receives email** and use it for everything below (`SES_REGION`). SES receiving is offered in only some regions: **not confirmed on a page** which.
2. **Verify the identity `deals.ambaron.ai` with Easy DKIM**: SES gives three CNAME records to add to DNS. (From the research file; **not confirmed on a page today**.)
3. **Set a custom MAIL FROM domain**, such as `mail.deals.ambaron.ai`, with the MX and SPF TXT records SES gives, so SPF aligns. **Not confirmed on a page today.**
4. **Publish DMARC** at `_dmarc.ambaron.ai`, starting at `p=none` and moving to `quarantine` once reports are clean (the research's advice; **not confirmed on a page**).
5. **Point the subdomain's MX at SES's inbound endpoint** for the region (`inbound-smtp.<region>.amazonaws.com` appears in SES's example notification; the record itself is **not confirmed on a page**).
6. **Make the S3 bucket** (`SES_INBOUND_BUCKET`, no dots) with a policy that lets SES write to it, and **the SNS topic** (`SES_INBOUND_TOPIC_ARN`) in the same region. The bucket policy's wording is **not confirmed on a page**.
7. **Make a receipt rule set and rule** for `deals.ambaron.ai` with one S3 action: this bucket, **no object key prefix** (the code takes the key to be SES's id for the mail, which the page on notification contents says it is), and this topic for the notification. Make the rule set active. Keep spam and virus scanning on: the verdicts are read.
8. **Subscribe the webhook** `https://<server>/webhooks/dealer-email` to the topic over HTTPS. SNS posts a `SubscriptionConfirmation`, which the route confirms itself once its signature passes. The default delivery policy for HTTPS retries for at most an hour (the page on delivery retries).
9. **Make a configuration set** (`SES_CONFIGURATION_SET`) with an SNS event destination for Bounce and Complaint, to the same topic or another (`SES_EVENTS_TOPIC_ARN`). The event's shape is from the page "Contents of event data that Amazon SES publishes to Amazon SNS"; the console steps are **not confirmed on a page**.
10. **Make an IAM user** for the server with `ses:SendEmail` on the identity and the configuration set, and `s3:GetObject` on the bucket, and put its keys in `SES_ACCESS_KEY_ID` and `SES_SECRET_ACCESS_KEY`. The exact actions are **not confirmed on a page**.
11. **Request production access** to leave the sandbox (200 messages a day, verified recipients only), honestly as transactional one-to-one mail a buyer's action triggers, to dealers' published sales addresses, with bounce and complaint handling (the research file's reading of the request form, `output/research/email-agents.md`, section 6). AWS answers within about 96 hours.
12. **Before any real dealer is written to**: the lead wires `DealerOutreach` to the pass, counsel reviews the pass's terms (Fla. Stat. section 320.27), and the first live send checks the Message-ID mapping above.

## What has met a live service

Nothing. Every call above was written from AWS's documentation, read on 2026-11-29: the SESv2 API reference for SendEmail, its common errors and its MessageHeader type; the SES developer guide's "Amazon SES header fields", "Contents of notifications for Amazon SES email receiving" and its examples, and "Contents of event data that Amazon SES publishes to Amazon SNS"; and the SNS developer guide's "Verifying the signatures of Amazon SNS messages", its page for query-based requests, and "Amazon SNS message delivery retries". The source of `sns-validator` was read on GitHub to see how it fetches certificates. Never run: a send, an S3 read, a delivery signed by SNS, a subscription confirmed, a bounce or a complaint, and the Message-ID mapping.

## Tests this contract needs

`test/dealers-ses.test.ts` (the send, SES's answers, the Message-ID, fetching an attachment), `test/dealers-sns.test.ts` (the signature check), `test/dealers-inbound.test.ts` (the reader), `test/dealers-threads.test.ts` (addresses), `test/dealers-outbox.test.ts` (the action, the grant, the seam, bounces), `test/dealers-route.test.ts` (the webhook, the router and the runner, with the stand-in and with SES's wiring), `test/db-rights.test.ts` (the rights and the trust CHECKs), `test/config.test.ts` (the settings), `test/dealer-events.test.ts` and `test/dealer-trust.test.ts` (the event's shape, and that a dealer's run reaches no tool and no context). None reaches the network.

## Known limits

- **Nothing has met AWS.** Above all the Message-ID mapping, which no AWS page states.
- **The SNS certificate's chain is not checked.** SNS serves the leaf alone and Node holds no intermediate to check it against. It is trusted because it came over TLS from the SNS host of our region and is inside its dates.
- **How long these rows are kept is not decided.** `dealer_threads` and `dealer_emails` are never deleted today, and the raw messages in S3 are kept as long as the bucket keeps them.
- **A notification that cannot be read is answered 500**, so SNS tries it again for up to an hour and then drops it, with only our log line to show it.
- **A dealer's email to a closed thread is stored** and marked so, and nothing acts on it.
- **Only ten of our addresses are read from one mail**, and only the first twenty attachments are listed.
- **The stand-in's references look like SES's** (`stand-in-<uuid>`) so its bounce reports read alike; the reports themselves are the stand-in's own.
- **The bucket must have no object key prefix**: the reader takes the key to be SES's id for the mail.

## Choices made here that Cameron should confirm

- SES's Simple form, with In-Reply-To and References as custom headers, rather than raw MIME built with `nodemailer`.
- The Message-ID mapping (`email.amazonses.com` in us-east-1, `<region>.amazonses.com` elsewhere), to be checked on the first live send.
- A throttle from SES is taken as an unknown outcome, so a throttled email is not sent again.
- An SNS message is taken for 65 minutes after its Timestamp and up to 5 ahead.
- A mail whose virus verdict is `GRAY` or `PROCESSING_FAILED` is dropped like one that `FAIL`s.
- A follow-up that names no email it answers is sent In-Reply-To the thread's latest email.
- References keep the thread's first id and its latest, twenty in all.
- `SES_EVENTS_TOPIC_ARN`, a setting the brief did not name, for bounces and complaints on a topic of their own.
- The display name is limited to ASCII letters, digits, spaces and `.&'-`.
- Stored raw mail up to 25 MB is read; SES stores up to 40 MB.
