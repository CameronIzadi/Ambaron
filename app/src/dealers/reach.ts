// How a dealer on Ambaron's own list is to be reached, if at all (docs/dealers.md, "How a dealer
// is reached"). One pure function over the dealer's row and its no, which the reach shown before
// paying counts, the buyer is shown, and openDealerThread obeys; the one check of a dealer's no,
// which every channel asks; and the buyer's record of what the answer was for each dealer with a
// comparable car, the evidence for whether forms or texting are ever added.
//
// Everything here reads only what the run role may read (the shared list and the do-not-contact
// record) or writes only the buyer's own rows, so it works in a buyer's scope and as the owner.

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

export type DealerRow = typeof dealers.$inferSelect;
export type SuppressionRow = Pick<
  typeof dealerSuppressions.$inferSelect,
  "scope" | "address" | "dealerId"
>;

/** Why a dealer cannot be written to, in fixed words the counts and the buyer's text are built from. */
export type NotReachableReason =
  | "no_visible_address"
  | "site_refused"
  | "site_unreadable"
  | "no_website"
  | "not_read_yet";

/** The addresses a dealer can be written to at, in the order they are preferred. */
export type ReachKind = "agreed_address" | "published_sales_address" | "internet_sales_person";

export type Reach =
  | { kind: ReachKind; address: string }
  | {
      kind: "not_reachable";
      reason: NotReachableReason;
      /** For site_refused: where the reader was refused. */
      refusedAt: SiteStep | null;
      /** Whether the dealer's site has an inquiry form, and whether it demands a phone number. */
      hasForm: SiteFact;
      formDemandsPhone: SiteFact;
    }
  | { kind: "suppressed" };

/**
 * How a dealer is to be reached, in this order of preference: the address it agreed to on
 * Ambaron's list (set only once that agreement is confirmed); its own published sales address; a
 * person it lists as internet sales manager or director, at an address a visitor can see. The two
 * kinds of published address are kept apart because the counts are wanted apart. An address that
 * said no is passed over for the next; a dealer that said no, or whose every address did, is
 * "suppressed". A dealer with none is not reachable, for one reason, with the two facts about its
 * form beside it.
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
  // The reader keeps only an address a visitor can see; one stored as not visible is never used.
  if (dealer.publishedAddress && dealer.addressVisible !== false) {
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
  const hasForm = formOf(dealer);
  const formDemandsPhone: SiteFact =
    hasForm === true
      ? (dealer.formFields ?? []).some((field) => field.kind === "phone" && field.required)
      : hasForm;
  return {
    kind: "not_reachable",
    reason: whyNotReachable(dealer),
    refusedAt: dealer.siteState === "refused" ? (dealer.siteRefusedStep ?? null) : null,
    hasForm,
    formDemandsPhone,
  };
}

function whyNotReachable(dealer: DealerRow): NotReachableReason {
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

/** Whether the stored reading showed an inquiry form, as hasInquiryForm says of a reading. */
function formOf(dealer: DealerRow): SiteFact {
  if (dealer.formUrl) {
    return true;
  }
  if (dealer.siteState !== "read") {
    return "unknown";
  }
  return dealer.formByScript ? "unknown" : false;
}

/** A fact as the evidence stores it. */
export function storedFact(fact: SiteFact): StoredSiteFact {
  return fact === "unknown" ? "unknown" : fact ? "yes" : "no";
}

/**
 * Whether a dealer, or an address, asked not to be contacted: the one check of a dealer's no, in
 * the transaction it is given. Every channel asks it before anything goes to a dealer: the grant
 * of an email and the outbox's claim of one today, and whatever channel is added later. Either
 * part may be left out.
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
    .select({ id: dealerSuppressions.id })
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

/** A dealer on the list by the listings provider's id for it, read where the run role may. */
export async function dealerByRef(
  tx: Tx,
  provider: string,
  providerRef: string,
): Promise<DealerRow | undefined> {
  const [row] = await tx
    .select()
    .from(dealers)
    .where(and(eq(dealers.provider, provider), eq(dealers.providerRef, providerRef)))
    .limit(1);
  return row;
}

/** How a dealer on the list is reached now, read with its no's. */
export async function reachOfDealer(tx: Tx, dealer: DealerRow): Promise<Reach> {
  return reachOf(dealer, await suppressionsFor(tx, dealer));
}

/**
 * Records, for the buyer whose scope the transaction is in, how reachOf answered for one dealer
 * with a comparable car: one row for a pass and a dealer, or, before the buyer has a pass, one for
 * a search and a dealer. A later look at the same dealer replaces what an earlier one found.
 * Called when the pass works out whom it can contact: the reach shown before paying, and the
 * start of outreach (openDealerThread).
 */
export async function recordReach(
  tx: Tx,
  input: {
    customerId: string;
    key: { passId: string } | { searchId: string };
    dealerId: string;
    listingId: string | null;
    reach: Reach;
    at: Date;
  },
): Promise<void> {
  const reach = input.reach;
  const found = {
    listingId: input.listingId,
    reach: reach.kind,
    reachReason: reach.kind === "not_reachable" ? reach.reason : null,
    refusedStep: reach.kind === "not_reachable" ? reach.refusedAt : null,
    hasForm: reach.kind === "not_reachable" ? storedFact(reach.hasForm) : ("unknown" as const),
    formDemandsPhone:
      reach.kind === "not_reachable" ? storedFact(reach.formDemandsPhone) : ("unknown" as const),
    lookedAt: input.at,
  };
  const values = {
    customerId: input.customerId,
    dealerId: input.dealerId,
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
        target: [passDealers.passId, passDealers.dealerId],
        targetWhere: isNotNull(passDealers.passId),
        set: found,
      });
  } else {
    await tx
      .insert(passDealers)
      .values(values)
      .onConflictDoUpdate({
        target: [passDealers.searchId, passDealers.dealerId],
        targetWhere: isNull(passDealers.passId),
        set: found,
      });
  }
}
