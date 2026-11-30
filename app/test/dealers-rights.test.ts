// What a migrated database holds Ambaron's own list of dealers to (docs/dealers.md, "The dealer
// list"): the two shared tables the run role may only read, the four it has no right on at all,
// a buyer's own record of the dealers a pass looked at, and what a thread of a pass carries.

import { eq, type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import {
  dealerEmails,
  dealerInvites,
  dealerOptins,
  dealerPendingReports,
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

describe("the shared list of dealers and the do-not-contact record", () => {
  it("gives the run role a read of the two shared tables and nothing else on them", async () => {
    for (const table of ["dealers", "dealer_suppressions"]) {
      expect(await rightsOn(table), table).toEqual(["table SELECT"]);
    }
    const scope = await newScope();
    const dealerId = await addDealer({
      publishedAddress: "sales@bayside.example",
      addressKind: "role",
    });
    await systemRun(database.db, (tx) =>
      tx
        .insert(dealerSuppressions)
        .values({ scope: "address", address: `${unique("x")}@no.example`, reason: "opt_out" }),
    );
    // Every row of both is read, whoever the buyer.
    const seen = await scope.run(async (tx) => ({
      dealer: await tx.select().from(dealers).where(eq(dealers.id, dealerId)),
      suppressions: await tx.select().from(dealerSuppressions),
    }));
    expect(seen.dealer[0]?.publishedAddress).toBe("sales@bayside.example");
    expect(seen.suppressions.length).toBeGreaterThan(0);
    // And none is written.
    for (const write of [
      scope.run((tx) =>
        tx.insert(dealers).values({ provider: "stand-in", providerRef: unique("d"), name: "x" }),
      ),
      scope.run((tx) =>
        tx.update(dealers).set({ siteMaker: "WordPress" }).where(eq(dealers.id, dealerId)),
      ),
      scope.run((tx) => tx.delete(dealers).where(eq(dealers.id, dealerId))),
      scope.run((tx) =>
        tx.insert(dealerSuppressions).values({ scope: "dealer", dealerId, reason: "manual" }),
      ),
      scope.run((tx) => tx.delete(dealerSuppressions)),
    ]) {
      expect(await refusal(write)).toContain("permission denied");
    }
  });

  it("gives the run role no right at all on the invites, the opt-ins, the sources of a no or the reports held back", async () => {
    for (const table of [
      "dealer_invites",
      "dealer_optins",
      "dealer_suppression_sources",
      "dealer_pending_reports",
    ]) {
      expect(await rightsOn(table), table).toEqual([]);
    }
    const scope = await newScope();
    for (const read of [
      scope.run((tx) => tx.select().from(dealerInvites)),
      scope.run((tx) => tx.select().from(dealerOptins)),
      scope.run((tx) => tx.select().from(dealerSuppressionSources)),
      scope.run((tx) => tx.select().from(dealerPendingReports)),
    ]) {
      expect(await refusal(read)).toContain("permission denied");
    }
  });

  it("keeps a buyer's id and any email's id out of the shared tables, so reading them reaches no buyer", async () => {
    const columns = await rowsOf<{ column: string }>(sql`
      select column_name as column from information_schema.columns
       where table_schema = 'public' and table_name in ('dealers', 'dealer_suppressions')`);
    const names = columns.map((row) => row.column);
    expect(names).toContain("agreed_optin_id");
    expect(names.filter((name) => /customer|email_id|event_id|action_id/.test(name))).toEqual([]);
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
    const thread = await buyer.run((tx) =>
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
  it("is never opened by a run to an address or a dealer that said no, nor with a reply or a reason", async () => {
    const scope = await newScope();
    const dealerId = await addDealer();
    const address = `${unique("said-no")}@dealer.example`;
    await systemRun(database.db, (tx) =>
      tx.insert(dealerSuppressions).values({ scope: "address", address, reason: "opt_out" }),
    );
    expect(
      await refusal(
        scope.run((tx) =>
          openThread(tx, {
            customerId: scope.customerId,
            counterparty: "dealer",
            theirAddress: address,
            domain: "deals.example.org",
          }),
        ),
      ),
    ).toContain("never opened to a dealer or an address that asked not to be contacted");
    const quiet = await addDealer();
    await systemRun(database.db, (tx) =>
      tx
        .insert(dealerSuppressions)
        .values({ scope: "dealer", dealerId: quiet, reason: "complaint" }),
    );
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
    expect(await refusal(insertThread({ dealerId: quiet }))).toContain("asked not to be contacted");
    expect(await refusal(insertThread({ dealerId, reply: "opt_out" }))).toContain(
      "a run opens a thread open",
    );
    expect(await refusal(insertThread({ dealerId, closeReason: "opt_out" }))).toMatch(
      /a run opens a thread open|dealer_threads_about_check/,
    );
    await insertThread({ dealerId });
    // A run still may not change a thread's reply: there is no grant for it.
    const [mine] = await scope.run((tx) => tx.select().from(dealerThreads));
    expect(
      await refusal(
        scope.run((tx) =>
          tx
            .update(dealerThreads)
            .set({ reply: "full_quote" })
            .where(eq(dealerThreads.id, mine?.id ?? "")),
        ),
      ),
    ).toContain("permission denied");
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
    const [thread] = await scope.run((tx) =>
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
