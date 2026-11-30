// Ambaron's own list of dealers and their no (docs/dealers.md, "The dealer list"). Every write to
// the list, the do-not-contact record, the invites and the opt-ins is here, as the owner role:
// the run role may read the list and the record and write neither, and has no right on the
// invites, the opt-ins, the sources of a no or the reports held back. That is why this file is
// among those allowed systemRun (test/architecture.test.ts).
//
// A dealer comes onto the list when a buyer's pass, or a buyer's request for the reach, names it,
// or when Cameron invites it. Its agreed address comes through one of three doors (its invite
// link, a reply Cameron logs, a yes in a buyer's thread) and is used for nobody until it is
// confirmed. No code here sends an invitation: Cameron writes to dealers himself. The one email
// this file sends is the confirmation to an address a dealer has just given through its own link.

import { and, asc, desc, eq, gt, inArray, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import { DefiniteFailure } from "../channels/types.js";
import { cleanLabel } from "../core/clean.js";
import { idempotencyKey, newToken, sha256Hex } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import {
  dealerEmails,
  dealerInvites,
  dealerOptins,
  dealerPendingReports,
  dealerSuppressionSources,
  dealerSuppressions,
  dealers,
  dealerThreads,
  type OptInDoor,
  passDealers,
  type StoredFormField,
  type ThreadCloseReason,
} from "../db/schema/pass.js";
import { actions } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { cleanListingAddress } from "../listings/desk.js";
import { cleanMailText } from "./clean-mail.js";
import { isOptOutReply } from "./no.js";
import { type DealerRow, isSuppressed } from "./reach.js";
import type { SendOutcome } from "./ses-inbound.js";
import type { SiteReading } from "./site.js";
import { type DealerEmailAdapter, isSendableAddress } from "./types.js";

/** Where the going-live stream's pages answer an invite link and a confirmation link. */
export const DEALER_INVITE_PATH = "/dealer-invite/";
export const DEALER_CONFIRM_PATH = "/dealer-confirm/";

/** A token as newToken makes one: URL-safe, and nothing else is looked up. */
const TOKEN = /^[A-Za-z0-9_-]{20,100}$/;
const NAME_MAX = 100;
const EVIDENCE_MAX = 4_000;
const TITLE_MAX = 120;
const SITE_MAKER_MAX = 60;
const FIELD_LABEL_MAX = 80;
const FIELDS_MAX = 40;
/** How long a report that matched nothing is kept, waiting for its outgoing row. */
const REPORT_HOLD = "7 days";
/** A confirmation still "sending" after this was cut off by a crash, and is taken as unknown. */
const SENDING_STALE = "15 minutes";
const FORM_KINDS: readonly StoredFormField["kind"][] = [
  "first_name",
  "last_name",
  "full_name",
  "email",
  "phone",
  "zip",
  "message",
  "consent",
  "other",
];

/**
 * Why a dealer's yes through its invite link was not taken: fixed words the page may show the
 * person at the dealership. The invite is not used up by any of them.
 */
export const OPT_IN_REFUSED = {
  address: "This is not an email address Ambaron can send to. Please check it and try again.",
  suppressed:
    "This address or dealership asked not to be contacted by Ambaron, so it can't be added.",
  missing: "Please give your name and your role at the dealership.",
} as const;

export type DealerOptInRefusal = (typeof OPT_IN_REFUSED)[keyof typeof OPT_IN_REFUSED];

/** The confirmation email's fixed words (docs/dealers.md, "What a dealer reads"). */
export const CONFIRMATION_SUBJECT = "Confirm this address for Ambaron price requests";

export function confirmationText(dealershipName: string, link: string): string {
  return [
    "Hello,",
    "",
    `Someone at ${dealershipName} asked that out-the-door price requests from Ambaron's car buyers be sent to this address. To confirm, open this link: ${link}`,
    "",
    "If that wasn't you, ignore this email and nothing more will be sent here.",
    "",
    "Ambaron, the AI advocate for car buyers",
  ].join("\n");
}

const INVALID = { status: "invalid" } as const;

/** A person's name or role as given on the page or in a reply, made safe to keep. */
function personText(value: unknown): string {
  return cleanLabel(value, NAME_MAX);
}

/** An address as the list keeps it: trimmed, lower case, and one this channel writes to. */
function listAddress(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const address = value.trim().toLowerCase();
  return isSendableAddress(address) ? address : undefined;
}

/** The evidence of a yes, as received, made fit to store and capped. */
function evidenceText(value: unknown): string {
  return Array.from(cleanMailText(typeof value === "string" ? value : ""))
    .slice(0, EVIDENCE_MAX)
    .join("");
}

// --- The list itself --------------------------------------------------------------------------

/**
 * Puts a dealer on the list, or finds it there, by the listings provider's id for it, keeping
 * the provider's name and website for it current and nothing more of the provider's data.
 */
export async function ensureDealer(
  db: Db,
  input: { provider: string; providerRef: string; name: string; website: string | null },
): Promise<DealerRow> {
  const name = cleanLabel(input.name, NAME_MAX + 20) || input.providerRef;
  const website = input.website === null ? null : cleanListingAddress(input.website);
  const [row] = await systemRun(db, (tx) =>
    tx
      .insert(dealers)
      .values({ provider: input.provider, providerRef: input.providerRef, name, website })
      .onConflictDoUpdate({
        target: [dealers.provider, dealers.providerRef],
        set: { name, website },
      })
      .returning(),
  );
  if (!row) {
    throw new Error("the dealer could not be stored");
  }
  return row;
}

/** A dealer on the list by the provider's id, as the owner reads it. */
export async function dealerOf(
  db: Db,
  provider: string,
  providerRef: string,
): Promise<DealerRow | undefined> {
  const [row] = await systemRun(db, (tx) =>
    tx
      .select()
      .from(dealers)
      .where(and(eq(dealers.provider, provider), eq(dealers.providerRef, providerRef)))
      .limit(1),
  );
  return row;
}

/**
 * Stores what a reading of the dealer's own site found, once for the dealer, to be reused for
 * every buyer. A site that was read replaces what an earlier reading found; one that refused or
 * could not be read records that, and keeps what was found before, and a form it did find. Every
 * value is held again here: an address to the channel's check, a page to rule 5, words cleaned
 * and capped, and a title is never a person's name (the reader keeps only the title's words).
 */
export async function storeSiteReading(
  db: Db,
  dealerId: string,
  reading: SiteReading,
): Promise<void> {
  const address = reading.address ? listAddress(reading.address.address) : undefined;
  const sourceUrl = reading.address ? cleanListingAddress(reading.address.sourceUrl) : null;
  const kind = reading.address?.kind;
  const keptAddress =
    address && sourceUrl && (kind === "role" || kind === "internet_sales_staff")
      ? {
          publishedAddress: address,
          addressKind: kind,
          addressSourceUrl: sourceUrl,
          addressVisible: true,
          addressTitle: cleanLabel(reading.address?.title ?? "", TITLE_MAX) || null,
          addressFoundAt: reading.readAt,
        }
      : undefined;
  const formUrl = reading.form ? cleanListingAddress(reading.form.url) : null;
  const keptForm = formUrl
    ? {
        formUrl,
        formFields: (reading.form?.fields ?? []).slice(0, FIELDS_MAX).map((field) => ({
          kind: FORM_KINDS.includes(field.kind) ? field.kind : ("other" as const),
          label: cleanLabel(field.label, FIELD_LABEL_MAX),
          required: field.required === true,
        })),
        formChallenge: reading.form?.challenge === true,
        formFoundAt: reading.readAt,
      }
    : undefined;
  // The reader names a maker from its own fixed list (Dealer.com, DealerOn, WordPress...), so a
  // name is kept only in that plain form; cleanLabel would drop one that reads as a domain.
  const siteMaker =
    typeof reading.siteMaker === "string" &&
    new RegExp(`^[A-Za-z0-9][A-Za-z0-9 .&-]{0,${SITE_MAKER_MAX - 1}}$`).test(reading.siteMaker)
      ? reading.siteMaker
      : null;
  const step =
    reading.stoppedAt === "robots" ||
    reading.stoppedAt === "home" ||
    reading.stoppedAt === "later_page"
      ? reading.stoppedAt
      : "home";
  const read = reading.state === "read";
  await systemRun(db, (tx) =>
    tx
      .update(dealers)
      .set({
        siteState: reading.state,
        siteRefusedStep: reading.state === "refused" ? step : null,
        siteReadAt: reading.readAt,
        ...(siteMaker ? { siteMaker } : {}),
        // A site read from start to end is the latest word on its address and its form.
        ...(read
          ? (keptAddress ?? {
              publishedAddress: null,
              addressKind: null,
              addressSourceUrl: null,
              addressVisible: null,
              addressTitle: null,
              addressFoundAt: null,
            })
          : (keptAddress ?? {})),
        ...(read
          ? {
              ...(keptForm ?? {
                formUrl: null,
                formFields: null,
                formChallenge: null,
                formFoundAt: null,
              }),
              formByScript: reading.formByScript === true,
            }
          : (keptForm ?? {})),
      })
      .where(eq(dealers.id, dealerId)),
  );
}

/** Whether the dealer itself said no, as the owner asks it (the command's file of invites). */
export function isDealerSuppressed(db: Db, dealerId: string): Promise<boolean> {
  return systemRun(db, (tx) => isSuppressed(tx, { dealerId }));
}

/** Records the one time the fixed question about future requests was put. False when it was already. */
export async function markAskedAboutFuture(db: Db, dealerId: string): Promise<boolean> {
  const marked = await systemRun(db, (tx) =>
    tx
      .update(dealers)
      .set({ askedAboutFutureAt: sql`now()` })
      .where(and(eq(dealers.id, dealerId), isNull(dealers.askedAboutFutureAt)))
      .returning({ id: dealers.id }),
  );
  return marked.length > 0;
}

// --- Invites, by Cameron's command ------------------------------------------------------------

export type InviteMade =
  | { status: "made"; link: string; dealershipName: string; expiresAt: Date }
  | { status: "refused"; reason: "the dealer asked not to be contacted" };

/**
 * Makes an invite link for one dealer, for Cameron to paste into his own email. Only the token's
 * hash is kept, and nothing about the dealer is in the link. One live invite a dealer: an earlier
 * one still open is withdrawn. A dealer that said no gets none.
 */
export async function makeInvite(
  db: Db,
  input: { dealerId: string; days: number; baseUrl: string },
): Promise<InviteMade> {
  const token = newToken();
  return systemRun(db, async (tx) => {
    const [dealer] = await tx
      .select({ name: dealers.name })
      .from(dealers)
      .where(eq(dealers.id, input.dealerId))
      .for("update");
    if (!dealer) {
      throw new Error("no such dealer on the list");
    }
    if (await isSuppressed(tx, { dealerId: input.dealerId })) {
      return { status: "refused", reason: "the dealer asked not to be contacted" } as const;
    }
    await tx
      .update(dealerInvites)
      .set({ withdrawnAt: sql`now()` })
      .where(
        and(
          eq(dealerInvites.dealerId, input.dealerId),
          isNull(dealerInvites.usedAt),
          isNull(dealerInvites.withdrawnAt),
        ),
      );
    const [made] = await tx
      .insert(dealerInvites)
      .values({
        dealerId: input.dealerId,
        tokenHash: sha256Hex(token),
        expiresAt: sql`now() + make_interval(days => ${input.days}::int)`,
      })
      .returning({ expiresAt: dealerInvites.expiresAt });
    if (!made) {
      throw new Error("the invite could not be stored");
    }
    return {
      status: "made",
      link: `${input.baseUrl.replace(/\/+$/, "")}${DEALER_INVITE_PATH}${token}`,
      dealershipName: dealer.name,
      expiresAt: made.expiresAt,
    } as const;
  });
}

/** Which dealership an invite is for. Unknown, expired, used and withdrawn all answer "invalid": the page says nothing of which. */
export async function readDealerInvite(
  db: Db,
  token: string,
): Promise<{ status: "valid"; dealershipName: string; expiresAt: Date } | { status: "invalid" }> {
  if (!TOKEN.test(token)) {
    return INVALID;
  }
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({ name: dealers.name, expiresAt: dealerInvites.expiresAt })
      .from(dealerInvites)
      .innerJoin(dealers, eq(dealers.id, dealerInvites.dealerId))
      .where(
        and(
          eq(dealerInvites.tokenHash, sha256Hex(token)),
          isNull(dealerInvites.usedAt),
          isNull(dealerInvites.withdrawnAt),
          gt(dealerInvites.expiresAt, sql`now()`),
        ),
      )
      .limit(1),
  );
  return row ? { status: "valid", dealershipName: row.name, expiresAt: row.expiresAt } : INVALID;
}

