// How a dealer on Ambaron's own list is to be reached, if at all (docs/dealers.md, "How a dealer
// is reached"). One pure function over the dealer's routing facts and its no, which the reach
// shown before paying counts, the buyer is shown, openDealerThread obeys and the outbox's claim
// asks again; the one check of a dealer's no, which every channel asks; and the buyer's record of
// what the answer was for each dealer with a comparable car, the evidence for whether forms or
// texting are ever added.
//
// Everything here reads only the columns the run role may read of the shared list and the
// do-not-contact record (REACH_COLUMNS; the dealer list's migration says why each), or writes only
// the buyer's own rows, so it works in a buyer's scope and as the owner.

import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  dealerSuppressions,
  dealers,
  passDealers,
  type SiteStep,
  type StoredSiteFact,
} from "../db/schema/pass.js";
import type { SiteFact } from "./site.js";

/**
 * The columns of a dealer a buyer's run may read: its identity and its routing facts, and nothing
 * that says when or through whom anything happened. Every read of a dealer in a buyer's scope
 * selects these and no more, since the run role has no right on the others.
 */
export const REACH_COLUMNS = {
  id: dealers.id,
  provider: dealers.provider,
  providerRef: dealers.providerRef,
  name: dealers.name,
  website: dealers.website,
  publishedAddress: dealers.publishedAddress,
  addressKind: dealers.addressKind,
  addressVisible: dealers.addressVisible,
  addressMail: dealers.addressMail,
  agreedAddress: dealers.agreedAddress,
  siteState: dealers.siteState,
  siteRefusedStep: dealers.siteRefusedStep,
  formUrl: dealers.formUrl,
  formFields: dealers.formFields,
  formByScript: dealers.formByScript,
  formComplete: dealers.formComplete,
};

/** A dealer's routing facts, as a buyer's run reads them. A whole row of dealers is one too. */
export type DealerRow = {
  [K in keyof typeof REACH_COLUMNS]: (typeof dealers.$inferSelect)[K];
};
/** A whole dealer's row, as only owner-role code reads it. */
export type DealerRecord = typeof dealers.$inferSelect;
export type SuppressionRow = Pick<
  typeof dealerSuppressions.$inferSelect,
  "scope" | "address" | "dealerId"
>;

/** Why a dealer cannot be written to, in fixed words the counts and the buyer's text are built from. */
export type NotReachableReason =
  | "no_visible_address"
  | "no_mail_server"
  | "mail_server_not_known"
  | "site_refused"
  | "site_unreadable"
  | "no_website"
  | "not_read_yet";

/** The addresses a dealer can be written to at, in the order they are preferred. */
export type ReachKind = "agreed_address" | "published_sales_address" | "internet_sales_person";

/** Whether the dealer's site has an inquiry form, and whether it demands a phone number. */
export interface FormFacts {
  hasForm: SiteFact;
  formDemandsPhone: SiteFact;
}

export type Reach =
  | { kind: ReachKind; address: string }
  | {
      kind: "not_reachable";
      reason: NotReachableReason;
      /** For site_refused: where the reader was refused. */
      refusedAt: SiteStep | null;
      hasForm: SiteFact;
      formDemandsPhone: SiteFact;
    }
  | { kind: "suppressed" };

/**
 * How a dealer is to be reached, in this order of preference: the address it agreed to on
 * Ambaron's list (set only once that agreement is confirmed); its own published sales address; a
 * person it lists as internet sales manager or director, at an address a visitor can see, whose
 * domain's mail servers one lookup found when it was taken (address_mail "accepts"). The two
 * kinds of published address are kept apart because the counts are wanted apart. A published
 * address is used only when it is stored as visible: not visible and not known are the same here.
 * An address that said no is passed over for the next; a dealer that said no, or whose every
 * address did, is "suppressed". A dealer with none is not reachable, for one reason, with the two
 * facts about its form beside it.
 */
