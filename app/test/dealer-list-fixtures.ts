// What the tests of Ambaron's own list of dealers share: an app with the dealer channel's stand-in,
// a buyer in Florida with a live Buying Pass and cars at dealers on the list, and a dealer's reply
// delivered through the webhook as SES and SNS would deliver it. Every name and address here is
// invented, on .example and .test domains. Nothing reaches the network.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { idempotencyKey } from "../src/core/ids.js";
import type { Database, Db } from "../src/db/client.js";
import { dealers, dealerThreads, passes } from "../src/db/schema/pass.js";
import { listings, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { ensureDealer, storeSiteReading } from "../src/dealers/directory.js";
import type { FakeDealerEmail } from "../src/dealers/fake.js";
import { StandInMailServers } from "../src/dealers/mail-servers.js";
import { recordDealerEmail } from "../src/dealers/outgoing.js";
import type { DealerOutreach } from "../src/dealers/outreach.js";
import type { DealerRow } from "../src/dealers/reach.js";
import type { SiteReading } from "../src/dealers/site.js";
import { openThread } from "../src/dealers/threads.js";
import { type Harness, harness, newPhone, replyOnce } from "./helpers.js";
import { rawMail } from "./mail-fixtures.js";

export const DOMAIN = "deals.example.org";

export function listApp(
  database: Database,
  settings: Record<string, string> = {},
  /** The Buying Pass's answer, in place of the pass's own; the pass's own when left out. */
  outreach?: DealerOutreach,
): { h: Harness; fake: FakeDealerEmail } {
  const h = harness(database, {
    script: replyOnce("hello"),
    settings: { DEALER_EMAIL: "stand-in", DEALER_EMAIL_DOMAIN: DOMAIN, ...settings },
    ...(outreach ? { dealerOutreach: outreach } : {}),
  });
  const fake = h.ambaron.fakeDealerEmail;
  if (!fake) {
    throw new Error("the stand-in should be on");
  }
  return { h, fake };
}

let made = 0;
/** A word no other test of the file uses. */
export function unique(prefix: string): string {
  made += 1;
  return `${prefix}${made}${randomUUID().slice(0, 6)}`;
}

/** A buyer who texted, with an active search at a ZIP code (Florida's unless told otherwise). */
export async function newBuyer(
  h: Harness,
  zip = "33101",
): Promise<{ scope: Scope; searchId: string }> {
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const [search] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(searches)
      .values({
        customerId: scope.customerId,
        makes: ["Honda"],
        postalCode: zip,
        status: "active",
      })
      .returning({ id: searches.id }),
  );
  return { scope, searchId: search?.id ?? "" };
}

/** A live pass for the buyer, as a paid answer leaves one, ending in a day. */
export async function livePass(h: Harness, scope: Scope): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(passes)
      .values({
        customerId: scope.customerId,
        provider: "stand-in",
        providerSessionId: `cs_test_${randomUUID().replaceAll("-", "")}`,
        offeredAt: new Date(),
        status: "live",
        boughtAt: sql`now()`,
        startsAt: sql`now()`,
        endsAt: sql`now() + interval '1 day'`,
        // A bought pass names its payment unless a code made it free (passes_bought_has_payment).
        amountPaidCents: 0,
      })
      .returning({ id: passes.id }),
  );
  return row?.id ?? "";
}

/** A reading of a dealer's site that found a sales address a visitor can see. */
export function readingWith(
  address: string,
  kind: "role" | "internet_sales_staff" = "role",
): SiteReading {
  return {
    state: "read",
    stoppedAt: null,
    reason: null,
    pages: ["https://dealer.example/"],
    address: {
      address,
      kind,
      sourceUrl: "https://dealer.example/contact",
      title: kind === "role" ? "Sales" : "Internet Sales Manager",
    },
    form: null,
    formByScript: false,
    siteMaker: "Dealer.com",
    hiddenAddressSeen: false,
    readAt: new Date(),
  };
}

/** A dealer on the list, with a published sales address unless told otherwise. */
export async function listedDealer(
  h: Harness,
  options: { address?: string | null; reading?: SiteReading; state?: string } = {},
): Promise<DealerRow> {
  const ref = unique("dealer-");
  const dealer = await ensureDealer(h.ambaron.db, {
    provider: "stand-in",
    providerRef: ref,
    name: `${ref} Motors`,
    website: `https://${ref.toLowerCase()}.example/`,
  });
  const address =
    options.address === undefined ? `sales@${ref.toLowerCase()}.example` : options.address;
  const reading = options.reading ?? (address ? readingWith(address) : undefined);
  if (reading) {
    await storeSiteReading(h.ambaron.db, dealer.id, reading, {
      mailServers: new StandInMailServers(),
    });
  }
  const [stored] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(dealers).where(eq(dealers.id, dealer.id)),
  );
  return stored as DealerRow;
}

/** A car of the buyer's search at this dealer, stored as the search's first results are. */
export async function carAt(
  h: Harness,
  buyer: { scope: Scope; searchId: string },
  dealer: DealerRow,
  state = "FL",
): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(listings)
      .values({
        customerId: buyer.scope.customerId,
        searchId: buyer.searchId,
        provider: dealer.provider,
        providerRef: unique("car-"),
        vin: unique("VIN").slice(0, 17).toUpperCase(),
        year: 2023,
        make: "Honda",
        model: "CR-V",
        price: 27_000,
        dealerRef: dealer.providerRef,
        dealerName: dealer.name,
        dealerState: state,
        expiresAt: new Date(Date.now() + 7 * 86_400_000),
      })
      .returning({ id: listings.id }),
  );
  return row?.id ?? "";
}