/** The dealer's yes. Uses the invite up, stores the opt-in as unconfirmed, and records one confirmation email to the address. */
export async function acceptDealerInvite(
  db: Db,
  input: {
    token: string;
    designatedAddress: string; // where requests about a specific car should go
    agreedByName: string;
    agreedByRole: string;
    evidence: string; // the submitted fields as one text, as the page received them
  },
): Promise<
  { status: "accepted" } | { status: "invalid" } | { status: "refused"; reason: DealerOptInRefusal } // fixed words the page can show; the invite is NOT used up
> {
  if (typeof input.token !== "string" || !TOKEN.test(input.token)) {
    return INVALID;
  }
  return systemRun(db, async (tx) => {
    // The invite's row is locked first, so two submissions of one invite take turns and the
    // second finds it used.
    const [invite] = await tx
      .select({
        id: dealerInvites.id,
        dealerId: dealerInvites.dealerId,
        usedAt: dealerInvites.usedAt,
        withdrawnAt: dealerInvites.withdrawnAt,
        live: sql<boolean>`${dealerInvites.expiresAt} > now()`,
      })
      .from(dealerInvites)
      .where(eq(dealerInvites.tokenHash, sha256Hex(input.token)))
      .limit(1)
      .for("update");
    if (!invite || invite.usedAt !== null || invite.withdrawnAt !== null || !invite.live) {
      return INVALID;
    }
    const name = personText(input.agreedByName);
    const role = personText(input.agreedByRole);
    if (name === "" || role === "") {
      return { status: "refused", reason: OPT_IN_REFUSED.missing } as const;
    }
    const address = listAddress(input.designatedAddress);
    if (!address) {
      return { status: "refused", reason: OPT_IN_REFUSED.address } as const;
    }
    if (await isSuppressed(tx, { dealerId: invite.dealerId, address })) {
      return { status: "refused", reason: OPT_IN_REFUSED.suppressed } as const;
    }
    await tx.insert(dealerOptins).values({
      dealerId: invite.dealerId,
      door: "invite",
      inviteId: invite.id,
      designatedAddress: address,
      agreedByName: name,
      agreedByRole: role,
      agreedAt: sql`now()`,
      evidence: evidenceText(input.evidence),
      status: "unconfirmed",
      // Recorded before it is sent, in the same step as the yes: housekeeping sends it once.
      confirmation: "pending",
    });
    await tx
      .update(dealerInvites)
      .set({ usedAt: sql`now()` })
      .where(eq(dealerInvites.id, invite.id));
    return { status: "accepted" } as const;
  });
}