export function reachOf(dealer: DealerRow, suppressions: readonly SuppressionRow[]): Reach {
  if (suppressions.some((row) => row.scope === "dealer" && row.dealerId === dealer.id)) {
    return { kind: "suppressed" };
  }
  const saidNo = new Set(
    suppressions
      .filter((row) => row.scope === "address" && row.address !== null)
      .map((row) => (row.address as string).toLowerCase()),
  );
  const candidates: { kind: ReachKind; address: string }[] = [];
  if (dealer.agreedAddress) {
    candidates.push({ kind: "agreed_address", address: dealer.agreedAddress });
  }
  if (
    dealer.publishedAddress &&
    dealer.addressVisible === true &&
    dealer.addressMail === "accepts"
  ) {
    candidates.push({
      kind:
        dealer.addressKind === "internet_sales_staff"
          ? "internet_sales_person"
          : "published_sales_address",
      address: dealer.publishedAddress,
    });
  }
  const free = candidates.find((candidate) => !saidNo.has(candidate.address.toLowerCase()));
  if (free) {
    return free;
  }
  if (candidates.length > 0) {
    return { kind: "suppressed" };
  }
  const reason = whyNotReachable(dealer);
  return {
    kind: "not_reachable",
    reason,
    // Only with site_refused, which the stored reach row's CHECK holds it to: a site refused on a
    // later page after a visible address was read gives a mail server's reason, and no step.
    refusedAt: reason === "site_refused" ? (dealer.siteRefusedStep ?? null) : null,
    ...formFactsOf(dealer),
  };
}

function whyNotReachable(dealer: DealerRow): NotReachableReason {
  // A visible address whose domain's mail servers were not found, or not known, is the reason.
  if (dealer.publishedAddress && dealer.addressVisible === true) {
    return dealer.addressMail === "not_known" || dealer.addressMail === null
      ? "mail_server_not_known"
      : "no_mail_server";
  }
  if (!dealer.website) {
    return "no_website";
  }
  switch (dealer.siteState) {
    case "read":
      return "no_visible_address";
    case "refused":
      return "site_refused";
    case "unreadable":
      return "site_unreadable";
    default:
      return "not_read_yet";
  }
}

/**
 * What the stored reading says of the dealer's form, as the reader says it of a reading
 * (hasInquiryForm and formDemandsPhone in src/dealers/site.ts): a form found is a form; a site read
 * to the end with none, and no sign of one built by script, has none; anything else is not known.
 * A phone is demanded when a required phone field was read, not demanded when the form was read
 * whole without one, and not known otherwise.
 */
export function formFactsOf(dealer: DealerRow): FormFacts {
  const hasForm: SiteFact = dealer.formUrl
    ? true
    : dealer.siteState === "read" && !dealer.formByScript
      ? false
      : "unknown";
  if (hasForm !== true) {
    return { hasForm, formDemandsPhone: "unknown" };
  }
  if ((dealer.formFields ?? []).some((field) => field.kind === "phone" && field.required)) {
    return { hasForm, formDemandsPhone: true };
  }
  return { hasForm, formDemandsPhone: dealer.formComplete === true ? false : "unknown" };
}

/** A fact as the evidence stores it. */
export function storedFact(fact: SiteFact): StoredSiteFact {
  return fact === "unknown" ? "unknown" : fact ? "yes" : "no";
}

/**
 * Whether a dealer, or an address, asked not to be contacted: the one check of a dealer's no, in
 * the transaction it is given. Every channel asks it before anything goes to a dealer: the grant
 * of an email and the outbox's claim of one today, and whatever channel is added later. Either
 * part may be left out. Take the dealer's and the address's locks first (lockDealerKeys in
 * src/dealers/locks.ts) wherever its answer decides a write.
 */
export async function isSuppressed(
  tx: Tx,
  target: { dealerId?: string | null | undefined; address?: string | null | undefined },
): Promise<boolean> {
  const conditions = [];
  if (target.dealerId) {
    conditions.push(
      and(eq(dealerSuppressions.scope, "dealer"), eq(dealerSuppressions.dealerId, target.dealerId)),
    );
  }
  if (target.address) {
    conditions.push(
      and(
        eq(dealerSuppressions.scope, "address"),
        eq(dealerSuppressions.address, target.address.trim().toLowerCase()),
      ),
    );
  }
  if (conditions.length === 0) {
    return false;
  }
  const [row] = await tx
    .select({ scope: dealerSuppressions.scope })
    .from(dealerSuppressions)
    .where(or(...conditions))
    .limit(1);
  return row !== undefined;
}

