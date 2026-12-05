// Tables of going live (the hosted database, the queue, the server's stop handling, hosting).
// How a table is added here is said at the top of pass.ts in this folder, and holds for every
// file of it.

import { sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Where one of the owner's faults stands (docs/owner.md). "stored": written, not yet emailed.
 * "sending": claimed by one server's pass, whose one request to the mail provider is in flight.
 * "sent": the provider took it. "refused": the provider refused it, for the fixed word in
 * `refusal`. "unknown": it is not known whether it went out, and it is never sent again.
 * "listed": in the stored list only, never emailed (no mail provider was set, or it is the fault
 * that the alert email itself was refused). A CHECK in the owner's faults' rights migration holds
 * the column to these words.
 */
export type OwnerFaultState = "stored" | "sending" | "sent" | "refused" | "unknown" | "listed";

/**
 * One row for each fault the owner must act on himself (docs/owner.md), once for its name and its
 * id. It holds the fault's name from the closed list in src/owner/faults.ts, one internal id or a
 * day, and how its one email went: nothing of a buyer or a dealer, so it has no customer id and no
 * link to any table, and outlives the row it is about. Only owner-role code in src/owner/ reaches
 * it; the run role has no right on it at all.
 */
export const ownerFaults = pgTable(
  "owner_faults",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The fault's name, one of src/owner/faults.ts. */
    fault: text("fault").notNull(),
    /** A uuid of one of our own rows, or a calendar day as YYYY-MM-DD: the fault's declared kind. */
    about: text("about").notNull(),
    state: text("state").$type<OwnerFaultState>().notNull().default("stored"),
    /** The database's own clock when the fault was stored. */
    storedAt: ts("stored_at").notNull().defaultNow(),
    /** When a pass claimed it for its one email. */
    claimedAt: ts("claimed_at"),
    /** When its state became final: sent, refused, unknown or listed. */
    settledAt: ts("settled_at"),
    /** Our fixed word for why the mail provider refused the email, or null. */
    refusal: text("refusal"),
  },
  (table) => [
    // Once for its name and its id: a second raise of the same fault is no new row.
    uniqueIndex("owner_faults_once").on(table.fault, table.about),
    // The sender's pass looks for the oldest stored row.
    index("owner_faults_state").on(table.state, table.storedAt),
  ],
);

/**
 * What became of the one request to delete a picture at the texting provider (UploadDeletion in
 * src/channels/types.ts): "refused" or "unknown". A row whose picture was deleted, or found gone
 * already, is removed; one of these is kept a while for the owner to read, then removed. A CHECK
 * in the picture uploads' rights migration holds the column to these words.
 */
export type PictureUploadOutcome = "refused" | "unknown";

/**
 * One row for each picture uploaded to the texting provider for a text (docs/listings.md, "Photos
 * sent as bytes"), so that it is deleted there once and never kept: at once when no request that
 * went out used it, when the provider reports its text delivered or failed, or else at `due_at`,
 * 48 hours after the send. It holds the provider's ids and the text's action id, a plain uuid
 * with no foreign key, and nothing of a buyer: no customer id, so it outlives a buyer's deletion,
 * whose pictures are still deleted at the provider. Only owner-role code in src/actions/outbox.ts
 * reaches it; the run role has no right on it at all.
 */
export const pictureUploads = pgTable(
  "picture_uploads",
  {
    /** The provider's id for the picture (Linq's attachment_id, a UUID). */
    attachmentId: uuid("attachment_id").primaryKey(),
    /** The text it was uploaded for. */
    actionId: uuid("action_id").notNull(),
    /** The provider's id for the text that carried it, once the provider took that text. */
    messageRef: text("message_ref"),
    /** When it is to be deleted, at the latest. */
    dueAt: ts("due_at").notNull(),
    /** When a pass claimed it for its one delete request: it is never asked again. */
    claimedAt: ts("claimed_at"),
    /** Why the one delete request did not delete it, or null. */
    outcome: text("outcome").$type<PictureUploadOutcome>(),
    /** Our fixed words for that, with the provider's status, code and trace id. */
    note: text("note"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (table) => [
    // The pass looks for unclaimed rows that are due, and the webhook for a text's rows.
    index("picture_uploads_due").on(table.dueAt).where(sql`${table.claimedAt} is null`),
    index("picture_uploads_message").on(table.messageRef),
    index("picture_uploads_action").on(table.actionId),
  ],
);

/**
 * Where a buyer's deletion stands (docs/deletion.md): the step it is to carry on from, in order
 * "provider", "last_text", "rows", then "done". A CHECK in the deletions' rights migration holds
 * the column to these words.
 */
export type DeletionStep = "provider" | "last_text" | "rows" | "done";

/**
 * One row for each buyer's deletion (docs/deletion.md): a small stored job, so that a crash or a
 * deploy in the middle neither leaves a buyer half deleted nor loses the request. It holds no
 * link to any table: customer_id is a plain uuid with no foreign key, set to null when the
 * buyer's rows are gone, and the row itself is deleted thirty days after that. Only owner-role
 * code in src/deletion/ reaches it; the run role has no right on it at all.
 */
export const deletions = pgTable(
  "deletions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The buyer while the job runs; null once their rows are gone. */
    customerId: uuid("customer_id"),
    /** When the door was closed. The hour before the owner is told counts from here. */
    requestedAt: ts("requested_at").notNull(),
    step: text("step").$type<DeletionStep>().notNull().default("provider"),
    /** When the one delete request to the payment provider of this carrying-on was made. */
    providerAskedAt: ts("provider_asked_at"),
    /** A fixed word of ours for why the step waits, or null. Never a provider's words or id. */
    waitingReason: text("waiting_reason"),
    /** When the owner was told that the deletion had not finished in time. */
    stuckAt: ts("stuck_at"),
    doneAt: ts("done_at"),
    /** The vault's keyed hash of the buyer's number, cleared thirty days after done_at. */
    phoneHash: text("phone_hash"),
  },
  (table) => [
    // At most one unfinished deletion for a buyer: a second request carries the first on.
    uniqueIndex("deletions_one_open").on(table.customerId).where(sql`${table.step} <> 'done'`),
    // Housekeeping reads the unfinished ones oldest first, and the finished ones by their end.
    index("deletions_requested").on(table.requestedAt),
    index("deletions_done").on(table.doneAt),
  ],
);