/** The click on the confirmation email's link. The page must call it from a button's POST, never from the GET of the link, so a mail scanner that opens links cannot confirm. */
export async function confirmDealerAddress(
  db: Db,
  token: string,
): Promise<{ status: "confirmed"; dealershipName: string } | { status: "invalid" }> {
  if (typeof token !== "string" || !TOKEN.test(token)) {
    return INVALID;
  }
  return systemRun(db, async (tx) => {
    const [row] = await tx
      .select({
        id: dealerOptins.id,
        dealerId: dealerOptins.dealerId,
        door: dealerOptins.door,
        address: dealerOptins.designatedAddress,
        status: dealerOptins.status,
        confirmation: dealerOptins.confirmation,
        live: sql<boolean>`${dealerOptins.confirmExpiresAt} > now()`,
        name: dealers.name,
      })
      .from(dealerOptins)
      .innerJoin(dealers, eq(dealers.id, dealerOptins.dealerId))
      .where(eq(dealerOptins.confirmTokenHash, sha256Hex(token)))
      .limit(1)
      .for("update");
    // The link went out only once the confirmation was claimed for sending; one whose outcome
    // was unknown may have arrived, so its click counts too.
    if (
      row?.status !== "unconfirmed" ||
      (row.confirmation !== "sent" && row.confirmation !== "unknown") ||
      !row.live
    ) {
      return INVALID;
    }
    if (await isSuppressed(tx, { dealerId: row.dealerId, address: row.address })) {
      return INVALID;
    }
    await confirmOptIn(tx, row, "link");
    return { status: "confirmed", dealershipName: row.name } as const;
  });
}

/**
 * Confirms one opt-in and makes its address the dealer's agreed address, in place of any other
 * the dealer had agreed to before (that one is withdrawn as replaced).
 */
async function confirmOptIn(
  tx: Tx,
  optin: { id: string; dealerId: string; door: OptInDoor; address: string },
  how: "link" | "by_hand" | "on_record",
): Promise<void> {
  await tx
    .update(dealerOptins)
    .set({ status: "withdrawn", withdrawnAt: sql`now()`, withdrawnReason: "replaced" })
    .where(
      and(
        eq(dealerOptins.dealerId, optin.dealerId),
        eq(dealerOptins.status, "confirmed"),
        sql`${dealerOptins.id} <> ${optin.id}`,
      ),
    );
  await tx
    .update(dealerOptins)
    .set({ status: "confirmed", confirmedHow: how, confirmedAt: sql`now()` })
    .where(eq(dealerOptins.id, optin.id));
  await tx
    .update(dealers)
    .set({
      agreedAddress: optin.address,
      agreedVia: optin.door,
      agreedAt: sql`now()`,
      agreedOptinId: optin.id,
    })
    .where(eq(dealers.id, optin.dealerId));
}

export type OptInRecorded =
  | { status: "confirmed"; address: string }
  | { status: "refused"; reason: DealerOptInRefusal };

/**
 * The second door: a dealer answered Cameron's own email with a yes and an address, and he
 * records it by hand (`npm run dealers -- log-reply`). Confirmed at once, since he read it.
 */