/** Records and sends one email in a thread, as the outbox sends one. Answers its action's id. */
export async function sendInThread(
  h: Harness,
  scope: Scope,
  threadId: string,
): Promise<{ status: string; actionId?: string; reason?: string }> {
  const recorded = await scope.run((tx) =>
    recordDealerEmail(
      tx,
      {
        outbox: h.ambaron.outbox,
        channelOn: true,
        outreach: h.ambaron.dealerOutreach,
        emailsPerDay: h.ambaron.config.DEALER_EMAILS_PER_THREAD_PER_DAY,
      },
      {
        customerId: scope.customerId,
        idempotencyKey: idempotencyKey("dealer-list-test", randomUUID()),
        threadId,
        subject: "Out-the-door price request: 2023 Honda CR-V",
        text: "Hello,\n\nCould you send an itemized out-the-door price?\n",
      },
    ),
  );
  if (recorded.status !== "recorded") {
    return { status: "refused", reason: recorded.reason };
  }
  const sent = await h.ambaron.outbox.dispatch(scope, recorded.action.id);
  return { status: sent.status, actionId: recorded.action.id };
}

/**
 * A dealer's reply to a thread, delivered to the webhook as SES and SNS would deliver it. Its
 * envelope sender is the stand-in's, `bounce@dealer.example`, aligned with the default sender's
 * domain, unless `source` is given; it carries a DKIM signature for each of `dkim`'s domains.
 */
export async function replyFromDealer(
  h: Harness,
  fake: FakeDealerEmail,
  thread: { ourAddress: string },
  text: string,
  from = "Pat at the dealer <sales@dealer.example>",
  options: { dmarc?: string; html?: string; source?: string; dkim?: string[] } = {},
): Promise<Response> {
  const { body } = fake.receive(
    rawMail({
      to: thread.ourAddress,
      from,
      ...(options.html !== undefined ? { html: options.html } : { text }),
      ...(options.dkim ? { dkimSignatures: options.dkim.map((d) => `v=1; d=${d}; b=q`) } : {}),
    }),
    [thread.ourAddress],
    {
      at: h.clock.now(),
      ...(options.dmarc ? { verdicts: { dmarc: options.dmarc } } : {}),
      ...(options.source !== undefined ? { source: options.source } : {}),
    },
  );
  return h.ambaron.http.request("/webhooks/dealer-email", {
    method: "POST",
    body,
    headers: { "content-type": "text/plain; charset=UTF-8" },
  });
}

/**
 * A thread of a buyer's pass with a dealer on the list, at an address, written as the owner, as
 * openDealerThread writes one (a run may not insert a thread), so that the outbox's claim finds it
 * bound to the buyer's live pass and to the dealer's address. The buyer's live pass is made when
 * there is none (or one of `passStatus`), and a dealer whose published address is the thread's
 * when none is given; a dealer given with no address of its own gets the thread's as published.
 */
export async function boundThread(
  db: Db,
  customerId: string,
  options: {
    theirAddress?: string;
    dealer?: { id: string } | null;
    passStatus?: "live" | "offered";
    domain?: string;
  } = {},
) {
  const theirAddress = (options.theirAddress ?? `${unique("sales")}@dealer.example`).toLowerCase();
  return systemRun(db, async (tx) => {
    const [live] = await tx
      .select({ id: passes.id })
      .from(passes)
      .where(eq(passes.customerId, customerId))
      .orderBy(sql`${passes.status} = 'live' desc`)
      .limit(1);
    let passId = live?.id;
    if (!passId) {
      const offered = options.passStatus === "offered";
      const [made] = await tx
        .insert(passes)
        .values({
          customerId,
          provider: "stand-in",
          providerSessionId: `cs_test_${randomUUID().replaceAll("-", "")}`,
          offeredAt: new Date(),
          status: offered ? "offered" : "live",
          ...(offered
            ? {}
            : {
                boughtAt: sql`now()`,
                startsAt: sql`now()`,
                endsAt: sql`now() + interval '1 day'`,
                amountPaidCents: 0,
              }),
        })
        .returning({ id: passes.id });
      passId = made?.id ?? "";
    }
    let dealerId = options.dealer?.id;
    if (!dealerId) {
      const ref = unique("dealer-");
      const [made] = await tx
        .insert(dealers)
        .values({
          provider: "stand-in",
          providerRef: ref,
          name: `${ref} Motors`,
          website: `https://${ref.toLowerCase()}.example/`,
        })
        .returning({ id: dealers.id });
      dealerId = made?.id ?? "";
    }
    await tx.execute(sql`update dealers set published_address = ${theirAddress},
      address_kind = 'role', address_visible = true, site_state = 'read',
      address_mail = 'accepts', address_mail_checked_at = now()
      where id = ${dealerId} and published_address is null and agreed_address is null`);
    return openThread(tx, {
      customerId,
      counterparty: "dealer",
      theirAddress,
      domain: options.domain ?? DOMAIN,
      about: {
        passId,
        listingId: null,
        dealerId,
        wave: 1,
        reachedBy: "published_sales_address",
      },
    });
  });
}

/** A thread of the buyer's with a dealer on the list, at an address, bound as boundThread binds one. */
export async function threadWith(
  h: Harness,
  scope: Scope,
  dealer: DealerRow | null,
  theirAddress: string,
) {
  return boundThread(h.ambaron.db, scope.customerId, { theirAddress, dealer });
}

/** The thread as stored, read as the owner. */
export async function threadNow(h: Harness, id: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(dealerThreads).where(eq(dealerThreads.id, id)),
  );
  return row;
}
