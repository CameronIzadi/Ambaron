// A buyer of the app as wired, with a live Buying Pass, a dealer's thread about a stored car, and
// one dealer's email in it whose event a run holds: what the tests of a dealer's run need. Every
// buyer, dealer, address and car here is invented.

import { eq, sql } from "drizzle-orm";
import type { Database } from "../src/db/client.js";
import { type DealerEmailVerdicts, dealers, dealerThreads, passes } from "../src/db/schema/pass.js";
import { events, searches } from "../src/db/schema.js";
import { type Claim, customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { openThread } from "../src/dealers/threads.js";
import { type Harness, newPhone } from "./helpers.js";
import { addInbound, addListing, DEALER, NOW, QUOTE_TEXT, unique } from "./quote-fixtures.js";

export interface DealerBuyer {
  phone: string;
  scope: Scope;
  customerId: string;
  threadId: string;
  ourAddress: string;
  listingId: string;
  searchId: string;
  dealerId: string;
  passId: string | null;
  /** The dealer's email the run is about, and the run's hold on its event. */
  emailId: string;
  eventId: string;
  claim: Claim;
  runScope: Scope;
}

/** A pass of the buyer's as a paid answer leaves one: live for a day, past its end, or ended. */
export async function givePass(
  database: Database,
  customerId: string,
  kind: "live" | "past_end" | "ended" = "live",
): Promise<string> {
  const [row] = await systemRun(database.db, (tx) =>
    tx
      .insert(passes)
      .values({
        customerId,
        provider: "stand-in",
        providerSessionId: unique("cs_test"),
        offeredAt: new Date(),
        // A pass that was bought has its payment, or an explicit zero (passes_bought_has_payment).
        amountPaidCents: 0,
        status: kind === "ended" ? "ended" : "live",
        boughtAt: sql`now() - interval '2 days'`,
        startsAt: sql`now() - interval '2 days'`,
        endsAt: kind === "live" ? sql`now() + interval '1 day'` : sql`now() - interval '1 hour'`,
        ...(kind === "ended" ? { endReason: "expired" as const, endedAt: sql`now()` } : {}),
      })
      .returning({ id: passes.id }),
  );
  return row?.id ?? "";
}

/** A greeted buyer, a live pass (unless told otherwise), and a thread with one dealer email. */
export async function dealerBuyer(
  h: Harness,
  database: Database,
  over: {
    pass?: "live" | "past_end" | "ended" | "none";
    text?: string;
    from?: string;
    verdicts?: DealerEmailVerdicts | null;
    counterparty?: "dealer" | "shipper";
    /** A thread with no dealer of Ambaron's list (only with pass "none": a pass's thread names one). */
    unlisted?: boolean;
  } = {},
): Promise<DealerBuyer> {
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const { customerId } = scope;
  const pass = over.pass ?? "live";
  const passId = pass === "none" ? null : await givePass(database, customerId, pass);
  const [dealer] = await systemRun(database.db, (tx) =>
    tx
      .insert(dealers)
      .values({
        provider: "stand-in",
        providerRef: unique("dealer"),
        name: "Coral Springs Honda",
        // Reached at the published sales address the thread is to, as openDealerThread does.
        publishedAddress: DEALER,
        addressKind: "role",
        addressVisible: true,
        addressMail: "accepts",
        addressMailCheckedAt: new Date(),
      })
      .returning({ id: dealers.id }),
  );
  const { listingId, searchId } = await addListing(database, customerId);
  // A search read back to the buyer, whose ZIP code the pass is sold by and a reply names.
  await systemRun(database.db, (tx) =>
    tx.update(searches).set({ status: "active" }).where(eq(searches.id, searchId)),
  );
  // Opened as the owner, as openDealerThread opens a pass's thread: a run may not insert one.
  const thread = await systemRun(database.db, async (tx) => {
    const opened = await openThread(tx, {
      customerId,
      counterparty: over.counterparty ?? "dealer",
      theirAddress: DEALER,
      domain: "deals.example.org",
    });
    await tx
      .update(dealerThreads)
      .set({
        passId,
        listingId,
        dealerId: over.unlisted ? null : (dealer?.id ?? null),
        ...(passId ? { wave: 1, reachedBy: "published_sales_address" as const } : {}),
      })
      .where(eq(dealerThreads.id, opened.id));
    return opened;
  });
  const { eventId, emailId } = await addInbound(database, scope, thread.id, thread.ourAddress, {
    text: over.text ?? QUOTE_TEXT,
    ...(over.from ? { from: over.from } : {}),
    ...(over.verdicts !== undefined ? { verdicts: over.verdicts } : {}),
  });
  const claim: Claim = { eventId, attempt: 1, now: () => NOW };
  return {
    phone,
    scope,
    customerId,
    threadId: thread.id,
    ourAddress: thread.ourAddress,
    listingId,
    searchId,
    dealerId: dealer?.id ?? "",
    passId,
    emailId,
    eventId,
    claim,
    runScope: customerScope(database.db, customerId, claim),
  };
}

/** Another email from the dealer in the same thread, with the claim of the run it starts. */
export async function anotherEmail(
  database: Database,
  buyer: DealerBuyer,
  text: string,
): Promise<{ emailId: string; eventId: string; claim: Claim }> {
  const { eventId, emailId } = await addInbound(
    database,
    buyer.scope,
    buyer.threadId,
    buyer.ourAddress,
    { text },
  );
  return { emailId, eventId, claim: { eventId, attempt: 1, now: () => NOW } };
}

/** Ends a run's hold on its event, as a finished run leaves it, so later texts are not held behind it. */
export async function finishEvent(database: Database, eventId: string): Promise<void> {
  await systemRun(database.db, (tx) =>
    tx.update(events).set({ status: "done" }).where(eq(events.id, eventId)),
  );
}