export async function logReply(
  db: Db,
  input: { dealerId: string; address: string; name: string; role: string; at: Date; words: string },
): Promise<OptInRecorded> {
  const address = listAddress(input.address);
  const name = personText(input.name);
  const role = personText(input.role);
  if (!address) {
    return { status: "refused", reason: OPT_IN_REFUSED.address };
  }
  if (name === "" || role === "") {
    return { status: "refused", reason: OPT_IN_REFUSED.missing };
  }
  if (Number.isNaN(input.at.getTime())) {
    throw new Error("the time of the reply is not a time");
  }
  return systemRun(db, async (tx) => {
    if (await isSuppressed(tx, { dealerId: input.dealerId, address })) {
      return { status: "refused", reason: OPT_IN_REFUSED.suppressed } as const;
    }
    const [optin] = await tx
      .insert(dealerOptins)
      .values({
        dealerId: input.dealerId,
        door: "logged_reply",
        designatedAddress: address,
        agreedByName: name,
        agreedByRole: role,
        agreedAt: input.at,
        evidence: evidenceText(input.words),
        status: "unconfirmed",
      })
      .returning({ id: dealerOptins.id });
    if (!optin) {
      throw new Error("the reply could not be recorded");
    }
    await confirmOptIn(
      tx,
      { id: optin.id, dealerId: input.dealerId, door: "logged_reply", address },
      "on_record",
    );
    return { status: "confirmed", address } as const;
  });
}

/**
 * The third door: a dealer that answered a buyer was asked once, and said yes from the thread's
 * own address. Piece 11 writes the question and calls this with the stored inbound email that
 * said yes. Confirmed at once: the dealer answered from the address it was already answering
 * from. The email's id is kept with its buyer's id, on a row no run may read.
 */
export async function recordThreadOptIn(
  db: Db,
  input: { customerId: string; emailId: string },
): Promise<OptInRecorded | { status: "not_a_dealer_reply" }> {
  return systemRun(db, async (tx) => {
    const [email] = await tx
      .select({
        direction: dealerEmails.direction,
        from: dealerEmails.fromAddress,
        senderMatches: dealerEmails.senderMatches,
        dealerId: dealerThreads.dealerId,
      })
      .from(dealerEmails)
      .innerJoin(
        dealerThreads,
        and(
          eq(dealerThreads.id, dealerEmails.threadId),
          eq(dealerThreads.customerId, dealerEmails.customerId),
        ),
      )
      .where(and(eq(dealerEmails.id, input.emailId), eq(dealerEmails.customerId, input.customerId)))
      .limit(1);
    const address = email ? listAddress(email.from) : undefined;
    if (email?.direction !== "in" || email.senderMatches !== true || !email.dealerId || !address) {
      return { status: "not_a_dealer_reply" } as const;
    }
    if (await isSuppressed(tx, { dealerId: email.dealerId, address })) {
      return { status: "refused", reason: OPT_IN_REFUSED.suppressed } as const;
    }
    const [optin] = await tx
      .insert(dealerOptins)
      .values({
        dealerId: email.dealerId,
        door: "thread",
        designatedAddress: address,
        agreedAt: sql`now()`,
        evidenceEmailId: input.emailId,
        customerId: input.customerId,
        status: "unconfirmed",
      })
      .returning({ id: dealerOptins.id });
    if (!optin) {
      throw new Error("the yes could not be recorded");
    }
    await confirmOptIn(
      tx,
      { id: optin.id, dealerId: email.dealerId, door: "thread", address },
      "on_record",
    );
    return { status: "confirmed", address } as const;
  });
}

/**
 * Cameron's way to settle by hand an opt-in still unconfirmed: the store told him the address is
 * right, or its confirmation email failed. The latest such opt-in of the dealer is confirmed, and
 * the record says he confirmed it, and when.
 */
export async function confirmByHand(
  db: Db,
  dealerId: string,
): Promise<OptInRecorded | { status: "none" }> {
  return systemRun(db, async (tx) => {
    const [optin] = await tx
      .select({
        id: dealerOptins.id,
        dealerId: dealerOptins.dealerId,
        door: dealerOptins.door,
        address: dealerOptins.designatedAddress,
      })
      .from(dealerOptins)
      .where(and(eq(dealerOptins.dealerId, dealerId), eq(dealerOptins.status, "unconfirmed")))
      .orderBy(desc(dealerOptins.createdAt))
      .limit(1)
      .for("update");
    if (!optin) {
      return { status: "none" } as const;
    }
    if (await isSuppressed(tx, { dealerId, address: optin.address })) {
      return { status: "refused", reason: OPT_IN_REFUSED.suppressed } as const;
    }
    await confirmOptIn(tx, optin, "by_hand");
    return { status: "confirmed", address: optin.address } as const;
  });
}

/** Withdraws every opt-in of a dealer that is not withdrawn yet, and clears its agreed address. */
async function withdrawOptIns(
  tx: Tx,
  dealerId: string,
  reason: "opt_out" | "complaint" | "bounce" | "by_cameron",
): Promise<number> {
  const withdrawn = await tx
    .update(dealerOptins)
    .set({ status: "withdrawn", withdrawnAt: sql`now()`, withdrawnReason: reason })
    .where(
      and(
        eq(dealerOptins.dealerId, dealerId),
        inArray(dealerOptins.status, ["unconfirmed", "confirmed"]),
      ),
    )
    .returning({ id: dealerOptins.id });
  await tx
    .update(dealers)
    .set({ agreedAddress: null, agreedVia: null, agreedAt: null, agreedOptinId: null })
    .where(eq(dealers.id, dealerId));
  return withdrawn.length;
}

/**
 * Cameron's withdrawal of a dealer's agreement (`npm run dealers -- withdraw`): every opt-in is
 * withdrawn, the agreed address cleared, and any invite still open withdrawn. It adds no
 * suppression: a dealer that asks not to be contacted at all is recorded by its own no.
 */
export async function withdrawDealer(db: Db, dealerId: string): Promise<{ optins: number }> {
  return systemRun(db, async (tx) => {
    const optins = await withdrawOptIns(tx, dealerId, "by_cameron");
    await tx
      .update(dealerInvites)
      .set({ withdrawnAt: sql`now()` })
      .where(
        and(
          eq(dealerInvites.dealerId, dealerId),
          isNull(dealerInvites.usedAt),
          isNull(dealerInvites.withdrawnAt),
        ),
      );
    return { optins };
  });
}

// --- The confirmation email -------------------------------------------------------------------

export interface ConfirmationDeps {
  adapter: DealerEmailAdapter;
  /** PUBLIC_BASE_URL, which the going-live stream's confirmation page is under. */
  baseUrl: string;
  /** DEALER_EMAIL_DOMAIN, and DEALER_NOTICES_LOCAL_PART, which our fixed address is made of. */
  domain: string;
  localPart: string;
  /** DEALER_CONFIRM_DAYS. */
  confirmDays: number;
  /** The most sent in one pass of housekeeping. */
  limit?: number;
}

