import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lastSaid, withoutSentLine } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { allowMessageToCustomer } from "../src/agent/policy.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import {
  actions,
  billingAccounts,
  events,
  listingCalls,
  listings,
  messages,
  runs,
  searches,
  tasks,
} from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import {
  everythingTheModelSaw,
  freshDatabase,
  harness,
  newPhone,
  refusal,
  toolOutputs,
} from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** Two customers, each with one task, set up by their own texts. */
async function twoCustomers() {
  const h = harness(database, {
    script: (request) => {
      const last = lastSaid(request);
      if (last?.role !== "user") {
        return { toolCalls: [] };
      }
      return { toolCalls: [call("create_task", { title: withoutSentLine(last.content) })] };
    },
  });
  const [phoneA, phoneB] = [newPhone(), newPhone()];
  await h.text(phoneA, "Task Of A");
  await h.text(phoneB, "Task Of B");
  return { h, phoneA, phoneB, a: await h.scopeFor(phoneA), b: await h.scopeFor(phoneB) };
}

describe("per-customer isolation, enforced by the database", () => {
  it("finds a buyer's own conversation in an owner-role transaction, where row security does not apply", async () => {
    // B texted last, on both channels' default, so a lookup that leaned on row security alone
    // would hand A's caller B's conversation.
    const { a, b } = await twoCustomers();
    const own = await a.run((tx) => ensureCustomerConversation(tx, a.customerId));
    const theirs = await b.run((tx) => ensureCustomerConversation(tx, b.customerId));
    expect(own).not.toBe(theirs);
    const asOwner = await systemRun(database.db, async (tx) => ({
      a: await ensureCustomerConversation(tx, a.customerId),
      aByChannel: await ensureCustomerConversation(tx, a.customerId, "imessage"),
      b: await ensureCustomerConversation(tx, b.customerId),
    }));
    expect(asOwner).toEqual({ a: own, aByChannel: own, b: theirs });
  });

  it("shows a scope only its own customer's rows, with no WHERE clause", async () => {
    const { a, b } = await twoCustomers();
    const seenByA = await a.run((tx) => tx.select().from(tasks));
    const seenByB = await b.run((tx) => tx.select().from(tasks));
    expect(seenByA.map((row) => row.title)).toEqual(["Task Of A"]);
    expect(seenByB.map((row) => row.title)).toEqual(["Task Of B"]);
  });

  it("refuses to insert a row for another customer", async () => {
    const { a, b } = await twoCustomers();
    expect(
      await refusal(
        a.run((tx) =>
          tx
            .insert(tasks)
            .values({ customerId: b.customerId, title: "Planted", source: "customer" }),
        ),
      ),
    ).toMatch(/row-level security/);
    const seenByB = await b.run((tx) => tx.select().from(tasks));
    expect(seenByB.map((row) => row.title)).toEqual(["Task Of B"]);
  });

  it("cannot change or read another customer's rows even when asked for by id", async () => {
    const { a, b } = await twoCustomers();
    const [theirs] = await b.run((tx) => tx.select().from(tasks));
    if (!theirs) {
      throw new Error("expected customer B to have a task");
    }
    const read = await a.run((tx) => tx.select().from(tasks).where(eq(tasks.id, theirs.id)));
    expect(read).toEqual([]);
    const changed = await a.run((tx) =>
      tx.update(tasks).set({ status: "done" }).where(eq(tasks.id, theirs.id)).returning(),
    );
    expect(changed).toEqual([]);
    const [still] = await b.run((tx) => tx.select().from(tasks));
    expect(still?.status).toBe("open");
  });

  it("cannot move its own row to another customer", async () => {
    // The run role may not write the customer_id column of any table.
    const { a, b } = await twoCustomers();
    expect(
      await refusal(a.run((tx) => tx.update(tasks).set({ customerId: b.customerId }))),
    ).toMatch(/permission denied/);
    const stillA = await a.run((tx) => tx.select().from(tasks));
    expect(stillA).toHaveLength(1);
    const seenByB = await b.run((tx) => tx.select().from(tasks));
    expect(seenByB.map((row) => row.title)).toEqual(["Task Of B"]);
  });

  it("cannot rewrite an action after it is recorded, only move it along", async () => {
    const { h, a } = await twoCustomers();
    const { action } = await a.run(async (tx) =>
      h.ambaron.outbox.record(tx, {
        customerId: a.customerId,
        kind: "message.send",
        idempotencyKey: `fixed-${a.customerId}`,
        payload: {
          conversationId: await ensureCustomerConversation(tx, a.customerId),
          body: "as recorded",
        },
        status: "approved",
        grant: allowMessageToCustomer(),
      }),
    );
    const mine = eq(actions.id, action.id);
    expect(
      await refusal(
        a.run((tx) =>
          tx
            .update(actions)
            .set({ payload: { body: "changed" } })
            .where(mine),
        ),
      ),
    ).toMatch(/permission denied/);
    expect(
      await refusal(a.run((tx) => tx.update(actions).set({ kind: "payment.make" }).where(mine))),
    ).toMatch(/permission denied/);
    expect(await refusal(a.run((tx) => tx.delete(actions).where(mine)))).toMatch(
      /permission denied/,
    );
    // Its progress is the one thing a run may change.
    await a.run((tx) => tx.update(actions).set({ status: "cancelled" }).where(mine));
    const [kept] = await a.run((tx) => tx.select().from(actions).where(mine));
    expect(kept?.payload).toMatchObject({ body: "as recorded" });
    expect(kept?.status).toBe("cancelled");
  });

  it("cannot raise how far an event is trusted", async () => {
    const { a } = await twoCustomers();
    expect(await refusal(a.run((tx) => tx.update(events).set({ trust: "customer" })))).toMatch(
      /permission denied/,
    );
    expect(
      await refusal(a.run((tx) => tx.update(events).set({ type: "approval.granted" }))),
    ).toMatch(/permission denied/);
    expect(
      await refusal(a.run((tx) => tx.update(events).set({ payload: { type: "forged" } }))),
    ).toMatch(/permission denied/);
  });

  it("refuses a row that links to another customer's row, even with the right customer id on it", async () => {
    // A plain foreign key would accept this, because its check does not go through row security.
    const { a, b } = await twoCustomers();
    const [theirs] = await b.run((tx) => tx.select().from(runs));
    expect(theirs).toBeDefined();
    expect(
      await refusal(
        a.run((tx) =>
          tx.insert(actions).values({
            customerId: a.customerId,
            runId: theirs?.id,
            kind: "payment.make",
            idempotencyKey: `a-payment-on-their-run-${a.customerId}`,
            payload: {},
            status: "awaiting_approval",
            policyReason: "for a test",
          }),
        ),
      ),
    ).toMatch(/foreign key constraint/);
  });

  it("sees nothing when the run role is set and no customer is", async () => {
    await twoCustomers();
    const seen = await database.db.transaction(async (tx) => {
      await tx.execute(sql`set local role ambaron_app`);
      return tx.select().from(tasks);
    });
    expect(seen).toEqual([]);
  });

  it("cannot edit or delete messages, which are kept as stored", async () => {
    const { a } = await twoCustomers();
    expect(await refusal(a.run((tx) => tx.update(messages).set({ body: "rewritten" })))).toMatch(
      /permission denied/,
    );
    expect(await refusal(a.run((tx) => tx.delete(messages)))).toMatch(/permission denied/);
    const kept = await a.run((tx) => tx.select().from(messages));
    expect(kept.map((row) => row.body)).toEqual(["Task Of A"]);
  });

  it("will not hand the buyer's run another customer's car", async () => {
    const { phoneA, a, b } = await twoCustomers();
    const [search] = await b.run((tx) =>
      tx
        .insert(searches)
        .values({ customerId: b.customerId, models: ["Outback"], postalCode: "33101" })
        .returning({ id: searches.id }),
    );
    const [theirs] = await b.run((tx) =>
      tx
        .insert(listings)
        .values({
          customerId: b.customerId,
          searchId: search?.id ?? "",
          provider: "stand-in",
          providerRef: "their-car",
          vin: "4S4BTGND0R3000001",
          year: 2024,
          make: "Subaru",
          model: "Outback",
          trim: "Their Trim",
          price: 31_000,
          expiresAt: new Date(Date.now() + 7 * 86_400_000),
        })
        .returning({ id: listings.id }),
    );
    const attacker = harness(database, {
      script: (request) =>
        toolOutputs(request).length > 0
          ? { toolCalls: [] }
          : { toolCalls: [call("car_details", { listing_id: theirs?.id })] },
    });
    await attacker.text(phoneA, "tell me about that car");
    expect(everythingTheModelSaw(attacker.model)).toContain("that is not one of the buyer's cars");
    expect(everythingTheModelSaw(attacker.model)).not.toContain("Their Trim");
    expect(attacker.messaging.bodies(phoneA)).toEqual([]);
    expect(
      await a.run((tx) => tx.select().from(actions).where(eq(actions.kind, "message.send"))),
    ).toEqual([]);
  });

  it("keeps one buyer's searches and cars from another, even asked for by id", async () => {
    const { a, b } = await twoCustomers();
    const [search] = await a.run((tx) =>
      tx
        .insert(searches)
        .values({ customerId: a.customerId, models: ["CR-V"], postalCode: "33101" })
        .returning({ id: searches.id }),
    );
    const searchId = search?.id ?? "";
    const [car] = await a.run((tx) =>
      tx
        .insert(listings)
        .values({
          customerId: a.customerId,
          searchId,
          provider: "stand-in",
          providerRef: "a-car",
          vin: "1HGCV1F30LA000001",
          year: 2022,
          make: "Honda",
          model: "CR-V",
          price: 25_480,
          expiresAt: new Date(Date.now() + 7 * 86_400_000),
        })
        .returning({ id: listings.id }),
    );
    const listingId = car?.id ?? "";

    expect(await b.run((tx) => tx.select().from(searches))).toEqual([]);
    expect(await b.run((tx) => tx.select().from(listings))).toEqual([]);
    expect(
      await b.run((tx) => tx.select().from(searches).where(eq(searches.id, searchId))),
    ).toEqual([]);
    expect(
      await b.run((tx) =>
        tx.update(searches).set({ status: "ended" }).where(eq(searches.id, searchId)).returning(),
      ),
    ).toEqual([]);
    expect(
      await b.run((tx) =>
        tx.update(listings).set({ status: "passed" }).where(eq(listings.id, listingId)).returning(),
      ),
    ).toEqual([]);
    // Nor can it move its own row onto the other buyer.
    expect(
      await refusal(b.run((tx) => tx.update(searches).set({ customerId: a.customerId }))),
    ).toMatch(/permission denied/);

    const [stillSearch] = await a.run((tx) => tx.select().from(searches));
    const [stillCar] = await a.run((tx) => tx.select().from(listings));
    expect(stillSearch?.status).toBe("pending");
    expect(stillCar?.status).toBe("considered");
  });

  it("refuses a search or a car that links to another buyer's row, even with the right customer id on it", async () => {
    const { a, b } = await twoCustomers();
    const [theirs] = await b.run((tx) =>
      tx
        .insert(searches)
        .values({ customerId: b.customerId, makes: ["Toyota"], postalCode: "10001" })
        .returning({ id: searches.id }),
    );
    const [text] = await b.run((tx) =>
      tx
        .insert(actions)
        .values({
          customerId: b.customerId,
          kind: "message.send",
          idempotencyKey: `their-read-back-${b.customerId}`,
          payload: {},
          status: "sent",
          policyReason: "for a test",
        })
        .returning({ id: actions.id }),
    );
    const theirText = text?.id ?? "";
    // Each attempt starts only when its turn comes. Started all at once, the later ones could be
    // refused while the first was still awaited, with nothing yet listening for their refusal.
    const linked = [
      () =>
        a.run((tx) =>
          tx.insert(searches).values({
            customerId: a.customerId,
            makes: ["Honda"],
            postalCode: "33101",
            replaces: theirs?.id,
          }),
        ),
      () =>
        a.run((tx) =>
          tx.insert(searches).values({
            customerId: a.customerId,
            makes: ["Honda"],
            postalCode: "33101",
            readBackActionId: theirText,
          }),
        ),
      () =>
        a.run((tx) =>
          tx.insert(listings).values({
            customerId: a.customerId,
            searchId: theirs?.id ?? "",
            provider: "stand-in",
            providerRef: "planted",
            vin: "1HGCV1F30LA000002",
            year: 2022,
            make: "Honda",
            model: "CR-V",
            expiresAt: new Date(Date.now() + 86_400_000),
          }),
        ),
    ];
    for (const attempt of linked) {
      expect(await refusal(attempt())).toMatch(/foreign key constraint/);
    }
    // An update that points a's own search at b's action is refused the same way.
    const [mine] = await a.run((tx) =>
      tx
        .insert(searches)
        .values({ customerId: a.customerId, makes: ["Honda"], postalCode: "33101" })
        .returning({ id: searches.id }),
    );
    expect(
      await refusal(
        a.run((tx) =>
          tx
            .update(searches)
            .set({ readBackActionId: theirText })
            .where(eq(searches.id, mine?.id ?? "")),
        ),
      ),
    ).toMatch(/foreign key constraint/);
  });

  it("shows neither buyer the call log or the billing ids, their own included", async () => {
    const { a, b } = await twoCustomers();
    await systemRun(database.db, async (tx) => {
      await tx.insert(listingCalls).values({ customerId: a.customerId, kind: "search" });
      await tx
        .insert(billingAccounts)
        .values({ customerId: a.customerId, provider: "stand-in", status: "active" });
    });
    for (const scope of [a, b]) {
      expect(await refusal(scope.run((tx) => tx.select().from(listingCalls)))).toMatch(
        /permission denied/,
      );
      expect(await refusal(scope.run((tx) => tx.select().from(billingAccounts)))).toMatch(
        /permission denied/,
      );
    }
  });

  it("rejects a scope for anything that is not a customer id", () => {
    expect(() => customerScope(database.db, "'; drop table customers; --")).toThrow();
  });
});
