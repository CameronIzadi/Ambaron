// What a migrated database holds Ambaron's own list of dealers to (docs/dealers.md, "The dealer
// list"): the two shared tables the run role may only read, the four it has no right on at all,
// a buyer's own record of the dealers a pass looked at, and what a thread of a pass carries.

import { eq, type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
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
  passDealers,
  passes,
} from "../src/db/schema/pass.js";
import { actions, customers, listings, searches } from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { openThread } from "../src/dealers/threads.js";
import { freshDatabase, refusal } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

let counter = 0;
function unique(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}`;
}

async function newScope(): Promise<Scope> {
  const [customer] = await systemRun(database.db, (tx) =>
    tx.insert(customers).values({}).returning({ id: customers.id }),
  );
  return customerScope(database.db, customer?.id ?? "");
}

async function rowsOf<Row>(query: SQL): Promise<Row[]> {
  const result: unknown = await systemRun(database.db, (tx) => tx.execute(query));
  return (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Row[];
}

/** The run role's direct rights on a table and its columns, as the database lists them. */
async function rightsOn(table: string): Promise<string[]> {
  const rows = await rowsOf<{ line: string }>(sql`
    select 'table ' || a.privilege_type as line
      from pg_class c, aclexplode(c.relacl) a
     where c.relname = ${table} and a.grantee = 'ambaron_app'::regrole
    union all
    select 'column ' || t.attname || ' ' || a.privilege_type
      from pg_attribute t join pg_class c on c.oid = t.attrelid, aclexplode(t.attacl) a
     where c.relname = ${table} and a.grantee = 'ambaron_app'::regrole
    order by 1`);
  return rows.map((row) => row.line);
}

/** A dealer on the list, as the owner stores one. */
async function addDealer(over: Partial<typeof dealers.$inferInsert> = {}): Promise<string> {
  const [row] = await systemRun(database.db, (tx) =>
    tx
      .insert(dealers)
      .values({
        provider: "stand-in",
        providerRef: unique("dealer"),
        name: "Bayside Motors",
        ...over,
      })
      .returning({ id: dealers.id }),
  );
  if (!row) {
    throw new Error("could not add the dealer");
  }
  return row.id;
}

async function addSearch(scope: Scope): Promise<string> {
  const [row] = await scope.run((tx) =>
    tx
      .insert(searches)
      .values({ customerId: scope.customerId, makes: ["Honda"], postalCode: "33101" })
      .returning({ id: searches.id }),
  );
  return row?.id ?? "";
}

async function addListing(scope: Scope, searchId: string): Promise<string> {
  const [row] = await scope.run((tx) =>
    tx
      .insert(listings)
      .values({
        customerId: scope.customerId,
        searchId,
        provider: "stand-in",
        providerRef: unique("ref"),
        vin: unique("VIN"),
        year: 2022,
        make: "Honda",
        model: "CR-V",
        price: 25_480,
        expiresAt: new Date(Date.now() + 7 * 86_400_000),
      })
      .returning({ id: listings.id }),
  );
  return row?.id ?? "";
}

/** What a run may read of a dealer: its routing facts (the dealer list's migration says why each). */
const DEALER_ROUTING = [
  "id",
  "provider",
  "provider_ref",
  "name",
  "website",
  "published_address",
  "address_kind",
  "address_visible",
  "address_mail",
  "agreed_address",
  "site_state",
  "site_refused_step",
  "form_url",
  "form_fields",
  "form_by_script",
  "form_complete",
];
/** What a run may not read of a dealer: when and through whom anything happened, and what is not routing. */
const DEALER_HIDDEN = [
  "first_seen_at",
  "address_source_url",
  "address_title",
  "address_found_at",
  "address_mail_checked_at",
  "form_challenge",
  "form_found_at",
  "site_maker",
  "site_read_at",
  "agreed_via",
  "agreed_at",
  "agreed_optin_id",
  "asked_about_future_at",
];

describe("the shared list of dealers and the do-not-contact record", () => {
  it("gives the run role a read of the routing facts alone, column by column, and no write", async () => {
    expect(await rightsOn("dealers")).toEqual(
      DEALER_ROUTING.map((column) => `column ${column} SELECT`).sort(),
    );
    expect(await rightsOn("dealer_suppressions")).toEqual([
      "column address SELECT",
      "column dealer_id SELECT",
      "column scope SELECT",
    ]);
    const scope = await newScope();
    const dealerId = await addDealer({
      publishedAddress: "sales@bayside.example",
      addressKind: "role",
      addressMail: "accepts",
      addressMailCheckedAt: new Date(),
      agreedAddress: "quotes@bayside.example",
      agreedVia: "thread",
      agreedAt: new Date(),
      agreedOptinId: "33333333-3333-4333-8333-333333333333",
      siteMaker: "DealerOn",
    });
    await systemRun(database.db, (tx) =>
      tx
        .insert(dealerSuppressions)
        .values({ scope: "address", address: `${unique("x")}@no.example`, reason: "opt_out" }),
    );
    // Read as the run role, each routing column of every row comes back.
    for (const column of DEALER_ROUTING) {
      const rows = await scope.run((tx) =>
        tx.execute(sql.raw(`select ${column} from dealers where id = '${dealerId}'`)),
      );
      const list = (Array.isArray(rows) ? rows : (rows as { rows: unknown[] }).rows) as unknown[];
      expect(list, column).toHaveLength(1);
    }
    // And each other column, which would say what another buyer's pass did or when, is refused.
    for (const column of DEALER_HIDDEN) {
      expect(
        await refusal(
          scope.run((tx) => tx.execute(sql.raw(`select ${column} from dealers limit 1`))),
        ),
        column,
      ).toContain("permission denied");
    }
    for (const column of ["id", "reason", "created_at"]) {
      expect(
        await refusal(
          scope.run((tx) =>
            tx.execute(sql.raw(`select ${column} from dealer_suppressions limit 1`)),
          ),
        ),
        column,
      ).toContain("permission denied");
    }
    const seen = await scope.run(async (tx) =>
      tx
        .select({ scope: dealerSuppressions.scope, address: dealerSuppressions.address })
        .from(dealerSuppressions),
    );
    expect(seen.length).toBeGreaterThan(0);
    // And none is written.
    // One at a time, each started only once the one before was refused (see below).
    for (const write of [
      () =>
        scope.run((tx) =>
          tx.insert(dealers).values({ provider: "stand-in", providerRef: unique("d"), name: "x" }),
        ),
      () =>
        scope.run((tx) =>
          tx.update(dealers).set({ siteMaker: "WordPress" }).where(eq(dealers.id, dealerId)),
        ),
      () => scope.run((tx) => tx.delete(dealers).where(eq(dealers.id, dealerId))),
      () =>
        scope.run((tx) =>
          tx.insert(dealerSuppressions).values({ scope: "dealer", dealerId, reason: "manual" }),
        ),
      () => scope.run((tx) => tx.delete(dealerSuppressions)),
    ]) {
      expect(await refusal(write())).toContain("permission denied");
    }
  });

  it("gives the run role no right at all on the invites, the opt-ins, the sources of a no or the reports held back", async () => {
    for (const table of [
      "dealer_invites",
      "dealer_optins",
      "dealer_suppression_sources",
      "dealer_pending_reports",
      "dealer_send_receipts",
      "dealer_future_questions",
    ]) {
      expect(await rightsOn(table), table).toEqual([]);
    }
    const scope = await newScope();
    // Each read is started only when the one before has been refused: started together, on a real
    // server the later ones are refused before anything awaits them.
    for (const read of [
      () => scope.run((tx) => tx.select().from(dealerInvites)),
      () => scope.run((tx) => tx.select().from(dealerOptins)),
      () => scope.run((tx) => tx.select().from(dealerSuppressionSources)),
      () => scope.run((tx) => tx.select().from(dealerPendingReports)),
      () => scope.run((tx) => tx.select().from(dealerSendReceipts)),
      () => scope.run((tx) => tx.select().from(dealerFutureQuestions)),
    ]) {
      expect(await refusal(read())).toContain("permission denied");
    }
  });

  it("shows a run reading every row of the shared tables nothing of another buyer", async () => {
    const [buyer, other] = [await newScope(), await newScope()];
    const dealerId = await addDealer({ name: "Seen By All Motors" });
    // The other buyer's thread with the dealer, its yes and its no, as the owner records them.
    const thread = await systemRun(database.db, (tx) =>
      openThread(tx, {
        customerId: other.customerId,
        counterparty: "dealer",
        theirAddress: "sales@seen.example",
        domain: "deals.example.org",
      }),
    );
    await systemRun(database.db, (tx) =>
      tx.insert(dealerSuppressions).values({ scope: "dealer", dealerId, reason: "opt_out" }),
    );
    // What the buyer's run can read of the two shared tables, every row, every column it may.
    const read = await buyer.run(async (tx) => ({
      dealers: await tx
        .select({
          id: dealers.id,
          provider: dealers.provider,
          providerRef: dealers.providerRef,
          name: dealers.name,
          website: dealers.website,
          publishedAddress: dealers.publishedAddress,
          addressKind: dealers.addressKind,
          addressVisible: dealers.addressVisible,
          agreedAddress: dealers.agreedAddress,
          siteState: dealers.siteState,
          siteRefusedStep: dealers.siteRefusedStep,
          formUrl: dealers.formUrl,
          formFields: dealers.formFields,
          formByScript: dealers.formByScript,
          formComplete: dealers.formComplete,
        })
        .from(dealers),
      suppressions: await tx
        .select({
          scope: dealerSuppressions.scope,
          address: dealerSuppressions.address,
          dealerId: dealerSuppressions.dealerId,
        })
        .from(dealerSuppressions),
    }));
    const text = JSON.stringify(read);
    expect(text).toContain("Seen By All Motors");
    for (const hidden of [other.customerId, thread.id, thread.ourAddress]) {
      expect(text, hidden).not.toContain(hidden);
    }
  });

  it("holds a suppression to its scope and a reason, and a source of a no to its own buyer's email", async () => {
    const dealerId = await addDealer();
    for (const values of [
      { scope: "address" as const, reason: "opt_out" as const },
      { scope: "address" as const, address: "Upper@Case.example", reason: "opt_out" as const },
      { scope: "dealer" as const, reason: "opt_out" as const },
      { scope: "dealer" as const, dealerId, address: "a@b.example", reason: "opt_out" as const },
      { scope: "dealer" as const, dealerId, reason: "because" as "manual" },
    ]) {
      expect(
        await refusal(systemRun(database.db, (tx) => tx.insert(dealerSuppressions).values(values))),
        JSON.stringify(values),
      ).toMatch(/dealer_suppressions_(scope|reason)_check/);
    }
    // A source naming a buyer's email names that buyer's own email.
    const [buyer, other] = [await newScope(), await newScope()];
    const thread = await systemRun(database.db, (tx) =>
      openThread(tx, {
        customerId: buyer.customerId,
        counterparty: "dealer",
        theirAddress: "sales@bayside.example",
        domain: "deals.example.org",
      }),
    );
    const [action] = await buyer.run((tx) =>
      tx
        .insert(actions)
        .values({
          customerId: buyer.customerId,
          kind: "email.send",
          idempotencyKey: unique("key"),
          payload: { threadId: thread.id },
          status: "approved",
          policyReason: "for a test",
        })
        .returning({ id: actions.id }),
    );
    const [email] = await buyer.run((tx) =>
      tx
        .insert(dealerEmails)
        .values({
          customerId: buyer.customerId,
          threadId: thread.id,
          direction: "out",
          fromAddress: thread.ourAddress,
          toAddress: thread.theirAddress,
          subject: "x",
          text: "x",
          actionId: action?.id ?? "",
        })
        .returning({ id: dealerEmails.id }),
    );
    const [suppression] = await systemRun(database.db, (tx) =>
      tx
        .insert(dealerSuppressions)
        .values({ scope: "dealer", dealerId, reason: "opt_out" })
        .returning({ id: dealerSuppressions.id }),
    );
    expect(
      await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(dealerSuppressionSources).values({
            suppressionId: suppression?.id ?? "",
            customerId: other.customerId,
            emailId: email?.id ?? "",
          }),
        ),
      ),
    ).toContain("dealer_suppression_sources_email_id_same_customer");
    await systemRun(database.db, (tx) =>
      tx.insert(dealerSuppressionSources).values({
        suppressionId: suppression?.id ?? "",
        customerId: buyer.customerId,
        emailId: email?.id ?? "",
      }),
    );
  });
});

describe("a thread with a dealer, as the database holds it", () => {
  it("is never opened by a run at all, and a run may not change one", async () => {
    const scope = await newScope();
    const dealerId = await addDealer();
    const insertThread = (values: Partial<typeof dealerThreads.$inferInsert>) =>
      scope.run((tx) =>
        tx.insert(dealerThreads).values({
          customerId: scope.customerId,
          counterparty: "dealer",
          ourAddress: `${unique("q-x")}@deals.example.org`,
          theirAddress: "sales@fine.example",
          ...values,
        }),
      );
    // A hand-made thread, with a dealer or without, of a pass or not: all refused.
    for (const values of [
      {},
      { dealerId },
      { dealerId, wave: 1, reachedBy: "agreed_address" as const },
    ]) {
      expect(await refusal(insertThread(values)), JSON.stringify(values)).toContain(
        "permission denied",
      );
    }
    const mine = await systemRun(database.db, (tx) =>
      openThread(tx, {
        customerId: scope.customerId,
        counterparty: "dealer",
        theirAddress: "sales@fine.example",
        domain: "deals.example.org",
      }),
    );
    expect(
      await refusal(
        scope.run((tx) =>
          tx
            .update(dealerThreads)
            .set({ reply: "full_quote" })
            .where(eq(dealerThreads.id, mine.id)),
        ),
      ),
    ).toContain("permission denied");
    // The run still reads its own.
    const [seen] = await scope.run((tx) =>
      tx.select().from(dealerThreads).where(eq(dealerThreads.id, mine.id)),
    );
    expect(seen?.id).toBe(mine.id);
  });

  it("holds a thread of a pass to its dealer, wave and reach, and to its own buyer's pass", async () => {
    const [buyer, other] = [await newScope(), await newScope()];
    const dealerId = await addDealer();
    const [pass] = await systemRun(database.db, (tx) =>
      tx
        .insert(passes)
        .values({
          customerId: other.customerId,
          provider: "stand-in",
          providerSessionId: unique("cs"),
          offeredAt: new Date(),
        })
        .returning({ id: passes.id }),
    );
    const insertThread = (values: Partial<typeof dealerThreads.$inferInsert>) =>
      systemRun(database.db, (tx) =>
        tx.insert(dealerThreads).values({
          customerId: buyer.customerId,
          counterparty: "dealer",
          ourAddress: `${unique("q-y")}@deals.example.org`,
          theirAddress: "sales@fine.example",
          ...values,
        }),
      );
    expect(await refusal(insertThread({ passId: pass?.id ?? "", dealerId }))).toContain(
      "dealer_threads_about_check",
    );
    expect(
      await refusal(
        insertThread({ passId: pass?.id ?? "", dealerId, wave: 1, reachedBy: "agreed_address" }),
      ),
    ).toContain("dealer_threads_pass_id_same_customer");
    expect(await refusal(insertThread({ wave: 3 }))).toContain("dealer_threads_about_check");
    expect(await refusal(insertThread({ reply: "said hi" as "opt_out" }))).toContain(
      "dealer_threads_about_check",
    );
    expect(await refusal(insertThread({ closeReason: "opt_out" }))).toContain(
      "dealer_threads_about_check",
    );
  });

  it("loses only its link to a car when the car's row is swept, as the pass's record does", async () => {
    const scope = await newScope();
    const dealerId = await addDealer();
    const searchId = await addSearch(scope);
    const listingId = await addListing(scope, searchId);
    const [thread] = await systemRun(database.db, (tx) =>
      tx
        .insert(dealerThreads)
        .values({
          customerId: scope.customerId,
          counterparty: "dealer",
          ourAddress: `${unique("q-z")}@deals.example.org`,
          theirAddress: "sales@fine.example",
          dealerId,
          listingId,
        })
        .returning({ id: dealerThreads.id }),
    );
    const [record] = await scope.run((tx) =>
      tx
        .insert(passDealers)
        .values({
          customerId: scope.customerId,
          searchId,
          dealerId,
          listingId,
          reach: "not_reachable",
          reachReason: "no_website",
          hasForm: "unknown",
          formDemandsPhone: "unknown",
          lookedAt: new Date(),
        })
        .returning({ id: passDealers.id }),
    );
    await systemRun(database.db, (tx) => tx.delete(listings).where(eq(listings.id, listingId)));
    const [after] = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(dealerThreads)
        .where(eq(dealerThreads.id, thread?.id ?? "")),
    );
    expect(after).toMatchObject({ listingId: null, dealerId, customerId: scope.customerId });
    const [kept] = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(passDealers)
        .where(eq(passDealers.id, record?.id ?? "")),
    );
    expect(kept).toMatchObject({ listingId: null, dealerId, searchId });
  });
});

describe("a buyer's record of the dealers a pass looked at", () => {
  it("is the buyer's to add and update in its findings, held to its words, and no other buyer's", async () => {
    expect(await rightsOn("pass_dealers")).toEqual([
      "column form_demands_phone UPDATE",
      "column has_form UPDATE",
      "column listing_id UPDATE",
      "column looked_at UPDATE",
      "column reach UPDATE",
      "column reach_reason UPDATE",
      "column refused_step UPDATE",
      "table INSERT",
      "table SELECT",
    ]);
    const [buyer, other] = [await newScope(), await newScope()];
    const dealerId = await addDealer();
    const otherSearch = await addSearch(other);
    const base = {
      dealerId,
      reach: "not_reachable",
      reachReason: "site_refused",
      refusedStep: "home" as const,
      hasForm: "unknown" as const,
      formDemandsPhone: "unknown" as const,
      lookedAt: new Date(),
    };
    expect(
      await refusal(
        buyer.run((tx) =>
          tx
            .insert(passDealers)
            .values({ ...base, customerId: buyer.customerId, searchId: otherSearch }),
        ),
      ),
    ).toContain("pass_dealers_search_id_same_customer");
    const ownSearch = await addSearch(buyer);
    for (const bad of [
      { reach: "by fax" },
      { reach: "not_reachable", reachReason: null, refusedStep: null },
      { reach: "published_sales_address", reachReason: "no_website", refusedStep: null },
      { hasForm: "maybe" as "yes" },
      { searchId: null },
    ]) {
      expect(
        await refusal(
          buyer.run((tx) =>
            tx.insert(passDealers).values({
              ...base,
              customerId: buyer.customerId,
              searchId: ownSearch,
              ...bad,
            }),
          ),
        ),
        JSON.stringify(bad),
      ).toContain("pass_dealers_check");
    }
    const [row] = await buyer.run((tx) =>
      tx
        .insert(passDealers)
        .values({ ...base, customerId: buyer.customerId, searchId: ownSearch })
        .returning({ id: passDealers.id }),
    );
    await buyer.run((tx) =>
      tx
        .update(passDealers)
        .set({ hasForm: "yes" })
        .where(eq(passDealers.id, row?.id ?? "")),
    );
    expect(
      await refusal(
        buyer.run((tx) =>
          tx
            .update(passDealers)
            .set({ dealerId })
            .where(eq(passDealers.id, row?.id ?? "")),
        ),
      ),
    ).toContain("permission denied");
    expect(await other.run((tx) => tx.select().from(passDealers))).toEqual([]);
  });
});