/**
 * Sends the confirmation emails recorded and not yet sent, from our fixed address on the dealer
 * domain, once each (a step of housekeeping, as the owner role). Each is claimed before it is
 * sent: its link's token is made in that step, only its hash is kept, and the link exists only in
 * the one request to the provider. An unknown outcome is never sent again, a failure neither; a
 * claim a crash cut off becomes unknown. Not run while the dealer channel is off, so it waits.
 * The email belongs to no buyer, so it is held on the opt-in's own row and not as an action.
 */
export async function sendDealerConfirmations(
  db: Db,
  deps: ConfirmationDeps,
): Promise<{ sent: number; failed: number; unknown: number }> {
  const done = { sent: 0, failed: 0, unknown: 0 };
  await systemRun(db, (tx) =>
    tx
      .update(dealerOptins)
      .set({ confirmation: "unknown" })
      .where(
        and(
          eq(dealerOptins.confirmation, "sending"),
          lt(dealerOptins.confirmationClaimedAt, sql`now() - ${SENDING_STALE}::interval`),
        ),
      ),
  );
  const from = `${deps.localPart}@${deps.domain}`;
  for (let at = 0; at < (deps.limit ?? 10); at += 1) {
    const token = newToken();
    const claimed = await systemRun(db, async (tx) => {
      const [optin] = await tx
        .select({
          id: dealerOptins.id,
          dealerId: dealerOptins.dealerId,
          address: dealerOptins.designatedAddress,
          name: dealers.name,
        })
        .from(dealerOptins)
        .innerJoin(dealers, eq(dealers.id, dealerOptins.dealerId))
        .where(
          and(eq(dealerOptins.confirmation, "pending"), eq(dealerOptins.status, "unconfirmed")),
        )
        .orderBy(asc(dealerOptins.createdAt))
        .limit(1)
        .for("update", { of: dealerOptins, skipLocked: true });
      if (!optin) {
        return undefined;
      }
      // A no that came after the yes, or an address on our own domain, is never written to.
      const ours = optin.address.endsWith(`@${deps.domain}`);
      if (ours || (await isSuppressed(tx, { dealerId: optin.dealerId, address: optin.address }))) {
        await tx
          .update(dealerOptins)
          .set({ confirmation: "failed" })
          .where(eq(dealerOptins.id, optin.id));
        return { skipped: true as const };
      }
      await tx
        .update(dealerOptins)
        .set({
          confirmation: "sending",
          confirmationClaimedAt: sql`now()`,
          confirmTokenHash: sha256Hex(token),
          confirmExpiresAt: sql`now() + make_interval(days => ${deps.confirmDays}::int)`,
        })
        .where(eq(dealerOptins.id, optin.id));
      return optin;
    });
    if (!claimed) {
      break;
    }
    if ("skipped" in claimed) {
      done.failed += 1;
      continue;
    }
    const link = `${deps.baseUrl.replace(/\/+$/, "")}${DEALER_CONFIRM_PATH}${token}`;
    let outcome:
      | { confirmation: "sent"; messageId: string }
      | { confirmation: "failed" | "unknown" };
    try {
      const result = await deps.adapter.send(
        {
          from,
          to: claimed.address,
          counterparty: "dealer",
          subject: CONFIRMATION_SUBJECT,
          text: confirmationText(claimed.name, link),
        },
        idempotencyKey("dealer-confirmation", claimed.id),
      );
      outcome = { confirmation: "sent", messageId: result.messageId.slice(0, 500) };
    } catch (error) {
      // Neither the link nor the provider's words are kept or logged.
      outcome = { confirmation: error instanceof DefiniteFailure ? "failed" : "unknown" };
    }
    await systemRun(db, (tx) =>
      tx
        .update(dealerOptins)
        .set(
          outcome.confirmation === "sent"
            ? {
                confirmation: "sent",
                confirmationSentAt: sql`now()`,
                confirmationMessageId: outcome.messageId,
              }
            : { confirmation: outcome.confirmation },
        )
        .where(and(eq(dealerOptins.id, claimed.id), eq(dealerOptins.confirmation, "sending"))),
    );
    done[outcome.confirmation] += 1;
  }
  return done;
}

// --- A dealer's no ----------------------------------------------------------------------------

type NoReason = "opt_out" | "complaint" | "bounce" | "manual";
type NoSource = {
  customerId?: string | undefined;
  emailId?: string | undefined;
  reportRef?: string | undefined;
  note?: string | undefined;
};

/** Adds one suppression, once, with what it was read from. Nothing here ever removes one. */
async function suppress(
  tx: Tx,
  target: { scope: "address"; address: string } | { scope: "dealer"; dealerId: string },
  reason: NoReason,
  source: NoSource,
): Promise<void> {
  const [made] = await tx
    .insert(dealerSuppressions)
    .values(
      target.scope === "address"
        ? { scope: "address", address: target.address.toLowerCase(), reason }
        : { scope: "dealer", dealerId: target.dealerId, reason },
    )
    .onConflictDoNothing()
    .returning({ id: dealerSuppressions.id });
  if (!made) {
    return;
  }
  const note = source.note ? cleanLabel(source.note, 200) : undefined;
  await tx.insert(dealerSuppressionSources).values({
    suppressionId: made.id,
    customerId: source.emailId ? source.customerId : null,
    emailId: source.emailId ?? null,
    reportRef: source.reportRef?.slice(0, 200) ?? null,
    note: note || (source.emailId || source.reportRef ? null : "recorded by code"),
  });
}

/**
 * The one function the dealer's run of a later piece calls when a dealer refuses in its own
 * words: it only ever adds a suppression, of the dealer, its address, or both. Never removes one,
 * and never lifts anything else.
 */
export async function addDealerNo(
  db: Db,
  input: {
    dealerId?: string | undefined;
    address?: string | undefined;
    reason: NoReason;
    source: NoSource;
  },
): Promise<void> {
  const address = input.address ? listAddress(input.address) : undefined;
  await systemRun(db, async (tx) => {
    if (input.dealerId) {
      await suppress(tx, { scope: "dealer", dealerId: input.dealerId }, input.reason, input.source);
    }
    if (address) {
      await suppress(tx, { scope: "address", address }, input.reason, input.source);
    }
  });
}

