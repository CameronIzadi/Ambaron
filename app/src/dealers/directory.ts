// Ambaron's own list of dealers and their no (docs/dealers.md, "The dealer list"). Every write to
// the list, the do-not-contact record, the invites, the opt-ins, the receipts of what was sent and
// the reports held back is here, as the owner role: the run role may read only the routing facts
// of the list and of the record, and has no right on the rest. That is why this file is among
// those allowed systemRun (test/architecture.test.ts).
//
// A dealer comes onto the list when a buyer's pass, or a buyer's request for the reach, names it,
// or when Cameron invites it. Its agreed address comes through one of three doors (its invite
// link, a reply Cameron logs, a yes in a buyer's thread) and is used for nobody until it is
// confirmed: by the dealer's own click on its confirmation email, by Cameron at a terminal, or,
// for a yes in a thread, on the record. No code here sends an invitation: Cameron writes to
// dealers himself. The one email this file sends is the confirmation.
//
// What decides for every buyer rests on what code itself recorded: a dealer's no is read from the
// router's stored event (which no run can change), and a provider's report is matched against
// the receipts owner-role code wrote when it sent (dealer_send_receipts), never against a row a
// run could have written. Every step that writes a no, or moves an invite or an opt-in, takes its
// locks in the one order of src/dealers/locks.ts.

import { timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { DefiniteFailure } from "../channels/types.js";
import { cleanLabel } from "../core/clean.js";
import { idempotencyKey, newToken, sha256Hex } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import {
  dealerEmails,
  dealerFutureQuestions,
  dealerInvites,
  dealerOptins,
  dealerPendingReports,
  dealerSendReceipts,
  dealerSuppressionSources,
  dealerSuppressions,
  dealers,
  dealerThreads,
  type OptInDoor,
  passDealers,
  type StoredFormField,
  type ThreadCloseReason,
} from "../db/schema/pass.js";
import { actions, events } from "../db/schema.js";
import { systemRun } from "../db/scope.js";
import { DealerMessage } from "../events/types.js";
import { cleanListingAddress, websiteHost } from "../listings/desk.js";
import { tellOwner } from "../owner/tell.js";
import { cleanMailText } from "./clean-mail.js";
import { lockDealerKeys } from "./locks.js";
import type { MailServerCheck, MailServers } from "./mail-servers.js";
import { holdsOptOutPhrase, isOptOutReply } from "./no.js";
import { type DealerRecord, isSuppressed } from "./reach.js";
import { authFactsOf, domainOf, isDealershipSender } from "./sender.js";
import type { SendOutcome } from "./ses-inbound.js";
import type { SiteReading } from "./site.js";
import { type DealerEmailAdapter, isSendableAddress } from "./types.js";

/** Where the going-live stream's pages answer an invite link and a confirmation link. */
export const DEALER_INVITE_PATH = "/dealer-invite/";
export const DEALER_CONFIRM_PATH = "/dealer-confirm/";

/** A token as newToken makes one: URL-safe. */
const TOKEN = /^[A-Za-z0-9_-]{20,100}$/;
/**
 * What is looked up for a token that is not in a token's form, so that a malformed token takes the
 * same path as an unknown one: no stored hash is this, since every stored one is of a random token.
 */
const DUMMY_HASH = sha256Hex("not a token of ours");
const NAME_MAX = 100;
const EVIDENCE_MAX = 4_000;
const TITLE_MAX = 120;
const SITE_MAKER_MAX = 60;
const FIELD_LABEL_MAX = 40;
const FIELDS_MAX = 40;
/** How long a report is kept: until then it is matched, and it is the key a replay conflicts on. */
const REPORT_HOLD = "7 days";
/**
 * How long a report waits before it is matched by its addresses alone: the time in which the send
 * it is about could still settle and record its reference. A send still "sending" past this was
 * cut off by a crash, and is taken as unknown.
 */
const SETTLE = "15 minutes";
/** A claim of a held report older than this was cut off, and the report may be claimed again. */
const CLAIM_STALE = "5 minutes";
/** A confirmation still pending this long after it was recorded is not sent, as an approved action is not. */
const CONFIRMATION_CUTOFF = "6 hours";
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

/**
 * What the invite page's door needs to know of the settings: our own mail domain, on which no
 * designated address is taken, and DEALER_CONFIRM_OTHER_DOMAIN. The app hands the page these
 * functions bound to its settings (Ambaron.dealerInvitePage in src/app.ts).
 */
export interface InviteDoorSettings {
  /** DEALER_EMAIL_DOMAIN, when the dealer channel has one. */
  ourMailDomain?: string | undefined;
  /**
   * DEALER_CONFIRM_OTHER_DOMAIN: with "hold", the confirmation of an address on another domain
   * than the invited address's and the website's is held for Cameron when the yes is recorded,
   * as housekeeping would hold it. Left out, "send", the setting's default.
   */
  otherDomain?: "send" | "hold" | undefined;
  /**
   * Whether the dealer channel is on, so housekeeping sends a confirmation recorded. Left out,
   * false: the answer then never says one will be sent.
   */
  channelOn?: boolean | undefined;
}

/**
 * What became of the confirmation email when an invite was accepted, from what acceptDealerInvite
 * itself wrote: "queued", recorded and the dealer channel will send it; "held", the address is on
 * another domain and DEALER_CONFIRM_OTHER_DOMAIN=hold keeps it for the owner; "channel_off",
 * recorded and nothing is sent until dealer email is on.
 */
export type InviteConfirmation = "queued" | "held" | "channel_off";

const INVALID = { status: "invalid" } as const;

/** A token's hash, or the fixed dummy's for anything that is not a token. */
function hashOf(token: unknown): string {
  return typeof token === "string" && TOKEN.test(token) ? sha256Hex(token) : DUMMY_HASH;
}

/** Two hashes compared in constant time. */
function sameHash(stored: string, given: string): boolean {
  const a = Buffer.from(stored, "hex");
  const b = Buffer.from(given, "hex");
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

/** A person's name or role as given on the page or in a reply, made safe to keep. */
function personText(value: unknown): string {
  return cleanLabel(value, NAME_MAX);
}

/** An address as the list keeps it: trimmed, lower case, and one this channel writes to. */
export function listAddress(value: unknown): string | undefined {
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

/**
 * Whether an address is on the same domain as the invited address or as the dealer's website:
 * exactly the same domain, compared lower case, with a leading "www." of the website left out.
 */
export function onVouchedDomain(
  address: string,
  invitedAddress: string | null | undefined,
  website: string | null | undefined,
): boolean {
  const domain = domainOf(address);
  if (domain === "") {
    return false;
  }
  if (invitedAddress && domainOf(invitedAddress) === domain) {
    return true;
  }
  return website ? websiteHost(website) === domain : false;
}

// --- The list itself --------------------------------------------------------------------------

type NewDealer = { provider: string; providerRef: string; name: string; website: string | null };

/** ensureDealer, in a transaction the caller holds. */
async function ensureDealerIn(tx: Tx, input: NewDealer): Promise<DealerRecord> {
  const name = cleanLabel(input.name, NAME_MAX + 20) || input.providerRef;
  const website = input.website === null ? null : cleanListingAddress(input.website);
  const [row] = await tx
    .insert(dealers)
    .values({ provider: input.provider, providerRef: input.providerRef, name, website })
    .onConflictDoUpdate({
      target: [dealers.provider, dealers.providerRef],
      set: { name, website },
    })
    .returning();
  if (!row) {
    throw new Error("the dealer could not be stored");
  }
  return row;
}

/**
 * Puts a dealer on the list, or finds it there, by the listings provider's id for it, keeping
 * the provider's name and website for it current and nothing more of the provider's data.
 */
export async function ensureDealer(db: Db, input: NewDealer): Promise<DealerRecord> {
  return systemRun(db, (tx) => ensureDealerIn(tx, input));
}

/** A dealer on the list by the provider's id, as the owner reads it. */
export async function dealerOf(
  db: Db,
  provider: string,
  providerRef: string,
): Promise<DealerRecord | undefined> {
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
 * With `claim`, the reading is stored only while the claim on reading the site (the reach's,
 * src/billing/pass-reach.ts) is still this token's, still live, for that website, and (`live`)
 * before the claimant's own deadline. True when it was stored.
 *
 * An address is kept with what one MX lookup of its domain answered (`mailServers`, asked before
 * the transaction opens, so no lock is held across it): only "accepts" lets it be used (reachOf).
 * A lookup that failed is "not_known", never a no; when the same address is already stored with
 * an answer, that answer and its day are kept.
 */
export async function storeSiteReading(
  db: Db,
  dealerId: string,
  reading: SiteReading,
  options: {
    mailServers: MailServers;
    claim?: { token: string; website: string; live?: () => boolean };
  },
): Promise<boolean> {
  const claim = options.claim;
  const address = reading.address ? listAddress(reading.address.address) : undefined;
  const sourceUrl = reading.address ? cleanListingAddress(reading.address.sourceUrl) : null;
  const kind = reading.address?.kind;
  const keptAddress =
    address && sourceUrl && (kind === "role" || kind === "internet_sales_staff")
      ? {
          publishedAddress: address,
          addressKind: kind,
          addressSourceUrl: sourceUrl,
          // The reader takes only an address a visitor can see.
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
          label: field.label === null ? null : cleanLabel(field.label, FIELD_LABEL_MAX) || null,
          required: field.required === true,
        })),
        formChallenge: reading.form?.challenge === true,
        formComplete:
          reading.form?.complete === true && (reading.form?.fields.length ?? 0) <= FIELDS_MAX,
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
  // The one lookup, outside any transaction.
  const mail: MailServerCheck | undefined = keptAddress
    ? await options.mailServers.check(domainOf(keptAddress.publishedAddress))
    : undefined;
  return systemRun(db, async (tx) => {
    // The dealer's lock first (src/dealers/locks.ts): a no or a thread's opening for this dealer
    // never sees half of a reading.
    await lockDealerKeys(tx, { dealerIds: [dealerId] });
    // A lookup that failed leaves an earlier answer for the same address as it was.
    const [before] =
      mail === "not_known" && keptAddress
        ? await tx
            .select({ address: dealers.publishedAddress, mail: dealers.addressMail })
            .from(dealers)
            .where(eq(dealers.id, dealerId))
        : [];
    const keepEarlier =
      before?.address === keptAddress?.publishedAddress &&
      before?.mail !== null &&
      before?.mail !== undefined &&
      before.mail !== "not_known";
    const keptMail = keptAddress
      ? keepEarlier
        ? {}
        : { addressMail: mail ?? "not_known", addressMailCheckedAt: sql`now()` }
      : undefined;
    const keptAddressWithMail = keptAddress ? { ...keptAddress, ...keptMail } : undefined;
    // The claimant's own deadline, asked at the moment of writing.
    if (claim?.live && !claim.live()) {
      return false;
    }
    // A reading made under a claim is kept only while that claim is still this reader's, still
    // live, and for the website that was claimed: a late reader changes nothing.
    const owned = claim
      ? and(
          eq(dealers.siteClaimToken, claim.token),
          sql`${dealers.siteClaimedUntil} > now()`,
          eq(dealers.website, claim.website),
        )
      : undefined;
    const stored = await tx
      .update(dealers)
      .set({
        siteState: reading.state,
        siteRefusedStep: reading.state === "refused" ? step : null,
        siteReadAt: reading.readAt,
        ...(siteMaker ? { siteMaker } : {}),
        // A site read from start to end is the latest word on its address and its form.
        ...(read
          ? (keptAddressWithMail ?? {
              publishedAddress: null,
              addressKind: null,
              addressSourceUrl: null,
              addressVisible: null,
              addressTitle: null,
              addressFoundAt: null,
              addressMail: null,
              addressMailCheckedAt: null,
            })
          : (keptAddressWithMail ?? {})),
        ...(read
          ? {
              ...(keptForm ?? {
                formUrl: null,
                formFields: null,
                formChallenge: null,
                formComplete: null,
                formFoundAt: null,
              }),
              formByScript: reading.formByScript === true,
            }
          : (keptForm ?? {})),
      })
      .where(owned ? and(eq(dealers.id, dealerId), owned) : eq(dealers.id, dealerId))
      .returning({ id: dealers.id });
    return stored.length > 0;
  });
}

/** Whether the dealer itself said no, as the owner asks it. */
export function isDealerSuppressed(db: Db, dealerId: string): Promise<boolean> {
  return systemRun(db, (tx) => isSuppressed(tx, { dealerId }));
}

// --- Invites, by Cameron's command ------------------------------------------------------------

/** Why an invite was not made, in fixed words the command prints. */
export const INVITE_REFUSED = {
  suppressed: "the dealer asked not to be contacted",
  address: "the address to invite is not one Ambaron can send to",
} as const;

export type InviteMade =
  | {
      /** made: the store's first link. replaced: an open link was replaced and no longer works. */
      status: "made" | "replaced";
      link: string;
      dealershipName: string;
      expiresAt: Date;
    }
  | { status: "already_opted_in"; dealershipName: string; agreedAddress: string }
  | { status: "refused"; reason: (typeof INVITE_REFUSED)[keyof typeof INVITE_REFUSED] };

/**
 * One invite, in a transaction the caller holds, the dealer's lock taken first and then the
 * invites' rows. A dealer that already opted in gets none unless `again`.
 */
async function inviteIn(
  tx: Tx,
  input: {
    dealerId: string;
    invitedAddress: string;
    days: number;
    baseUrl: string;
    again: boolean;
  },
): Promise<InviteMade> {
  const invited = listAddress(input.invitedAddress);
  if (!invited) {
    return { status: "refused", reason: INVITE_REFUSED.address };
  }
  await lockDealerKeys(tx, { dealerIds: [input.dealerId] });
  const [dealer] = await tx
    .select({ name: dealers.name, agreedAddress: dealers.agreedAddress })
    .from(dealers)
    .where(eq(dealers.id, input.dealerId));
  if (!dealer) {
    throw new Error("no such dealer on the list");
  }
  if (await isSuppressed(tx, { dealerId: input.dealerId })) {
    return { status: "refused", reason: INVITE_REFUSED.suppressed };
  }
  if (dealer.agreedAddress && !input.again) {
    return {
      status: "already_opted_in",
      dealershipName: dealer.name,
      agreedAddress: dealer.agreedAddress,
    };
  }
  const open = await tx
    .update(dealerInvites)
    .set({ withdrawnAt: sql`now()` })
    .where(
      and(
        eq(dealerInvites.dealerId, input.dealerId),
        isNull(dealerInvites.usedAt),
        isNull(dealerInvites.withdrawnAt),
        gt(dealerInvites.expiresAt, sql`now()`),
      ),
    )
    .returning({ id: dealerInvites.id });
  // An expired invite still unused is closed too, so the one-live index holds; it was no link.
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
  const token = newToken();
  const [made] = await tx
    .insert(dealerInvites)
    .values({
      dealerId: input.dealerId,
      tokenHash: sha256Hex(token),
      invitedAddress: invited,
      expiresAt: sql`now() + make_interval(days => ${input.days}::int)`,
    })
    .returning({ expiresAt: dealerInvites.expiresAt });
  if (!made) {
    throw new Error("the invite could not be stored");
  }
  return {
    status: open.length > 0 ? "replaced" : "made",
    link: `${input.baseUrl.replace(/\/+$/, "")}${DEALER_INVITE_PATH}${token}`,
    dealershipName: dealer.name,
    expiresAt: made.expiresAt,
  };
}

/**
 * Makes an invite link for one dealer, for Cameron to paste into his own email to the address he
 * names (kept with the invite as evidence of who was invited). Only the token's hash is kept, and
 * nothing about the dealer is in the link. One live invite a dealer: an earlier one still open is
 * withdrawn and no longer works, and the answer says so. A dealer that said no gets none; one that
 * has already opted in gets none unless `again`.
 */
export async function makeInvite(
  db: Db,
  input: {
    dealerId: string;
    invitedAddress: string;
    days: number;
    baseUrl: string;
    again?: boolean;
  },
): Promise<InviteMade> {
  return systemRun(db, (tx) => inviteIn(tx, { ...input, again: input.again === true }));
}

/** Thrown inside the transaction of a file of invites to roll the whole of it back. */
export class InviteFileRefused extends Error {
  override readonly name = "InviteFileRefused";
  constructor(
    readonly index: number,
    readonly made: InviteMade,
  ) {
    super("an invite of the file was refused");
  }
}

/**
 * The invites of a file, all or none, in one transaction: every dealer row and every invite is
 * written there, and any refusal (a no, an opt-in already made without `again`) or failure rolls
 * the whole of it back. The links exist for the caller only once this returns, after the commit.
 * `beforeWrite` is for tests: it runs inside the transaction, after the checks of the file and
 * before the first write.
 */
export async function makeInvites(
  db: Db,
  items: readonly (NewDealer & { invitedAddress: string })[],
  options: {
    days: number;
    baseUrl: string;
    again?: boolean;
    beforeWrite?: (tx: Tx) => Promise<void>;
  },
): Promise<InviteMade[]> {
  return systemRun(db, async (tx) => {
    await options.beforeWrite?.(tx);
    const made: InviteMade[] = [];
    for (const [index, item] of items.entries()) {
      const dealer = await ensureDealerIn(tx, item);
      const one = await inviteIn(tx, {
        dealerId: dealer.id,
        invitedAddress: item.invitedAddress,
        days: options.days,
        baseUrl: options.baseUrl,
        again: options.again === true,
      });
      if (one.status === "refused" || one.status === "already_opted_in") {
        throw new InviteFileRefused(index, one);
      }
      made.push(one);
    }
    return made;
  });
}

/** Which dealership an invite is for. Unknown, expired, used and withdrawn all answer "invalid": the page says nothing of which. */
export async function readDealerInvite(
  db: Db,
  token: string,
): Promise<{ status: "valid"; dealershipName: string; expiresAt: Date } | { status: "invalid" }> {
  const hash = hashOf(token);
  const [row] = await systemRun(db, (tx) =>
    tx
      .select({
        tokenHash: dealerInvites.tokenHash,
        name: dealers.name,
        expiresAt: dealerInvites.expiresAt,
        usable: sql<boolean>`${dealerInvites.usedAt} is null and ${dealerInvites.withdrawnAt} is null and ${dealerInvites.expiresAt} > now()`,
      })
      .from(dealerInvites)
      .innerJoin(dealers, eq(dealers.id, dealerInvites.dealerId))
      .where(eq(dealerInvites.tokenHash, hash))
      .limit(1),
  );
  // Every answer takes the lookup's path; the stored hash is compared in constant time after it.
  const valid = row !== undefined && sameHash(row.tokenHash, hash) && row.usable === true;
  return valid && row
    ? { status: "valid", dealershipName: row.name, expiresAt: row.expiresAt }
    : INVALID;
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
  settings: InviteDoorSettings = {},
): Promise<
  | { status: "accepted"; confirmation: InviteConfirmation }
  | { status: "invalid" }
  | { status: "refused"; reason: DealerOptInRefusal } // fixed words the page can show; the invite is NOT used up
> {
  const hash = hashOf(input.token);
  return systemRun(db, async (tx) => {
    // The dealer's lock first, then the invite's row (src/dealers/locks.ts): two submissions of
    // one invite take turns, and a replacement of the invite and an acceptance cannot cross.
    const [peek] = await tx
      .select({ dealerId: dealerInvites.dealerId })
      .from(dealerInvites)
      .where(eq(dealerInvites.tokenHash, hash))
      .limit(1);
    await lockDealerKeys(tx, { dealerIds: [peek?.dealerId] });
    const [invite] = await tx
      .select({
        id: dealerInvites.id,
        tokenHash: dealerInvites.tokenHash,
        dealerId: dealerInvites.dealerId,
        invitedAddress: dealerInvites.invitedAddress,
        usable: sql<boolean>`${dealerInvites.usedAt} is null and ${dealerInvites.withdrawnAt} is null and ${dealerInvites.expiresAt} > now()`,
        website: dealers.website,
      })
      .from(dealerInvites)
      .innerJoin(dealers, eq(dealers.id, dealerInvites.dealerId))
      .where(eq(dealerInvites.tokenHash, hash))
      .limit(1)
      .for("update", { of: dealerInvites });
    if (!invite || !sameHash(invite.tokenHash, hash) || invite.usable !== true) {
      return INVALID;
    }
    const name = personText(input.agreedByName);
    const role = personText(input.agreedByRole);
    if (name === "" || role === "") {
      return { status: "refused", reason: OPT_IN_REFUSED.missing } as const;
    }
    const address = listAddress(input.designatedAddress);
    // An address on our own mail domain is ours, never a dealer's: refused before anything is used.
    const ours =
      address !== undefined &&
      settings.ourMailDomain !== undefined &&
      domainOf(address) === settings.ourMailDomain.toLowerCase();
    if (!address || ours) {
      return { status: "refused", reason: OPT_IN_REFUSED.address } as const;
    }
    await lockDealerKeys(tx, { addresses: [address] });
    if (await isSuppressed(tx, { dealerId: invite.dealerId, address })) {
      return { status: "refused", reason: OPT_IN_REFUSED.suppressed } as const;
    }
    const otherDomain = !onVouchedDomain(address, invite.invitedAddress, invite.website);
    const [stored] = await tx
      .insert(dealerOptins)
      .values({
        dealerId: invite.dealerId,
        door: "invite",
        inviteId: invite.id,
        designatedAddress: address,
        agreedByName: name,
        agreedByRole: role,
        agreedAt: sql`now()`,
        evidence: evidenceText(input.evidence),
        otherDomain,
        status: "unconfirmed",
        // Recorded before it is sent, in the same step as the yes: housekeeping sends it once.
        // One on another domain with DEALER_CONFIRM_OTHER_DOMAIN=hold is held here, as
        // housekeeping would hold it, so the answer below says what was written.
        confirmation: otherDomain && settings.otherDomain === "hold" ? "held" : "pending",
      })
      .returning({ confirmation: dealerOptins.confirmation });
    await tx
      .update(dealerInvites)
      .set({ usedAt: sql`now()` })
      .where(eq(dealerInvites.id, invite.id));
    const confirmation: InviteConfirmation =
      stored?.confirmation === "held"
        ? "held"
        : settings.channelOn === true
          ? "queued"
          : "channel_off";
    return { status: "accepted", confirmation } as const;
  });
}

/**
 * Which dealership and address a confirmation link is for, read only, for the page the link opens
 * (its GET): it confirms nothing and writes nothing. The address is given because whoever holds the
 * token got it at that address. A token that would not confirm, for whatever reason (unknown,
 * used, expired, withdrawn, never sent, or the dealer or the address has said no since), answers
 * "invalid", one answer for all, as confirmDealerAddress would refuse it. Looked up by its hash.
 */
export async function readDealerConfirmation(
  db: Db,
  token: string,
): Promise<
  | { status: "valid"; dealershipName: string; address: string; expiresAt: Date }
  | { status: "invalid" }
> {
  const hash = hashOf(token);
  return systemRun(db, async (tx) => {
    const [row] = await tx
      .select({
        tokenHash: dealerOptins.confirmTokenHash,
        dealerId: dealerOptins.dealerId,
        address: dealerOptins.designatedAddress,
        status: dealerOptins.status,
        confirmation: dealerOptins.confirmation,
        expiresAt: dealerOptins.confirmExpiresAt,
        live: sql<boolean>`${dealerOptins.confirmExpiresAt} > now()`,
        name: dealers.name,
      })
      .from(dealerOptins)
      .innerJoin(dealers, eq(dealers.id, dealerOptins.dealerId))
      .where(eq(dealerOptins.confirmTokenHash, hash))
      .limit(1);
    // Every answer takes the lookup's path; the stored hash is compared in constant time after it.
    if (
      row?.status !== "unconfirmed" ||
      !sameHash(row.tokenHash ?? "", hash) ||
      (row.confirmation !== "sent" && row.confirmation !== "unknown") ||
      row.live !== true ||
      row.expiresAt === null ||
      (await isSuppressed(tx, { dealerId: row.dealerId, address: row.address }))
    ) {
      return INVALID;
    }
    return {
      status: "valid",
      dealershipName: row.name,
      address: row.address,
      expiresAt: row.expiresAt,
    } as const;
  });
}

/** The click on the confirmation email's link. The page must call it from a button's POST, never from the GET of the link, so a mail scanner that opens links cannot confirm. */
export async function confirmDealerAddress(
  db: Db,
  token: string,
): Promise<{ status: "confirmed"; dealershipName: string } | { status: "invalid" }> {
  const hash = hashOf(token);
  return systemRun(db, async (tx) => {
    const [peek] = await tx
      .select({ dealerId: dealerOptins.dealerId, address: dealerOptins.designatedAddress })
      .from(dealerOptins)
      .where(eq(dealerOptins.confirmTokenHash, hash))
      .limit(1);
    await lockDealerKeys(tx, { dealerIds: [peek?.dealerId], addresses: [peek?.address] });
    const [row] = await tx
      .select({
        id: dealerOptins.id,
        tokenHash: dealerOptins.confirmTokenHash,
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
      .where(eq(dealerOptins.confirmTokenHash, hash))
      .limit(1)
      .for("update", { of: dealerOptins });
    // The link went out only once the confirmation was claimed for sending; one whose outcome
    // was unknown may have arrived, so its click counts too.
    if (
      row?.status !== "unconfirmed" ||
      !sameHash(row.tokenHash ?? "", hash) ||
      (row.confirmation !== "sent" && row.confirmation !== "unknown") ||
      row.live !== true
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
 * the dealer had agreed to before (that one is withdrawn as replaced). The caller holds the
 * dealer's lock.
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

/** Why a logged reply was not recorded, in fixed words the command prints. */
export const LOG_REPLY_REFUSED = {
  from: "the address the reply came from is not an email address",
} as const;

export type ReplyLogged =
  | {
      status: "recorded";
      address: string;
      /** pending: its confirmation email goes by itself; held: it waits for Cameron. */
      confirmation: "pending" | "held";
      /** Why it waits, in fixed words, when it waits. */
      why: string | null;
      otherDomain: boolean;
    }
  | { status: "refused"; reason: DealerOptInRefusal | (typeof LOG_REPLY_REFUSED)["from"] };

/** Why a logged reply's confirmation waits for Cameron, in fixed words list and the command show. */
export const REPLY_HELD = {
  noInvite:
    "no invite was made for this store, so nothing is sent by itself: send the store its invite link so that it names the address on the page, or confirm it by hand",
  otherDomain:
    "the address is on neither the invited address's domain nor the dealer's website's, so nothing is sent by itself: send the store its invite link so that it names the address on the page, or confirm it by hand",
} as const;

/**
 * The second door: a dealer answered Cameron's own email with a yes and an address, and he
 * records it by hand (`npm run dealers -- log-reply`). It does not confirm. It stores the opt-in as
 * unconfirmed, with the reply's words as evidence (stored, and read for nothing), and records one
 * confirmation email to the designated address, which goes by itself only when that address is on
 * the domain of the address the store's latest invite was sent to (its `--to`), or of the dealer's
 * website. The reply's own sender is stored as evidence and decides nothing: whoever writes a reply
 * chose their own sender. Otherwise, and when the store has no invite, the confirmation waits
 * ("held") for Cameron, and list says why.
 */
export async function logReply(
  db: Db,
  input: {
    dealerId: string;
    address: string;
    from: string;
    name: string;
    role: string;
    at: Date;
    words: string;
  },
): Promise<ReplyLogged> {
  const address = listAddress(input.address);
  const from = listAddress(input.from);
  const name = personText(input.name);
  const role = personText(input.role);
  if (!address) {
    return { status: "refused", reason: OPT_IN_REFUSED.address };
  }
  if (!from) {
    return { status: "refused", reason: LOG_REPLY_REFUSED.from };
  }
  if (name === "" || role === "") {
    return { status: "refused", reason: OPT_IN_REFUSED.missing };
  }
  if (Number.isNaN(input.at.getTime())) {
    throw new Error("the time of the reply is not a time");
  }
  return systemRun(db, async (tx) => {
    await lockDealerKeys(tx, { dealerIds: [input.dealerId], addresses: [address] });
    if (await isSuppressed(tx, { dealerId: input.dealerId, address })) {
      return { status: "refused", reason: OPT_IN_REFUSED.suppressed } as const;
    }
    const [dealer] = await tx
      .select({ website: dealers.website })
      .from(dealers)
      .where(eq(dealers.id, input.dealerId));
    const [invite] = await tx
      .select({ id: dealerInvites.id, invitedAddress: dealerInvites.invitedAddress })
      .from(dealerInvites)
      .where(eq(dealerInvites.dealerId, input.dealerId))
      .orderBy(desc(dealerInvites.createdAt))
      .limit(1);
    const vouched = invite
      ? onVouchedDomain(address, invite.invitedAddress, dealer?.website)
      : false;
    const confirmation = vouched ? "pending" : "held";
    await tx.insert(dealerOptins).values({
      dealerId: input.dealerId,
      door: "logged_reply",
      inviteId: invite?.id ?? null,
      designatedAddress: address,
      replyFrom: from,
      agreedByName: name,
      agreedByRole: role,
      agreedAt: input.at,
      evidence: evidenceText(input.words),
      otherDomain: !onVouchedDomain(address, invite?.invitedAddress, dealer?.website),
      status: "unconfirmed",
      confirmation,
    });
    return {
      status: "recorded",
      address,
      confirmation,
      why: vouched ? null : invite ? REPLY_HELD.otherDomain : REPLY_HELD.noInvite,
      otherDomain: !onVouchedDomain(address, invite?.invitedAddress, dealer?.website),
    } as const;
  });
}

/** A stored dealer email's event, as the router stored it: what no run can change. */
const StoredEvent = DealerMessage.extend({ subject: z.string(), text: z.string() });

/** The router's stored event of an inbound dealer email, by the email's event, as the owner reads it. */
async function storedEvent(tx: Tx, customerId: string, eventId: string) {
  const [event] = await tx
    .select({ payload: events.payload, receivedAt: events.receivedAt })
    .from(events)
    .where(
      and(
        eq(events.id, eventId),
        eq(events.customerId, customerId),
        eq(events.type, "dealer.message"),
      ),
    )
    .limit(1);
  if (!event) {
    return undefined;
  }
  const parsed = StoredEvent.safeParse(event.payload);
  return parsed.success ? { ...parsed.data, receivedAt: event.receivedAt } : undefined;
}

/**
 * Marks one outgoing email of a thread as the one that put the fixed question to its dealer:
 * whether future requests may come to that address. The piece that writes the question calls this
 * in the step that stores the email. One a thread; false when the thread has one already, or the
 * email is not an outgoing email of a dealer's thread of this buyer.
 */
export async function markFutureQuestion(
  db: Db,
  input: { customerId: string; emailId: string },
): Promise<boolean> {
  return systemRun(db, async (tx) => {
    const [email] = await tx
      .select({
        threadId: dealerEmails.threadId,
        direction: dealerEmails.direction,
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
    if (email?.direction !== "out" || !email.dealerId) {
      return false;
    }
    const [marked] = await tx
      .insert(dealerFutureQuestions)
      .values({
        customerId: input.customerId,
        threadId: email.threadId,
        emailId: input.emailId,
        dealerId: email.dealerId,
        askedAt: sql`now()`,
      })
      .onConflictDoNothing()
      .returning({ id: dealerFutureQuestions.id });
    if (marked) {
      await tx
        .update(dealers)
        .set({ askedAboutFutureAt: sql`now()` })
        .where(and(eq(dealers.id, email.dealerId), isNull(dealers.askedAboutFutureAt)));
    }
    return marked !== undefined;
  });
}

/**
 * Whether a reply about to be recorded in this thread asks its dealer the one question about
 * future requests (FUTURE_REQUESTS_PARAGRAPH in src/dealers/reply-wording.ts), decided by code
 * alone, as the owner, under the dealer's lock (taken here, after the buyer's, which the caller
 * holds): the thread has a dealer on the list; that dealer has no agreed address and no opt-in
 * waiting for its confirmation; it was never asked (dealers.asked_about_future_at, and no question
 * marked in any thread); and no email that asks it is approved, being sent or sent in any thread
 * of that dealer, whichever buyer's. A sent one counts until its mark is written, so a second
 * buyer's run replying to the same dealer at once finds the first's and does not ask again. An
 * email whose outcome was unknown, or that failed, does not count: after an unknown send a dealer
 * may be asked a second time (a known limit).
 */
export async function futureQuestionDue(
  tx: Tx,
  input: { customerId: string; threadId: string },
): Promise<boolean> {
  const [thread] = await tx
    .select({ dealerId: dealerThreads.dealerId, counterparty: dealerThreads.counterparty })
    .from(dealerThreads)
    .where(
      and(eq(dealerThreads.id, input.threadId), eq(dealerThreads.customerId, input.customerId)),
    )
    .limit(1);
  if (!thread?.dealerId || thread.counterparty !== "dealer") {
    return false;
  }
  const dealerId = thread.dealerId;
  await lockDealerKeys(tx, { dealerIds: [dealerId] });
  const [dealer] = await tx
    .select({ agreedAddress: dealers.agreedAddress, askedAt: dealers.askedAboutFutureAt })
    .from(dealers)
    .where(eq(dealers.id, dealerId))
    .limit(1);
  if (!dealer || dealer.agreedAddress !== null || dealer.askedAt !== null) {
    return false;
  }
  const [waiting] = await tx
    .select({ id: dealerOptins.id })
    .from(dealerOptins)
    .where(and(eq(dealerOptins.dealerId, dealerId), eq(dealerOptins.status, "unconfirmed")))
    .limit(1);
  if (waiting) {
    return false;
  }
  const [marked] = await tx
    .select({ id: dealerFutureQuestions.id })
    .from(dealerFutureQuestions)
    .where(eq(dealerFutureQuestions.dealerId, dealerId))
    .limit(1);
  if (marked) {
    return false;
  }
  const [asking] = await tx
    .select({ id: actions.id })
    .from(actions)
    .innerJoin(
      dealerThreads,
      and(
        sql`${actions.payload} ->> 'threadId' = ${dealerThreads.id}::text`,
        eq(dealerThreads.customerId, actions.customerId),
      ),
    )
    .where(
      and(
        eq(actions.kind, "email.send"),
        sql`${actions.payload} ->> 'asksFuture' = 'true'`,
        inArray(actions.status, ["approved", "sending", "sent"]),
        eq(dealerThreads.dealerId, dealerId),
      ),
    )
    .limit(1);
  return asking === undefined;
}

/**
 * Marks the question about future requests as asked once the email that carries it is recorded as
 * sent (the outbox calls it, as the owner, with the email's action): the stored outgoing email of
 * that action is found and marked by markFutureQuestion. False when no such email is stored.
 */
export async function markFutureQuestionSent(
  db: Db,
  input: { customerId: string; actionId: string },
): Promise<boolean> {
  const [email] = await systemRun(db, (tx) =>
    tx
      .select({ id: dealerEmails.id })
      .from(dealerEmails)
      .where(
        and(
          eq(dealerEmails.actionId, input.actionId),
          eq(dealerEmails.customerId, input.customerId),
          eq(dealerEmails.direction, "out"),
        ),
      )
      .limit(1),
  );
  return email
    ? markFutureQuestion(db, { customerId: input.customerId, emailId: email.id })
    : false;
}

/**
 * The third door: a dealer that answered a buyer was asked once, by the fixed question marked
 * with markFutureQuestion, and answered yes. Its caller decides whether the answer was a yes and
 * says so with `saidYes`, a boolean code passes; this helper reads no words for meaning. It takes
 * the yes only from an email that came after the question, in that thread, whose router-stored
 * event shows an authenticated dealership sender (isDealershipSender in src/dealers/sender.ts),
 * and once for one email. Confirmed at once, on the record: the dealer answered from its own
 * address in a thread it was already answering. The email's id is kept with its buyer's id, on a
 * row no run may read.
 */
export async function recordThreadOptIn(
  db: Db,
  input: { customerId: string; emailId: string; saidYes: boolean },
): Promise<ThreadOptIn> {
  if (input.saidYes !== true) {
    return { status: "not_a_dealer_yes" };
  }
  return systemRun(db, (tx) => recordThreadOptInIn(tx, input));
}

/** What recording a dealer's yes in a thread came to. */
export type ThreadOptIn =
  | { status: "confirmed"; address: string }
  | { status: "refused"; reason: DealerOptInRefusal }
  | { status: "not_a_dealer_yes" }
  | { status: "exists" };

/**
 * recordThreadOptIn in the owner's transaction the caller holds: a dealer's run records the yes in
 * the same transaction as its claim's renewal and its own checks (DealerRuns.recordFutureAnswer), so
 * a run that was replaced, or a dealer that came to have an agreed address meanwhile, records
 * nothing. Locks in the one order (src/dealers/locks.ts): the caller may hold the buyer's.
 */
export async function recordThreadOptInIn(
  tx: Tx,
  input: { customerId: string; emailId: string; saidYes: boolean },
): Promise<ThreadOptIn> {
  if (input.saidYes !== true) {
    return { status: "not_a_dealer_yes" };
  }
  const [email] = await tx
    .select({
      direction: dealerEmails.direction,
      eventId: dealerEmails.eventId,
      seq: dealerEmails.seq,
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
    .where(and(eq(dealerEmails.id, input.emailId), eq(dealerEmails.customerId, input.customerId)))
    .limit(1);
  if (email?.direction !== "in" || !email.dealerId || !email.eventId) {
    return { status: "not_a_dealer_yes" } as const;
  }
  const event = await storedEvent(tx, input.customerId, email.eventId);
  const sender = event ? listAddress(event.from) : undefined;
  if (
    !event ||
    !sender ||
    !isDealershipSender(
      {
        direction: "in",
        fromAddress: sender,
        verdicts: event.verdicts ?? null,
        ...authFactsOf(event),
      },
      email,
    )
  ) {
    return { status: "not_a_dealer_yes" } as const;
  }
  // The question must come before this email in the thread: by the order the database stored
  // the two emails in (dealer_emails.seq), which no clock can put the wrong way round.
  const [question] = await tx
    .select({ seq: dealerEmails.seq })
    .from(dealerFutureQuestions)
    .innerJoin(
      dealerEmails,
      and(
        eq(dealerEmails.id, dealerFutureQuestions.emailId),
        eq(dealerEmails.customerId, dealerFutureQuestions.customerId),
      ),
    )
    .where(
      and(
        eq(dealerFutureQuestions.customerId, input.customerId),
        eq(dealerFutureQuestions.threadId, email.threadId),
      ),
    )
    .limit(1);
  if (!question || question.seq >= email.seq) {
    return { status: "not_a_dealer_yes" } as const;
  }
  await lockDealerKeys(tx, { dealerIds: [email.dealerId], addresses: [sender] });
  if (await isSuppressed(tx, { dealerId: email.dealerId, address: sender })) {
    return { status: "refused", reason: OPT_IN_REFUSED.suppressed } as const;
  }
  const [optin] = await tx
    .insert(dealerOptins)
    .values({
      dealerId: email.dealerId,
      door: "thread",
      designatedAddress: sender,
      agreedAt: sql`now()`,
      evidenceEmailId: input.emailId,
      customerId: input.customerId,
      status: "unconfirmed",
    })
    .onConflictDoNothing()
    .returning({ id: dealerOptins.id });
  if (!optin) {
    return { status: "exists" } as const;
  }
  await confirmOptIn(
    tx,
    { id: optin.id, dealerId: email.dealerId, door: "thread", address: sender },
    "on_record",
  );
  return { status: "confirmed", address: sender } as const;
}

/**
 * Cameron's way to settle by hand an opt-in still unconfirmed: the store told him the address is
 * right, or its confirmation email failed or was held. The command allows it only at a terminal,
 * with the dealership's name typed back (scripts/dealers-lib.ts). The latest such opt-in of the
 * dealer is confirmed, and the record says he confirmed it, and when.
 */
export async function confirmByHand(
  db: Db,
  dealerId: string,
): Promise<
  | { status: "confirmed"; address: string }
  | { status: "refused"; reason: DealerOptInRefusal }
  | { status: "none" }
> {
  return systemRun(db, async (tx) => {
    await lockDealerKeys(tx, { dealerIds: [dealerId] });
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
    await lockDealerKeys(tx, { addresses: [optin.address] });
    if (await isSuppressed(tx, { dealerId, address: optin.address })) {
      return { status: "refused", reason: OPT_IN_REFUSED.suppressed } as const;
    }
    await confirmOptIn(tx, optin, "by_hand");
    return { status: "confirmed", address: optin.address } as const;
  });
}

/**
 * Withdraws every opt-in of a dealer that is not withdrawn yet, and clears its agreed address. The
 * caller holds the dealer's lock, so an acceptance cannot slip in between.
 */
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
 * withdrawn, the agreed address cleared, and any invite still open withdrawn, under the dealer's
 * lock. It adds no suppression: a dealer that asks not to be contacted at all is recorded by its
 * own no.
 */
export async function withdrawDealer(db: Db, dealerId: string): Promise<{ optins: number }> {
  return systemRun(db, async (tx) => {
    await lockDealerKeys(tx, { dealerIds: [dealerId] });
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

// --- What owner-role code recorded of each send -----------------------------------------------

/**
 * Records, before the request goes to the provider, the email to a dealer the outbox has just
 * claimed: its recipient, buyer, thread, action and dealer. The outbox calls it as the owner;
 * reports are matched against this and nothing else.
 */
export async function startEmailReceipt(
  db: Db,
  input: {
    provider: string;
    recipient: string;
    customerId: string;
    threadId: string;
    actionId: string;
    dealerId: string | null;
  },
): Promise<void> {
  await systemRun(db, (tx) =>
    tx
      .insert(dealerSendReceipts)
      .values({
        kind: "email",
        provider: input.provider,
        recipient: input.recipient.toLowerCase(),
        customerId: input.customerId,
        threadId: input.threadId,
        actionId: input.actionId,
        dealerId: input.dealerId,
        state: "sending",
      })
      .onConflictDoNothing(),
  );
}

/** Settles the receipt of an email to a dealer with what became of its send. */
export async function settleEmailReceipt(
  db: Db,
  input: {
    actionId: string;
    state: "sent" | "failed" | "unknown";
    providerRef?: string | undefined;
  },
): Promise<void> {
  await systemRun(db, (tx) =>
    tx
      .update(dealerSendReceipts)
      .set({
        state: input.state,
        providerRef: input.providerRef ?? null,
        settledAt: sql`now()`,
      })
      .where(
        and(
          eq(dealerSendReceipts.actionId, input.actionId),
          eq(dealerSendReceipts.state, "sending"),
        ),
      ),
  );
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
  /**
   * DEALER_CONFIRM_OTHER_DOMAIN, for the invite page's door: "send" sends the confirmation to the
   * address the store designated whatever its domain; "hold" holds one on another domain than the
   * invited address's and the website's, for Cameron. A logged reply is held by its own rule.
   */
  otherDomain: "send" | "hold";
  /** The most sent in one pass of housekeeping. */
  limit?: number;
}

/**
 * Sends the confirmation emails recorded and not yet sent, from our fixed address on the dealer
 * domain, once each (a step of housekeeping, as the owner role). One still pending
 * CONFIRMATION_CUTOFF after it was recorded is not sent: it is settled as failed, and needs a new
 * invite or Cameron's confirmation by hand. Each is claimed under the dealer's and the address's
 * locks, and recorded in a receipt, before it is sent: its link's token is made in that step, only
 * its hash is kept, and the link exists only in the one request to the provider. An unknown
 * outcome is never sent again, a failure neither; a claim a crash cut off becomes unknown. Not run
 * while the dealer channel is off, so it waits.
 */
export async function sendDealerConfirmations(
  db: Db,
  deps: ConfirmationDeps,
): Promise<{ sent: number; failed: number; unknown: number; held: number }> {
  const done = { sent: 0, failed: 0, unknown: 0, held: 0 };
  await systemRun(db, async (tx) => {
    const cut = await tx
      .update(dealerOptins)
      .set({ confirmation: "unknown" })
      .where(
        and(
          eq(dealerOptins.confirmation, "sending"),
          lt(dealerOptins.confirmationClaimedAt, sql`now() - ${SETTLE}::interval`),
        ),
      )
      .returning({ id: dealerOptins.id });
    if (cut.length > 0) {
      await tx
        .update(dealerSendReceipts)
        .set({ state: "unknown", settledAt: sql`now()` })
        .where(
          and(
            inArray(
              dealerSendReceipts.optinId,
              cut.map((row) => row.id),
            ),
            eq(dealerSendReceipts.state, "sending"),
          ),
        );
    }
    const late = await tx
      .update(dealerOptins)
      .set({ confirmation: "failed" })
      .where(
        and(
          eq(dealerOptins.confirmation, "pending"),
          lt(dealerOptins.createdAt, sql`now() - ${CONFIRMATION_CUTOFF}::interval`),
        ),
      )
      .returning({ id: dealerOptins.id });
    // The owner is told in the same step (docs/owner.md): it needs a new invite.
    for (const row of [...cut, ...late]) {
      await tellOwner(tx, { fault: "dealer_confirmation_not_sent", about: row.id });
    }
  });
  const from = `${deps.localPart}@${deps.domain}`;
  for (let at = 0; at < (deps.limit ?? 10); at += 1) {
    const token = newToken();
    const claimed = await systemRun(db, async (tx) => {
      const [next] = await tx
        .select({
          id: dealerOptins.id,
          dealerId: dealerOptins.dealerId,
          address: dealerOptins.designatedAddress,
        })
        .from(dealerOptins)
        .where(
          and(
            eq(dealerOptins.confirmation, "pending"),
            eq(dealerOptins.status, "unconfirmed"),
            gt(dealerOptins.createdAt, sql`now() - ${CONFIRMATION_CUTOFF}::interval`),
          ),
        )
        .orderBy(asc(dealerOptins.createdAt))
        .limit(1);
      if (!next) {
        return undefined;
      }
      await lockDealerKeys(tx, { dealerIds: [next.dealerId], addresses: [next.address] });
      const [optin] = await tx
        .select({
          id: dealerOptins.id,
          dealerId: dealerOptins.dealerId,
          door: dealerOptins.door,
          address: dealerOptins.designatedAddress,
          otherDomain: dealerOptins.otherDomain,
          name: dealers.name,
        })
        .from(dealerOptins)
        .innerJoin(dealers, eq(dealers.id, dealerOptins.dealerId))
        .where(
          and(
            eq(dealerOptins.id, next.id),
            eq(dealerOptins.confirmation, "pending"),
            eq(dealerOptins.status, "unconfirmed"),
          ),
        )
        .limit(1)
        .for("update", { of: dealerOptins, skipLocked: true });
      if (!optin) {
        return { skipped: "raced" as const };
      }
      // A no that came after the yes, or an address on our own domain, is never written to.
      const ours = domainOf(optin.address) === deps.domain.toLowerCase();
      if (ours || (await isSuppressed(tx, { dealerId: optin.dealerId, address: optin.address }))) {
        await tx
          .update(dealerOptins)
          .set({ confirmation: "failed" })
          .where(eq(dealerOptins.id, optin.id));
        return { skipped: "failed" as const };
      }
      if (optin.door === "invite" && optin.otherDomain && deps.otherDomain === "hold") {
        await tx
          .update(dealerOptins)
          .set({ confirmation: "held" })
          .where(eq(dealerOptins.id, optin.id));
        return { skipped: "held" as const };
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
      await tx.insert(dealerSendReceipts).values({
        kind: "confirmation",
        provider: deps.adapter.name,
        recipient: optin.address,
        optinId: optin.id,
        dealerId: optin.dealerId,
        state: "sending",
      });
      return optin;
    });
    if (!claimed) {
      break;
    }
    if ("skipped" in claimed) {
      if (claimed.skipped === "failed") {
        done.failed += 1;
      } else if (claimed.skipped === "held") {
        done.held += 1;
      }
      continue;
    }
    const link = `${deps.baseUrl.replace(/\/+$/, "")}${DEALER_CONFIRM_PATH}${token}`;
    let outcome:
      | { confirmation: "sent"; messageId: string; providerRef: string }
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
      outcome = {
        confirmation: "sent",
        messageId: result.messageId.slice(0, 500),
        providerRef: result.providerRef.slice(0, 200),
      };
    } catch (error) {
      // Neither the link nor the provider's words are kept or logged.
      outcome = { confirmation: error instanceof DefiniteFailure ? "failed" : "unknown" };
    }
    await systemRun(db, async (tx) => {
      await tx
        .update(dealerOptins)
        .set(
          outcome.confirmation === "sent"
            ? {
                confirmation: "sent",
                confirmationSentAt: sql`now()`,
                confirmationMessageId: outcome.messageId,
                confirmationProviderRef: outcome.providerRef,
              }
            : { confirmation: outcome.confirmation },
        )
        .where(and(eq(dealerOptins.id, claimed.id), eq(dealerOptins.confirmation, "sending")));
      await tx
        .update(dealerSendReceipts)
        .set({
          state: outcome.confirmation,
          providerRef: outcome.confirmation === "sent" ? outcome.providerRef : null,
          settledAt: sql`now()`,
        })
        .where(
          and(eq(dealerSendReceipts.optinId, claimed.id), eq(dealerSendReceipts.state, "sending")),
        );
      if (outcome.confirmation !== "sent") {
        await tellOwner(tx, { fault: "dealer_confirmation_not_sent", about: claimed.id });
      }
    });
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

/**
 * Adds one suppression, once, with what it was read from. Nothing here ever removes one. The
 * caller holds the dealer's or the address's lock (src/dealers/locks.ts).
 */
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
 * words: it only ever adds a suppression, of the dealer, its address, or both, under their locks.
 * Never removes one, and never lifts anything else.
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
    await lockDealerKeys(tx, { dealerIds: [input.dealerId], addresses: [address] });
    if (input.dealerId) {
      await suppress(tx, { scope: "dealer", dealerId: input.dealerId }, input.reason, input.source);
    }
    if (address) {
      await suppress(tx, { scope: "address", address }, input.reason, input.source);
    }
  });
}

/** Closes, for every buyer, each open thread with this dealer or to these addresses, with the reason. */
async function closeThreads(
  tx: Tx,
  target: { dealerId?: string | null | undefined; addresses?: readonly (string | undefined)[] },
  reason: ThreadCloseReason,
): Promise<number> {
  const conditions: SQL[] = [];
  if (target.dealerId) {
    conditions.push(eq(dealerThreads.dealerId, target.dealerId));
  }
  const addresses = (target.addresses ?? []).filter((one): one is string => !!one);
  if (addresses.length > 0) {
    conditions.push(inArray(dealerThreads.theirAddress, addresses));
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
 * Reads, from the router's own stored event of a dealer email (its words, its sender and its
 * verdicts, which no run can change), whether its own first line is one of the opt-out lines
 * (src/dealers/no.ts), and acts on it whether its thread is open or already closed. A dealer's no
 * holds for every buyer only from an authenticated dealership sender (isDealershipSender in src/dealers/sender.ts):
 * then the sender's address, the thread's own address and the thread's dealer are suppressed, its
 * opt-ins withdrawn and its agreed address cleared, every open thread with that dealer or to those
 * addresses closed, for every buyer, with the reason, and the thread it came in marked with the
 * reply. A stop that is not the dealership's by that rule but comes from exactly the thread's own
 * address of the dealer, with a virus verdict that passed, suppresses that address alone, for every
 * buyer, and closes every open thread to it, the one it came in among them, with the reason
 * "stop_unverified"; the dealer is not suppressed. A stop from anyone else closes that one thread,
 * with the reason "stop_unverified", and suppresses nothing. The buyer is not texted
 * (docs/dealers.md). Safe to run again for the event.
 */
export async function applyOptOutReply(
  db: Db,
  input: { customerId: string; eventId: string },
): Promise<"none" | "suppressed" | "address_suppressed" | "unverified"> {
  return systemRun(db, async (tx) => {
    const event = await storedEvent(tx, input.customerId, input.eventId);
    if (!event || !isOptOutReply(event.text)) {
      return "none" as const;
    }
    const [thread] = await tx
      .select({
        id: dealerThreads.id,
        dealerId: dealerThreads.dealerId,
        theirAddress: dealerThreads.theirAddress,
      })
      .from(dealerThreads)
      .where(
        and(
          eq(dealerThreads.customerId, input.customerId),
          eq(dealerThreads.ourAddress, event.to.trim().toLowerCase()),
        ),
      )
      .limit(1);
    if (!thread) {
      return "none" as const;
    }
    const sender = listAddress(event.from);
    const authenticated =
      sender !== undefined &&
      isDealershipSender(
        {
          direction: "in",
          fromAddress: sender,
          verdicts: event.verdicts ?? null,
          ...authFactsOf(event),
        },
        thread,
      );
    if (
      !authenticated &&
      sender !== undefined &&
      sender === thread.theirAddress.trim().toLowerCase() &&
      event.verdicts?.virus === "pass"
    ) {
      // From the thread's own address of the dealer, unproved: that address said no, for every
      // buyer, and every open thread to it closes as a bounced address's do. The dealer as a whole
      // is not suppressed: a forger would need the thread's secret address, and the most a forged
      // stop does is lose one address.
      await lockDealerKeys(tx, { addresses: [sender] });
      const source = await noSourceOf(tx, input);
      await suppress(tx, { scope: "address", address: sender }, "opt_out", source);
      await closeThreads(tx, { addresses: [sender] }, "stop_unverified");
      return "address_suppressed" as const;
    }
    if (!authenticated) {
      await tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: sql`now()`, closeReason: "stop_unverified" })
        .where(and(eq(dealerThreads.id, thread.id), eq(dealerThreads.status, "open")));
      return "unverified" as const;
    }
    await recordDealerNo(tx, {
      customerId: input.customerId,
      eventId: input.eventId,
      thread,
      sender,
    });
    return "suppressed" as const;
  });
}

/** What a dealer's stop is kept as read from: its stored email, or its stored event when none. */
async function noSourceOf(
  tx: Tx,
  input: { customerId: string; eventId: string },
): Promise<NoSource> {
  const [email] = await tx
    .select({ id: dealerEmails.id })
    .from(dealerEmails)
    .where(
      and(eq(dealerEmails.eventId, input.eventId), eq(dealerEmails.customerId, input.customerId)),
    )
    .limit(1);
  return email
    ? { customerId: input.customerId, emailId: email.id }
    : { note: "a dealer's stop, read from its stored event" };
}

/**
 * A dealer's no from its own authenticated sender, by the one rule of applyOptOutReply, in the
 * caller's transaction as the owner: the sender's address, the thread's own address and the
 * thread's dealer are suppressed, its opt-ins withdrawn and its agreed address cleared, every open
 * thread with that dealer or to those addresses closed, for every buyer, with the reason, and the
 * thread it came in marked with the reply. Takes the dealer's locks itself, after the buyer's when
 * the caller holds it (the one order, src/dealers/locks.ts). The caller has held the sender to the
 * dealership (isDealershipSender): nothing here asks again.
 */
export async function recordDealerNo(
  tx: Tx,
  input: {
    customerId: string;
    eventId: string;
    thread: { id: string; dealerId: string | null; theirAddress: string };
    sender: string;
  },
): Promise<void> {
  const { thread, sender } = input;
  await lockDealerKeys(tx, {
    dealerIds: [thread.dealerId],
    addresses: [sender, thread.theirAddress],
  });
  const source = await noSourceOf(tx, input);
  await suppress(tx, { scope: "address", address: sender }, "opt_out", source);
  if (thread.theirAddress !== sender) {
    await suppress(tx, { scope: "address", address: thread.theirAddress }, "opt_out", source);
  }
  if (thread.dealerId) {
    await dealerSaidNo(tx, thread.dealerId, source);
  }
  await closeThreads(
    tx,
    { dealerId: thread.dealerId, addresses: [sender, thread.theirAddress] },
    "opt_out",
  );
  // A no outranks "no reply", which code sets on a thread whose dealer had not answered: a stop
  // that comes after it is still the thread's answer (docs/dealers.md, "Following up and no reply").
  await tx
    .update(dealerThreads)
    .set({ reply: "opt_out" })
    .where(
      and(
        eq(dealerThreads.id, thread.id),
        or(isNull(dealerThreads.reply), eq(dealerThreads.reply, "no_reply")),
      ),
    );
}

/**
 * The dealer's part of a dealership's no, shared by a stop from its own sender (recordDealerNo)
 * and by its stop link (applyStopLink): the dealer is suppressed for every buyer, its opt-ins are
 * withdrawn and its agreed address cleared. The caller holds the dealer's lock and closes the
 * threads.
 */
async function dealerSaidNo(tx: Tx, dealerId: string, source: NoSource): Promise<void> {
  await suppress(tx, { scope: "dealer", dealerId }, "opt_out", source);
  await withdrawOptIns(tx, dealerId, "opt_out");
}

/** What a suppression recorded from a press of the stop link is kept as read from: no buyer. */
export const STOP_LINK_SOURCE = "the stop link in an email from Ambaron";

/**
 * A press of a dealership's stop link (docs/dealers.md, "The stop link"), as the owner, under the
 * dealer's lock (the one order, src/dealers/locks.ts): when the dealer is on the list, its no is
 * recorded for every buyer by the rule a stop from its own sender follows for the dealer
 * (dealerSaidNo), and every buyer's open thread with it is closed with the reason "opt_out". The
 * buyers are not texted, as for a stop by reply. The source names no buyer and no email. A second
 * press changes nothing: a suppression is added once, and only open threads are closed. A dealer
 * not on the list is "unknown", with nothing recorded. The caller has checked the link's mac.
 */
export async function applyStopLink(db: Db, dealerId: string): Promise<"stopped" | "unknown"> {
  return systemRun(db, async (tx) => {
    await lockDealerKeys(tx, { dealerIds: [dealerId] });
    const [dealer] = await tx
      .select({ id: dealers.id })
      .from(dealers)
      .where(eq(dealers.id, dealerId))
      .limit(1);
    if (!dealer) {
      return "unknown" as const;
    }
    await dealerSaidNo(tx, dealer.id, { note: STOP_LINK_SOURCE });
    await closeThreads(tx, { dealerId: dealer.id }, "opt_out");
    return "stopped" as const;
  });
}

/**
 * A dealer's no in plain words, in an email from its own authenticated sender that starts no run
 * (its thread is closed, its pass has ended, or the thread's runs for the day are used up): the
 * same stored event as applyOptOutReply reads, held to a short fixed list of whole phrases over its
 * own words (holdsOptOutPhrase in src/dealers/no.ts). A match records the no by the same rule
 * (recordDealerNo). From any other sender it does nothing: a phrase is weaker evidence than a first
 * line of "stop", so it never closes a thread on an unauthenticated word. A no in other words is
 * missed here; a dealer's run reads those when one starts. Safe to run again for the event.
 */
export async function applyOptOutPhrase(
  db: Db,
  input: { customerId: string; eventId: string },
): Promise<"none" | "suppressed"> {
  return systemRun(db, async (tx) => {
    const event = await storedEvent(tx, input.customerId, input.eventId);
    if (!event || !holdsOptOutPhrase(event.text)) {
      return "none" as const;
    }
    const [thread] = await tx
      .select({
        id: dealerThreads.id,
        dealerId: dealerThreads.dealerId,
        theirAddress: dealerThreads.theirAddress,
      })
      .from(dealerThreads)
      .where(
        and(
          eq(dealerThreads.customerId, input.customerId),
          eq(dealerThreads.ourAddress, event.to.trim().toLowerCase()),
        ),
      )
      .limit(1);
    const sender = listAddress(event.from);
    if (
      !thread ||
      sender === undefined ||
      !isDealershipSender(
        {
          direction: "in",
          fromAddress: sender,
          verdicts: event.verdicts ?? null,
          ...authFactsOf(event),
        },
        thread,
      )
    ) {
      return "none" as const;
    }
    await recordDealerNo(tx, {
      customerId: input.customerId,
      eventId: input.eventId,
      thread,
      sender,
    });
    return "suppressed" as const;
  });
}

/**
 * What a complaint or a permanent bounce does when it matches a receipt exactly. About a thread's
 * email: a complaint suppresses the address and its dealer, withdraws the dealer's opt-ins and
 * closes every open thread with either; a permanent bounce suppresses the address only, clears it
 * where it was the dealer's published or agreed address, and closes the threads to it. About a
 * confirmation: either withdraws that opt-in and suppresses that address, never the dealer.
 */
async function actOnReceipt(
  tx: Tx,
  receipt: typeof dealerSendReceipts.$inferSelect,
  kind: "bounce" | "complaint",
  reportRef: string,
): Promise<void> {
  const source = { reportRef };
  const address = receipt.recipient;
  // A permanent bounce of a thread's email changes the row of every dealer whose published or
  // agreed address it is. Those dealers are read first, with no lock, and locked before the
  // address and before any row, in the one order (src/dealers/locks.ts): a dealer's lock taken
  // after its row could deadlock with a stop link's press for it, which holds the dealer's lock
  // and waits for the row.
  const bounced = kind === "bounce" && receipt.kind === "email";
  const others = bounced ? await dealersWithAddress(tx, address) : [];
  await lockDealerKeys(tx, { dealerIds: [receipt.dealerId, ...others], addresses: [address] });
  if (receipt.kind === "email" && receipt.actionId) {
    // A complaint outranks a bounce on the same email; a bounce never overwrites a complaint.
    await tx
      .update(dealerEmails)
      .set({ delivery: kind === "complaint" ? "complained" : "bounced" })
      .where(
        and(
          eq(dealerEmails.actionId, receipt.actionId),
          eq(dealerEmails.direction, "out"),
          kind === "complaint"
            ? sql`${dealerEmails.delivery} is distinct from 'complained'`
            : isNull(dealerEmails.delivery),
        ),
      );
  }
  if (receipt.kind === "confirmation" && receipt.optinId) {
    await suppress(tx, { scope: "address", address }, kind, source);
    await tx
      .update(dealerOptins)
      .set({ status: "withdrawn", withdrawnAt: sql`now()`, withdrawnReason: kind })
      .where(
        and(
          eq(dealerOptins.id, receipt.optinId),
          inArray(dealerOptins.status, ["unconfirmed", "confirmed"]),
        ),
      );
    await tx
      .update(dealers)
      .set({ agreedAddress: null, agreedVia: null, agreedAt: null, agreedOptinId: null })
      .where(eq(dealers.agreedOptinId, receipt.optinId));
    return;
  }
  if (kind === "complaint") {
    await suppress(tx, { scope: "address", address }, "complaint", source);
    if (receipt.dealerId) {
      await suppress(tx, { scope: "dealer", dealerId: receipt.dealerId }, "complaint", source);
      await withdrawOptIns(tx, receipt.dealerId, "complaint");
    }
    await closeThreads(tx, { dealerId: receipt.dealerId, addresses: [address] }, "complaint");
    return;
  }
  await bounceAddress(tx, address, source, [receipt.dealerId, ...others]);
}

/** The dealers whose published or agreed address this is, read with no lock. */
async function dealersWithAddress(tx: Tx, address: string): Promise<string[]> {
  const found = await tx
    .select({ id: dealers.id })
    .from(dealers)
    .where(or(eq(dealers.publishedAddress, address), eq(dealers.agreedAddress, address)));
  return found.map((row) => row.id);
}

/**
 * A permanent bounce of an address: suppressed, cleared from the rows of the dealers the caller
 * locked, its threads closed. A dealer that took the address after they were read keeps it on its
 * row, and the address's suppression passes it over all the same (reachOf, isSuppressed).
 */
async function bounceAddress(
  tx: Tx,
  address: string,
  source: NoSource,
  locked: readonly (string | null)[],
): Promise<void> {
  await suppress(tx, { scope: "address", address }, "bounce", source);
  const ids = locked.filter((id): id is string => !!id);
  if (ids.length > 0) {
    await tx
      .update(dealers)
      .set({
        publishedAddress: null,
        addressKind: null,
        addressSourceUrl: null,
        addressVisible: null,
        addressTitle: null,
        addressFoundAt: null,
        addressMail: null,
        addressMailCheckedAt: null,
      })
      .where(and(eq(dealers.publishedAddress, address), inArray(dealers.id, ids)));
    const agreedBy = await tx
      .select({ id: dealers.id })
      .from(dealers)
      .where(and(eq(dealers.agreedAddress, address), inArray(dealers.id, ids)));
    for (const dealer of agreedBy) {
      await withdrawOptIns(tx, dealer.id, "bounce");
    }
  }
  await closeThreads(tx, { addresses: [address] }, "bounce");
}

/**
 * Applies one held report, claimed by the caller: exactly by the receipt of its provider's
 * reference; or, once SETTLE has passed since it came, by its addresses alone, and then only to an
 * address that is exactly the recipient of a recorded send of ours whose outcome is unknown, and
 * only by suppressing that address and closing the threads to it, never the dealer. Says whether
 * it was applied.
 */
async function applyHeldReport(tx: Tx, reportId: string): Promise<boolean> {
  const [report] = await tx
    .select({
      id: dealerPendingReports.id,
      provider: dealerPendingReports.provider,
      providerRef: dealerPendingReports.providerRef,
      kind: dealerPendingReports.kind,
      recipients: dealerPendingReports.recipients,
      settled: sql<boolean>`${dealerPendingReports.receivedAt} <= now() - ${SETTLE}::interval`,
      appliedAt: dealerPendingReports.appliedAt,
    })
    .from(dealerPendingReports)
    .where(eq(dealerPendingReports.id, reportId))
    .limit(1)
    .for("update");
  if (!report || report.appliedAt !== null) {
    return false;
  }
  const reportRef = `${report.provider}:${report.providerRef}`;
  const [receipt] = await tx
    .select()
    .from(dealerSendReceipts)
    .where(
      and(
        eq(dealerSendReceipts.provider, report.provider),
        eq(dealerSendReceipts.providerRef, report.providerRef),
      ),
    )
    .limit(1);
  let applied = false;
  if (receipt) {
    await actOnReceipt(tx, receipt, report.kind, reportRef);
    applied = true;
  } else if (report.settled === true && report.recipients.length > 0) {
    const unknown = await tx
      .select({ recipient: dealerSendReceipts.recipient })
      .from(dealerSendReceipts)
      .where(
        and(
          eq(dealerSendReceipts.provider, report.provider),
          inArray(dealerSendReceipts.recipient, report.recipients),
          or(
            eq(dealerSendReceipts.state, "unknown"),
            and(
              eq(dealerSendReceipts.state, "sending"),
              lte(dealerSendReceipts.recordedAt, sql`now() - ${SETTLE}::interval`),
            ),
          ),
        ),
      );
    const addresses = [...new Set(unknown.map((row) => row.recipient))];
    // All at once, in the one order, so that two workers never take two addresses each way round.
    await lockDealerKeys(tx, { addresses });
    for (const address of addresses) {
      await suppress(tx, { scope: "address", address }, report.kind, { reportRef });
      await closeThreads(tx, { addresses: [address] }, report.kind);
    }
    applied = addresses.length > 0;
  }
  await tx
    .update(dealerPendingReports)
    .set(
      applied
        ? { appliedAt: sql`now()`, claimedAt: null }
        : {
            claimedAt: null,
            // Later and later, so a report that matches nothing yet makes room for the rest.
            nextTryAt: sql`now() + make_interval(mins => least(5 * (${dealerPendingReports.tries} + 1), 60))`,
          },
    )
    .where(eq(dealerPendingReports.id, report.id));
  return applied;
}

/**
 * What the provider reported about one of our sends. A temporary bounce changes nothing. Every
 * other report is first written down as held, under its provider's key, so a replay of it
 * conflicts there and changes nothing; then it is applied at once if it can be (applyHeldReport),
 * and otherwise by housekeeping, or when its send's receipt is settled.
 */
export async function applyDeliveryReport(
  db: Db,
  provider: string,
  outcome: SendOutcome,
): Promise<"applied" | "held" | "ignored" | "duplicate"> {
  if (outcome.kind === "bounce" && !outcome.permanent) {
    return "ignored";
  }
  const recipients = (outcome.recipients ?? [])
    .map((address) => address.toLowerCase())
    .filter(isSendableAddress)
    .slice(0, 10);
  return systemRun(db, async (tx) => {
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
        claimedAt: sql`now()`,
      })
      .onConflictDoNothing()
      .returning({ id: dealerPendingReports.id });
    if (!held) {
      return "duplicate" as const;
    }
    return (await applyHeldReport(tx, held.id)) ? ("applied" as const) : ("held" as const);
  });
}

/**
 * Applies the reports held back that now match, each claimed atomically before it is applied, in
 * the order they are due, so a batch that matches nothing yet cannot starve later ones; and
 * removes those past their time. Housekeeping runs it before it releases approved mail, and the
 * outbox right after it records an email as sent (`only` that one send's reports).
 */
export async function applyPendingReports(
  db: Db,
  only?: { provider: string; providerRef: string },
): Promise<{ applied: number }> {
  const claimed = await systemRun(db, (tx) =>
    tx.execute(sql`
      update ${dealerPendingReports} set claimed_at = now()
       where id in (
         select id from ${dealerPendingReports}
          where applied_at is null and expires_at > now()
            and (claimed_at is null or claimed_at < now() - ${CLAIM_STALE}::interval)
            ${only ? sql`and provider = ${only.provider} and provider_ref = ${only.providerRef}` : sql`and next_try_at <= now()`}
          order by next_try_at, received_at
          limit 50
          for update skip locked)
      returning id`),
  );
  const ids = (
    (Array.isArray(claimed) ? claimed : (claimed as { rows: unknown[] }).rows) as { id: string }[]
  ).map((row) => row.id);
  let applied = 0;
  for (const id of ids) {
    if (await systemRun(db, (tx) => applyHeldReport(tx, id))) {
      applied += 1;
    }
  }
  if (!only) {
    await systemRun(db, (tx) =>
      tx.delete(dealerPendingReports).where(lt(dealerPendingReports.expiresAt, sql`now()`)),
    );
  }
  return { applied };
}

// --- What Cameron reads -----------------------------------------------------------------------

export interface OpenItems {
  invites: {
    dealer: string;
    providerRef: string;
    invitedAddress: string;
    createdAt: Date;
    expiresAt: Date;
  }[];
  unconfirmed: {
    dealer: string;
    providerRef: string;
    door: OptInDoor;
    address: string;
    /** For a logged reply, the address it came from, when it is not the invited address. */
    replyFrom: string | null;
    /** True when the address is on another domain than the invited address and the website. */
    otherDomain: boolean;
    confirmation: string | null;
    why: string;
  }[];
}

/** Why an opt-in is still unconfirmed, in fixed words, from its confirmation's state. */
function whyUnconfirmed(
  door: OptInDoor,
  confirmation: string | null,
  linkLive: boolean | null,
  hasInvite: boolean,
): string {
  switch (confirmation) {
    case "pending":
      return "its confirmation email is waiting to be sent (the dealer channel must be on)";
    case "held":
      return door === "logged_reply"
        ? hasInvite
          ? REPLY_HELD.otherDomain
          : REPLY_HELD.noInvite
        : "the address is on another domain than the invited address, so nothing is sent by itself (DEALER_CONFIRM_OTHER_DOMAIN=hold): make a new invite, or confirm it by hand";
    case "sending":
      return "its confirmation email is being sent";
    case "sent":
      return linkLive
        ? "its confirmation email was sent; waiting for the click"
        : "its confirmation link has expired: make a new invite, or confirm it by hand";
    case "failed":
      return "its confirmation email failed or was not sent in time: make a new invite, or confirm it by hand";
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
        invitedAddress: dealerInvites.invitedAddress,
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
        replyFrom: dealerOptins.replyFrom,
        otherDomain: dealerOptins.otherDomain,
        confirmation: dealerOptins.confirmation,
        inviteId: dealerOptins.inviteId,
        invitedAddress: dealerInvites.invitedAddress,
        linkLive: sql<boolean | null>`${dealerOptins.confirmExpiresAt} > now()`,
      })
      .from(dealerOptins)
      .innerJoin(dealers, eq(dealers.id, dealerOptins.dealerId))
      .leftJoin(dealerInvites, eq(dealerInvites.id, dealerOptins.inviteId))
      .where(eq(dealerOptins.status, "unconfirmed"))
      .orderBy(asc(dealerOptins.createdAt));
    return {
      invites,
      unconfirmed: unconfirmed.map((row) => ({
        dealer: row.dealer,
        providerRef: row.providerRef,
        door: row.door,
        address: row.address,
        replyFrom: row.replyFrom && row.replyFrom !== row.invitedAddress ? row.replyFrom : null,
        otherDomain: row.otherDomain,
        confirmation: row.confirmation,
        why: whyUnconfirmed(row.door, row.confirmation, row.linkLive, row.inviteId !== null),
      })),
    };
  });
}

/** The counts Cameron reads (`npm run dealers -- counts`). Field names are stable. */
export interface ReachCounts {
  /** Each dealer once, by how its latest look answered: reach, and the reason when not reachable. */
  byReach: { reach: string; reason: string | null; dealers: number }[];
  /** Of the dealers not reachable: how many have a form, and how many of those demand a phone. */
  notReachable: { dealers: number; withForm: number; formDemandsPhone: number };
  /**
   * Of the dealers written to (a thread of a pass with an email sent, or whose outcome is
   * unknown): by what came back, once a later piece classifies it.
   */
  writtenTo: { dealers: number; byReply: { reply: string; dealers: number }[] };
  /**
   * The dealers' emails a dealer's run classed, by class: among them "needs_free_text", an email
   * none of the fixed replies answers (the evidence for whether free text to a dealer is needed),
   * and "quote_in_attachment", a price only in an attachment.
   */
  emailsByClass: { class: string; emails: number }[];
  /** Stops that closed one thread only, because their sender was not the dealership's. */
  unverifiedStops: number;
  /** The same, by the maker of the dealer's site (unknown when no reading named one). */
  bySiteMaker: {
    siteMaker: string;
    dealers: number;
    notReachable: number;
    withForm: number;
    writtenTo: number;
    noReply: number;
    askedForCallOrText: number;
    /** Dealers with an email none of the fixed replies answers. */
    needsFreeText: number;
    /** Dealers with an email whose price was only in an attachment. */
    quoteInAttachment: number;
    /** Dealers with an email that asked who Ambaron is, whether the buyer is real or who pays. */
    askedAboutAmbaron: number;
  }[];
}

/**
 * The counts Cameron named, readable on one screen: every dealer with a comparable car in any
 * buyer's pass or reach, by how it was reached or why not; of the not reachable, how many have a
 * form and how many of those demand a phone; of those written to, how many gave no reply and how
 * many asked for a call or a text; the stops not held to the dealership; and all of it by the
 * maker of the dealer's site. Owner role, across buyers, and it names no buyer.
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
    // A dealer written to is one with a thread of a pass whose email was sent, or may have gone
    // out (an unknown outcome); its reply is the latest classified.
    const written = sql`(select distinct on (t.dealer_id) t.dealer_id as dealer_id,
        coalesce(t.reply, 'not classified yet') as reply
      from ${dealerThreads} t
      where t.dealer_id is not null and exists (
        select 1 from ${actions} a where a.customer_id = t.customer_id and a.kind = 'email.send'
          and a.status in ('sent', 'unknown') and a.payload ->> 'threadId' = t.id::text)
      order by t.dealer_id, t.reply is null, t.created_at desc)`;
    const byReply = await rows<{ reply: string; dealers: number }>(
      tx,
      sql`select w.reply, count(*)::int as dealers from ${written} w group by w.reply order by w.reply`,
    );
    const emailsByClass = await rows<{ class: string; emails: number }>(
      tx,
      sql`select reply_class as class, count(*)::int as emails from ${dealerEmails}
        where direction = 'in' and reply_class is not null group by reply_class order by reply_class`,
    );
    // Each dealer with an inbound email of a class, whoever's thread it came in.
    const classed = (name: string) => sql`exists (select 1 from ${dealerEmails} e
      join ${dealerThreads} t on t.id = e.thread_id
      where t.dealer_id = d.id and e.direction = 'in' and e.reply_class = ${name})`;
    const [stops] = await rows<{ stops: number }>(
      tx,
      sql`select count(*)::int as stops from ${dealerThreads} where close_reason = 'stop_unverified'`,
    );
    const bySiteMaker = await rows<{
      site_maker: string;
      dealers: number;
      not_reachable: number;
      with_form: number;
      written_to: number;
      no_reply: number;
      asked: number;
      free_text: number;
      in_attachment: number;
      about_ambaron: number;
    }>(
      tx,
      sql`select coalesce(d.site_maker, 'unknown') as site_maker,
          count(distinct d.id)::int as dealers,
          count(distinct d.id) filter (where l.reach = 'not_reachable')::int as not_reachable,
          count(distinct d.id) filter (where l.reach = 'not_reachable' and l.has_form = 'yes')::int as with_form,
          count(distinct d.id) filter (where w.dealer_id is not null)::int as written_to,
          count(distinct d.id) filter (where w.reply = 'no_reply')::int as no_reply,
          count(distinct d.id) filter (where w.reply in ('asked_for_phone_or_call', 'asked_to_text'))::int as asked,
          count(distinct d.id) filter (where ${classed("needs_free_text")})::int as free_text,
          count(distinct d.id) filter (where ${classed("quote_in_attachment")})::int as in_attachment,
          count(distinct d.id) filter (where ${classed("asked_about_ambaron")})::int as about_ambaron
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
      emailsByClass,
      unverifiedStops: stops?.stops ?? 0,
      bySiteMaker: bySiteMaker.map((row) => ({
        siteMaker: row.site_maker,
        dealers: row.dealers,
        notReachable: row.not_reachable,
        withForm: row.with_form,
        writtenTo: row.written_to,
        noReply: row.no_reply,
        askedForCallOrText: row.asked,
        needsFreeText: row.free_text,
        quoteInAttachment: row.in_attachment,
        askedAboutAmbaron: row.about_ambaron,
      })),
    };
  });
}

/** The rows of a plain query, whichever driver ran it. */
async function rows<Row>(tx: Tx, query: SQL): Promise<Row[]> {
  const result: unknown = await tx.execute(query);
  return (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Row[];
}
