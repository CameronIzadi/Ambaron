# The dealer channel

This note is the start of the contract for the dealer channel: how Ambaron writes to dealers, and later to shippers, for a buyer who has a Buying Pass. It is written on 29 November 2026, when only the seam exists, so that the Buying Pass and long distance can be built against it. The session that builds the Buying Pass writes the rest of it, and takes rules 16 to 18 in `AGENTS.md`; long distance takes rule 19.

## Email only

The channel is email and nothing else (the decision of 2026-11-29). Dealers get no phone number from Ambaron and there are no calls. When a dealer asks to talk, Ambaron tells the buyer, who calls the dealer themself.

## The seam

- **The adapter (`src/dealers/types.ts`):** `DealerEmailAdapter`, on the texting adapter's conventions: a `name`, `idempotent`, `DefiniteFailure` only for a clear refusal with nothing sent, any other error unknown and never sent again, and errors in fixed words. `send` takes an outgoing email (our own address for the one thread between one buyer and one dealer or shipper, the other side's address and which of the two it is, a one-line subject, a plain-text body, and the threading ids `inReplyTo` and `references`) and reports the provider's reference and the Message-ID the provider used, which may differ from any we set and is the one to store. `fetchAttachment` fetches one attachment of an inbound email by the provider's reference, with a size cap (10 MB by default), for the review of a contract. `emailFault` is the check every adapter makes before it sends.
- **The stand-in (`src/dealers/fake.ts`):** sends nothing and keeps what it was given. It is used only with `DEALER_EMAIL=stand-in`.
- **The setting:** `DEALER_EMAIL` is `off` unless set, and `off` is valid in production, because Free and Plus go live before the pass. Production refuses `stand-in`. With it off, `Adapters.dealerEmail` is left out and nothing in the app changes.
- **The events (`src/events/types.ts`):** `dealer.message`, an email in (the provider's id as `externalId`, our address it was sent to, the sender, the subject, the text with a cap, the attachments by reference, the threading ids), trusted as `dealer`; and `pass.changed`, shaped like `billing.changed`, a prompt for code to ask the payment provider. Nothing delivers a dealer's email yet, and the router drops one before anything of it is stored (`NOT_TAKEN_IN` in `src/events/router.ts`). `pass.changed` is raised and handled since the Buying Pass's payment (`docs/pass.md`).
- **The trust level `dealer`:** offered no tool, refused every tool, given no context, on `MODEL_DEALER` (`AGENTS.md`, rule 5). Only `events.trust` has a CHECK in the database (`events_trust_check` in `drizzle/0001_row_security.sql`), and it does not name `dealer`; `runs.trust` has none. The Buying Pass's first migration should allow `dealer` in `events_trust_check` and add the missing CHECK on `runs.trust`, naming every trust there is.
- **The written quote (`src/dealers/quotes.ts`):** `WrittenQuote` (lines of a fixed kind with the dealer's label, cleaned and capped, and an amount in cents, negative only for a discount, a trade-in or "other"; the total the dealer stated, or none; where it was read from) and `checkQuote`, which says whether it is itemised (one price line, at least one tax or fee line, and a stated total), whether its lines add up to the total exactly (no tolerance: adding whole cents rounds nothing), and every problem as a fixed code.

## Not built

A real email provider, a webhook route and the reader of its deliveries, thread addresses and the tables behind them, the rules and tools of a dealer's run, storing quotes, negotiation, and any text a buyer or a dealer reads.