/** Closes, for every buyer, each open thread with this dealer or to this address, with the reason. */
async function closeThreads(
  tx: Tx,
  target: { dealerId?: string | null | undefined; address?: string | undefined },
  reason: ThreadCloseReason,
): Promise<number> {
  const conditions = [];
  if (target.dealerId) {
    conditions.push(eq(dealerThreads.dealerId, target.dealerId));
  }
  if (target.address) {
    conditions.push(eq(dealerThreads.theirAddress, target.address));
  }
  if (conditions.length === 0) {
    return 0;
  }
  const closed = await tx
    .update(dealerThreads)
    .set({ status: "closed", closedAt: sql`now()`, closeReason: reason })
    .where(and(eq(dealerThreads.status, "open"), or(...conditions)))
    .returning({ id: dealerThreads.id });
  return closed.length;
}

/**
 * Reads the stored inbound email of a dealer.message event and, when its own first line is one of
 * the opt-out lines (src/dealers/no.ts), records the dealer's no: the sender's address and the
 * thread's dealer are suppressed for every buyer, its opt-ins withdrawn and its agreed address
 * cleared, and every open thread with that dealer or to that address closed, for every buyer,
 * with the reason; the thread it came in is marked with the reply. The buyer is not texted
 * (docs/dealers.md). Safe to run again for the same event.
 */
export async function applyOptOutReply(
  db: Db,
  input: { customerId: string; eventId: string },
): Promise<boolean> {
  return systemRun(db, async (tx) => {
    const [email] = await tx
      .select({
        id: dealerEmails.id,
        text: dealerEmails.text,
        from: dealerEmails.fromAddress,
        threadId: dealerThreads.id,
        dealerId: dealerThreads.dealerId,
        theirAddress: dealerThreads.theirAddress,
      })
      .from(dealerEmails)
      .innerJoin(
        dealerThreads,
        and(
          eq(dealerThreads.id, dealerEmails.threadId),
          eq(dealerThreads.customerId, dealerEmails.customerId),
        ),
      )
      .where(
        and(
          eq(dealerEmails.eventId, input.eventId),
          eq(dealerEmails.customerId, input.customerId),
          eq(dealerEmails.direction, "in"),
        ),
      )
      .limit(1);
    if (!email || !isOptOutReply(email.text)) {
      return false;
    }
    const source = { customerId: input.customerId, emailId: email.id };
    const sender = listAddress(email.from);
    if (sender) {
      await suppress(tx, { scope: "address", address: sender }, "opt_out", source);
    }
    // The no is about the thread's other side too, when a colleague answered from another
    // address: a thread with no dealer on the list has only its address to stop.
    if (email.theirAddress !== sender) {
      await suppress(tx, { scope: "address", address: email.theirAddress }, "opt_out", source);
    }
    if (email.dealerId) {
      await suppress(tx, { scope: "dealer", dealerId: email.dealerId }, "opt_out", source);
      await withdrawOptIns(tx, email.dealerId, "opt_out");
    }
    await closeThreads(tx, { dealerId: email.dealerId, address: sender }, "opt_out");
    await closeThreads(tx, { address: email.theirAddress }, "opt_out");
    await tx
      .update(dealerThreads)
      .set({ reply: "opt_out" })
      .where(and(eq(dealerThreads.id, email.threadId), isNull(dealerThreads.reply)));
    return true;
  });
}

/**
 * What a complaint or a permanent bounce about an address does: a complaint suppresses the address
 * and its dealer, withdraws the dealer's opt-ins and closes every open thread with either; a
 * permanent bounce suppresses the address only, clears it where it was the dealer's published or
 * agreed address, and closes the threads to it.
 */
async function actOnReport(
  tx: Tx,
  input: {
    kind: "bounce" | "complaint";
    address: string;
    dealerId: string | null;
    reportRef: string;
  },
): Promise<void> {
  const source = { reportRef: input.reportRef };
  const address = input.address.toLowerCase();
  if (input.kind === "complaint") {
    await suppress(tx, { scope: "address", address }, "complaint", source);
    if (input.dealerId) {
      await suppress(tx, { scope: "dealer", dealerId: input.dealerId }, "complaint", source);
      await withdrawOptIns(tx, input.dealerId, "complaint");
    }
    await closeThreads(tx, { dealerId: input.dealerId, address }, "complaint");
    return;
  }
  await suppress(tx, { scope: "address", address }, "bounce", source);
  await tx
    .update(dealers)
    .set({
      publishedAddress: null,
      addressKind: null,
      addressSourceUrl: null,
      addressVisible: null,
      addressTitle: null,
      addressFoundAt: null,
    })
    .where(eq(dealers.publishedAddress, address));
  const agreedBy = await tx
    .select({ id: dealers.id })
    .from(dealers)
    .where(eq(dealers.agreedAddress, address));
  for (const dealer of agreedBy) {
    await withdrawOptIns(tx, dealer.id, "bounce");
  }
  await closeThreads(tx, { address }, "bounce");
}

/** The stored outgoing email a report is about, by the provider's reference for the send. */
async function emailOfReport(tx: Tx, providerRef: string) {
  const [email] = await tx
    .select({
      id: dealerEmails.id,
      delivery: dealerEmails.delivery,
      to: dealerEmails.toAddress,
      dealerId: dealerThreads.dealerId,
    })
    .from(dealerEmails)
    .innerJoin(
      dealerThreads,
      and(
        eq(dealerThreads.id, dealerEmails.threadId),
        eq(dealerThreads.customerId, dealerEmails.customerId),
      ),
    )
    .where(and(eq(dealerEmails.direction, "out"), eq(dealerEmails.providerRef, providerRef)))
    .limit(1);
  return email;
}

/**
 * A report held back, matched another way: to a thread whose email had an unknown outcome (its
 * provider reference was never learned) and whose other side is among the addresses the report
 * names, or to a confirmation email sent to one of them. Says whether it matched anything.
 */