/** The no's that bear on one dealer: its own, and its agreed and published addresses'. */
export async function suppressionsFor(tx: Tx, dealer: DealerRow): Promise<SuppressionRow[]> {
  const addresses = [dealer.agreedAddress, dealer.publishedAddress].filter(
    (address): address is string => typeof address === "string",
  );
  return tx
    .select({
      scope: dealerSuppressions.scope,
      address: dealerSuppressions.address,
      dealerId: dealerSuppressions.dealerId,
    })
    .from(dealerSuppressions)
    .where(
      or(
        and(eq(dealerSuppressions.scope, "dealer"), eq(dealerSuppressions.dealerId, dealer.id)),
        addresses.length > 0
          ? and(
              eq(dealerSuppressions.scope, "address"),
              inArray(dealerSuppressions.address, addresses),
            )
          : sql`false`,
      ),
    );
}

/** A dealer on the list by the listings provider's id for it, its routing facts only. */
export async function dealerByRef(
  tx: Tx,
  provider: string,
  providerRef: string,
): Promise<DealerRow | undefined> {
  const [row] = await tx
    .select(REACH_COLUMNS)
    .from(dealers)
    .where(and(eq(dealers.provider, provider), eq(dealers.providerRef, providerRef)))
    .limit(1);
  return row;
}

/** A dealer on the list by its id, its routing facts only. */
export async function dealerById(tx: Tx, id: string): Promise<DealerRow | undefined> {
  const [row] = await tx.select(REACH_COLUMNS).from(dealers).where(eq(dealers.id, id)).limit(1);
  return row;
}

/** How a dealer on the list is reached now, read with its no's. */
export async function reachOfDealer(tx: Tx, dealer: DealerRow): Promise<Reach> {
  return reachOf(dealer, await suppressionsFor(tx, dealer));
}

/**
 * Records, for the buyer named, how reachOf answered for one dealer with a comparable car, with
 * the form's two facts whatever the answer: one row for a pass and a dealer, or, before the buyer
 * has a pass, one for a search and a dealer. A later look at the same dealer refreshes what an
 * earlier one found. Called when the pass works out whom it can contact: the reach shown before
 * paying, and every opening of a thread (openDealerThread).
 */
export async function recordReach(
  tx: Tx,
  input: {
    customerId: string;
    key: { passId: string } | { searchId: string };
    dealer: DealerRow;
    listingId: string | null;
    reach: Reach;
    at: Date;
  },
): Promise<void> {
  const reach = input.reach;
  const facts = formFactsOf(input.dealer);
  const found = {
    listingId: input.listingId,
    reach: reach.kind,
    reachReason: reach.kind === "not_reachable" ? reach.reason : null,
    refusedStep: reach.kind === "not_reachable" ? reach.refusedAt : null,
    hasForm: storedFact(facts.hasForm),
    formDemandsPhone: storedFact(facts.formDemandsPhone),
    lookedAt: input.at,
  };
  const values = {
    customerId: input.customerId,
    dealerId: input.dealer.id,
    ...("passId" in input.key
      ? { passId: input.key.passId }
      : { passId: null, searchId: input.key.searchId }),
    ...found,
  };
  if ("passId" in input.key) {
    await tx
      .insert(passDealers)
      .values(values)
      .onConflictDoUpdate({
        target: [passDealers.customerId, passDealers.passId, passDealers.dealerId],
        targetWhere: isNotNull(passDealers.passId),
        set: found,
      });
  } else {
    await tx
      .insert(passDealers)
      .values(values)
      .onConflictDoUpdate({
        target: [passDealers.customerId, passDealers.searchId, passDealers.dealerId],
        targetWhere: isNull(passDealers.passId),
        set: found,
      });
  }
}