async function matchByRecipients(
  tx: Tx,
  report: { kind: "bounce" | "complaint"; recipients: readonly string[]; reportRef: string },
): Promise<boolean> {
  if (report.recipients.length === 0) {
    return false;
  }
  const threads = await tx
    .select({ address: dealerThreads.theirAddress, dealerId: dealerThreads.dealerId })
    .from(dealerThreads)
    .where(
      and(
        inArray(dealerThreads.theirAddress, [...report.recipients]),
        sql`exists (select 1 from ${actions} where ${actions.customerId} = ${dealerThreads.customerId}
          and ${actions.kind} = 'email.send' and ${actions.status} = 'unknown'
          and ${actions.payload} ->> 'threadId' = ${dealerThreads.id}::text)`,
      ),
    );
  const confirmations = await tx
    .select({ address: dealerOptins.designatedAddress, dealerId: dealerOptins.dealerId })
    .from(dealerOptins)
    .where(
      and(
        inArray(dealerOptins.designatedAddress, [...report.recipients]),
        inArray(dealerOptins.confirmation, ["sent", "unknown"]),
      ),
    );
  for (const match of [...threads, ...confirmations]) {
    await actOnReport(tx, {
      kind: report.kind,
      address: match.address,
      dealerId: match.dealerId,
      reportRef: report.reportRef,
    });
  }
  return threads.length + confirmations.length > 0;
}

/**
 * What the provider reported about one of our sends: a complaint or a permanent bounce is acted
 * on (actOnReport) and marked on the stored outgoing email, once; a temporary bounce changes
 * nothing. A report that matches no stored outgoing email (it came before the row was stored, or
 * is about a send whose outcome was unknown) is kept for a while, matched by its addresses at
 * once, and by its reference when the row is stored (applyPendingReports).
 */
export async function applyDeliveryReport(
  db: Db,
  provider: string,
  outcome: SendOutcome,
): Promise<"applied" | "held" | "ignored"> {
  if (outcome.kind === "bounce" && !outcome.permanent) {
    return "ignored";
  }
  const reportRef = `${provider}:${outcome.providerRef}`;
  const recipients = (outcome.recipients ?? []).filter(isSendableAddress).slice(0, 10);
  return systemRun(db, async (tx) => {
    const email = await emailOfReport(tx, reportRef);
    if (email) {
      await markAndAct(tx, email, outcome.kind, reportRef);
      return "applied";
    }
    const [held] = await tx
      .insert(dealerPendingReports)
      .values({
        provider,
        providerRef: outcome.providerRef,
        kind: outcome.kind,
        permanent: outcome.permanent,
        recipients,
        receivedAt: sql`now()`,
        expiresAt: sql`now() + ${REPORT_HOLD}::interval`,
      })
      .onConflictDoNothing()
      .returning({ id: dealerPendingReports.id });
    const matched = await matchByRecipients(tx, { kind: outcome.kind, recipients, reportRef });
    if (matched && held) {
      await tx
        .update(dealerPendingReports)
        .set({ appliedAt: sql`now()` })
        .where(eq(dealerPendingReports.id, held.id));
    }
    return matched ? "applied" : "held";
  });
}

async function markAndAct(
  tx: Tx,
  email: { id: string; delivery: string | null; to: string; dealerId: string | null },
  kind: "bounce" | "complaint",
  reportRef: string,
): Promise<void> {
  if (email.delivery === null) {
    await tx
      .update(dealerEmails)
      .set({ delivery: kind === "bounce" ? "bounced" : "complained" })
      .where(and(eq(dealerEmails.id, email.id), isNull(dealerEmails.delivery)));
  }
  await actOnReport(tx, { kind, address: email.to, dealerId: email.dealerId, reportRef });
}

/**
 * Applies every report held back that now matches a stored outgoing email, by its reference, and
 * removes those past their time. Housekeeping runs it, and the outbox right after it stores an
 * email as sent. With `providerRef`, only the reports about that one send are looked at.
 */
export async function applyPendingReports(
  db: Db,
  only?: { provider: string; providerRef: string },
): Promise<{ applied: number }> {
  return systemRun(db, async (tx) => {
    const held = await tx
      .select()
      .from(dealerPendingReports)
      .where(
        and(
          isNull(dealerPendingReports.appliedAt),
          gt(dealerPendingReports.expiresAt, sql`now()`),
          ...(only
            ? [
                eq(dealerPendingReports.provider, only.provider),
                eq(dealerPendingReports.providerRef, only.providerRef),
              ]
            : []),
        ),
      )
      .limit(100);
    let applied = 0;
    for (const report of held) {
      const reportRef = `${report.provider}:${report.providerRef}`;
      const email = await emailOfReport(tx, reportRef);
      let matched = email !== undefined;
      if (email) {
        await markAndAct(tx, email, report.kind, reportRef);
      } else {
        matched = await matchByRecipients(tx, {
          kind: report.kind,
          recipients: report.recipients,
          reportRef,
        });
      }
      if (matched) {
        applied += 1;
        await tx
          .update(dealerPendingReports)
          .set({ appliedAt: sql`now()` })
          .where(eq(dealerPendingReports.id, report.id));
      }
    }
    if (!only) {
      await tx.delete(dealerPendingReports).where(lt(dealerPendingReports.expiresAt, sql`now()`));
    }
    return { applied };
  });
}

// --- What Cameron reads -----------------------------------------------------------------------

export interface OpenItems {
  invites: { dealer: string; providerRef: string; createdAt: Date; expiresAt: Date }[];
  unconfirmed: {
    dealer: string;
    providerRef: string;
    door: OptInDoor;
    address: string;
    why: string;
  }[];
}

/** Why an opt-in is still unconfirmed, in fixed words, from its confirmation's state. */
function whyUnconfirmed(confirmation: string | null, linkLive: boolean | null): string {
  switch (confirmation) {
    case "pending":
      return "its confirmation email is waiting to be sent (the dealer channel must be on)";
    case "sending":
      return "its confirmation email is being sent";
    case "sent":
      return linkLive
        ? "its confirmation email was sent; waiting for the click"
        : "its confirmation link has expired: make a new invite, or confirm it by hand";
    case "failed":
      return "its confirmation email failed: make a new invite, or confirm it by hand";
    case "unknown":
      return "its confirmation email may not have gone out: make a new invite, or confirm it by hand";
    default:
      return "it waits to be confirmed by hand";
  }
}

/** Every invite still open, and every opt-in unconfirmed and why, for `npm run dealers -- list`. */
export async function openItems(db: Db): Promise<OpenItems> {
  return systemRun(db, async (tx) => {
    const invites = await tx
      .select({
        dealer: dealers.name,
        providerRef: dealers.providerRef,
        createdAt: dealerInvites.createdAt,
        expiresAt: dealerInvites.expiresAt,
      })
      .from(dealerInvites)
      .innerJoin(dealers, eq(dealers.id, dealerInvites.dealerId))
      .where(
        and(
          isNull(dealerInvites.usedAt),
          isNull(dealerInvites.withdrawnAt),
          gt(dealerInvites.expiresAt, sql`now()`),
        ),
      )
      .orderBy(asc(dealerInvites.createdAt));
    const unconfirmed = await tx
      .select({
        dealer: dealers.name,
        providerRef: dealers.providerRef,
        door: dealerOptins.door,
        address: dealerOptins.designatedAddress,
        confirmation: dealerOptins.confirmation,
        linkLive: sql<boolean | null>`${dealerOptins.confirmExpiresAt} > now()`,
      })
      .from(dealerOptins)
      .innerJoin(dealers, eq(dealers.id, dealerOptins.dealerId))
      .where(eq(dealerOptins.status, "unconfirmed"))
      .orderBy(asc(dealerOptins.createdAt));
    return {
      invites,
      unconfirmed: unconfirmed.map((row) => ({
        dealer: row.dealer,
        providerRef: row.providerRef,
        door: row.door,
        address: row.address,
        why: whyUnconfirmed(row.confirmation, row.linkLive),
      })),
    };
  });
}

/** One line of the counts: dealers by how they were reached, or by why not, and by site maker. */
export interface ReachCounts {
  /** Each dealer once, by how its latest look answered: reach, and the reason when not reachable. */
  byReach: { reach: string; reason: string | null; dealers: number }[];
  /** Of the dealers not reachable: how many have a form, and how many of those demand a phone. */
  notReachable: { dealers: number; withForm: number; formDemandsPhone: number };
  /** Of the dealers written to: by what came back, once a later piece classifies it. */
  writtenTo: { dealers: number; byReply: { reply: string; dealers: number }[] };
  /** The same three, by the maker of the dealer's site (unknown when no reading named one). */
  bySiteMaker: {
    siteMaker: string;
    dealers: number;
    notReachable: number;
    withForm: number;
    writtenTo: number;
    noReply: number;
    askedForCallOrText: number;
  }[];
}

/**
 * The counts Cameron named, readable on one screen: every dealer with a comparable car in any
 * buyer's pass or reach, by how it was reached or why not; of the not reachable, how many have a
 * form and how many of those demand a phone; of those written to, how many gave no reply and how
 * many asked for a call or a text; and all of it by the maker of the dealer's site. Owner role,
 * across buyers, and it names no buyer.
 */
export async function reachCounts(db: Db): Promise<ReachCounts> {
  return systemRun(db, async (tx) => {
    // Each dealer's latest look, whoever's pass it was.
    const latest = sql`(select distinct on (${passDealers.dealerId}) ${passDealers.dealerId} as dealer_id,
        ${passDealers.reach} as reach, ${passDealers.reachReason} as reason,
        ${passDealers.hasForm} as has_form, ${passDealers.formDemandsPhone} as demands_phone
      from ${passDealers} order by ${passDealers.dealerId}, ${passDealers.lookedAt} desc)`;
    const byReach = await rows<{ reach: string; reason: string | null; dealers: number }>(
      tx,
      sql`select l.reach, l.reason, count(*)::int as dealers from ${latest} l
        group by l.reach, l.reason order by l.reach, l.reason`,
    );
    const [notReachable] = await rows<{
      dealers: number;
      with_form: number;
      demands_phone: number;
    }>(
      tx,
      sql`select count(*)::int as dealers,
          count(*) filter (where l.has_form = 'yes')::int as with_form,
          count(*) filter (where l.has_form = 'yes' and l.demands_phone = 'yes')::int as demands_phone
        from ${latest} l where l.reach = 'not_reachable'`,
    );
    // A dealer written to is one with a thread of a pass; its reply is the latest classified.
    const written = sql`(select distinct on (${dealerThreads.dealerId}) ${dealerThreads.dealerId} as dealer_id,
        coalesce(${dealerThreads.reply}, 'not classified yet') as reply
      from ${dealerThreads} where ${dealerThreads.dealerId} is not null
      order by ${dealerThreads.dealerId}, ${dealerThreads.reply} is null, ${dealerThreads.createdAt} desc)`;
    const byReply = await rows<{ reply: string; dealers: number }>(
      tx,
      sql`select w.reply, count(*)::int as dealers from ${written} w group by w.reply order by w.reply`,
    );
    const bySiteMaker = await rows<{
      site_maker: string;
      dealers: number;
      not_reachable: number;
      with_form: number;
      written_to: number;
      no_reply: number;
      asked: number;
    }>(
      tx,
      sql`select coalesce(d.site_maker, 'unknown') as site_maker,
          count(distinct d.id)::int as dealers,
          count(distinct d.id) filter (where l.reach = 'not_reachable')::int as not_reachable,
          count(distinct d.id) filter (where l.reach = 'not_reachable' and l.has_form = 'yes')::int as with_form,
          count(distinct d.id) filter (where w.dealer_id is not null)::int as written_to,
          count(distinct d.id) filter (where w.reply = 'no_reply')::int as no_reply,
          count(distinct d.id) filter (where w.reply in ('asked_for_phone_or_call', 'asked_to_text'))::int as asked
        from ${dealers} d
        left join ${latest} l on l.dealer_id = d.id
        left join ${written} w on w.dealer_id = d.id
        where l.dealer_id is not null or w.dealer_id is not null
        group by 1 order by 1`,
    );
    return {
      byReach,
      notReachable: {
        dealers: notReachable?.dealers ?? 0,
        withForm: notReachable?.with_form ?? 0,
        formDemandsPhone: notReachable?.demands_phone ?? 0,
      },
      writtenTo: {
        dealers: byReply.reduce((total, row) => total + row.dealers, 0),
        byReply,
      },
      bySiteMaker: bySiteMaker.map((row) => ({
        siteMaker: row.site_maker,
        dealers: row.dealers,
        notReachable: row.not_reachable,
        withForm: row.with_form,
        writtenTo: row.written_to,
        noReply: row.no_reply,
        askedForCallOrText: row.asked,
      })),
    };
  });
}

/** The rows of a plain query, whichever driver ran it. */
async function rows<Row>(tx: Tx, query: SQL): Promise<Row[]> {
  const result: unknown = await tx.execute(query);
  return (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Row[];
}
