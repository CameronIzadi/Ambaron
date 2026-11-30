// What a buyer's own run is told about the Buying Pass, under buyer_pass in the note code writes
// (src/billing/pass-note.ts, docs/pass.md "What the model is told"): no pass, a live pass, an ended
// one, sales on and off; read in the buyer's own scope, so nothing of another buyer's; and last in
// the note, for a buyer's own run only.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildContext } from "../src/agent/context.js";
import { stateNoteOf } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { PASS_NEXT_STEP, passForModel } from "../src/billing/pass-note.js";
import { passEndDate } from "../src/billing/pass-wording.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { passes } from "../src/db/schema/pass.js";
import { type ActionStatus, actions, customers } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { ensureDealer } from "../src/dealers/directory.js";
import { openThread } from "../src/dealers/threads.js";
import { byBuyerText, freshDatabase, harness, newPhone } from "./helpers.js";

let database: Database;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const SETTINGS = { PASS_PRICE_DOLLARS: 199, PASS_DAYS: 90 };

async function newCustomer(timezone = "America/New_York") {
  const [row] = await systemRun(database.db, (tx) =>
    tx.insert(customers).values({ timezone }).returning({ id: customers.id }),
  );
  return row?.id ?? "";
}

/** A pass of the buyer's, live for another day, or ended. */
async function givePass(customerId: string, status: "live" | "ended") {
  await systemRun(database.db, (tx) =>
    tx.insert(passes).values({
      customerId,
      provider: "stand-in",
      providerSessionId: `cs_test_${randomUUID().replaceAll("-", "")}`,
      offeredAt: new Date(),
      status,
      boughtAt: sql`now() - interval '2 days'`,
      startsAt: sql`now() - interval '2 days'`,
      endsAt: status === "live" ? sql`now() + interval '1 day'` : sql`now() - interval '1 day'`,
      ...(status === "ended" ? { endReason: "expired" as const, endedAt: sql`now()` } : {}),
    }),
  );
}

async function threadOf(customerId: string, counterparty: "dealer" | "shipper") {
  await systemRun(database.db, (tx) =>
    openThread(tx, {
      customerId,
      counterparty,
      theirAddress: `${counterparty}-${randomUUID().slice(0, 6)}@dealer.example`,
      domain: "deals.example.org",
    }),
  );
}

/** A thread of the live pass with a dealer of its own on the list. */
async function passThread(customerId: string, passId: string) {
  const ref = randomUUID();
  const dealer = await ensureDealer(database.db, {
    provider: "stand-in",
    providerRef: ref,
    name: `Dealer ${ref.slice(0, 4)}`,
    website: null,
  });
  const thread = await systemRun(database.db, (tx) =>
    openThread(tx, {
      customerId,
      counterparty: "dealer",
      theirAddress: `sales-${ref.slice(0, 6)}@dealer.example`,
      domain: "deals.example.org",
      about: {
        passId,
        listingId: null,
        dealerId: dealer.id,
        wave: 1,
        reachedBy: "published_sales_address",
      },
    }),
  );
  return { threadId: thread.id, dealerId: dealer.id };
}

/** An email.send action of one thread, in the status given. */
async function emailOn(customerId: string, threadId: string, status: ActionStatus) {
  await systemRun(database.db, (tx) =>
    tx.insert(actions).values({
      customerId,
      kind: "email.send",
      idempotencyKey: `email-${randomUUID()}`,
      payload: { threadId, subject: "Quote", text: "Hello" },
      status,
      policyReason: "test",
    }),
  );
}

const forModel = (customerId: string, onSale: boolean) =>
  customerScope(database.db, customerId).run((tx) =>
    passForModel(tx, { customerId, onSale, settings: SETTINGS, timezone: "America/New_York" }),
  );

describe("buyer_pass", () => {
  it("says only whether the pass is on sale to a buyer with none, whether sales are on or off", async () => {
    const buyer = await newCustomer();
    expect(await forModel(buyer, true)).toEqual({ on_sale: true, status: "none" });
    expect(await forModel(buyer, false)).toEqual({ on_sale: false, status: "none" });
  });

  it("gives a live pass's last day on the buyer's clock, and what happens next while no dealer has been written to", async () => {
    const buyer = await newCustomer();
    await givePass(buyer, "live");
    // The control: threads with a dealer that have sent nothing, and an email only approved, are
    // no dealer written to.
    const [pass] = await systemRun(database.db, (tx) =>
      tx
        .select({ id: passes.id, endsAt: passes.endsAt })
        .from(passes)
        .where(eq(passes.customerId, buyer)),
    );
    const one = await passThread(buyer, pass?.id ?? "");
    await passThread(buyer, pass?.id ?? "");
    await threadOf(buyer, "dealer");
    await emailOn(buyer, one.threadId, "approved");
    expect(await forModel(buyer, true)).toEqual({
      on_sale: true,
      status: "live",
      live_until: passEndDate(pass?.endsAt as Date, "America/New_York", SETTINGS),
      dealers_written_to: 0,
      next_step: PASS_NEXT_STEP,
    });
    expect(PASS_NEXT_STEP).toBe(
      "No dealer is emailed until the buyer approves the first email, which code texts them first.",
    );
  });

  it("counts the distinct dealers of the live pass with an email sending, sent or unknown, and then gives no next step", async () => {
    const buyer = await newCustomer();
    await givePass(buyer, "live");
    const [pass] = await systemRun(database.db, (tx) =>
      tx.select({ id: passes.id }).from(passes).where(eq(passes.customerId, buyer)),
    );
    const passId = pass?.id ?? "";
    const sent = await passThread(buyer, passId);
    const unknown = await passThread(buyer, passId);
    const sending = await passThread(buyer, passId);
    const failed = await passThread(buyer, passId);
    await emailOn(buyer, sent.threadId, "sent");
    // Two emails to one dealer are one dealer.
    await emailOn(buyer, sent.threadId, "sent");
    await emailOn(buyer, unknown.threadId, "unknown");
    await emailOn(buyer, sending.threadId, "sending");
    await emailOn(buyer, failed.threadId, "failed");
    // A shipper's thread is not a dealer written to, whatever it sent.
    const shipper = await systemRun(database.db, (tx) =>
      openThread(tx, {
        customerId: buyer,
        counterparty: "shipper",
        theirAddress: `shipper-${randomUUID().slice(0, 6)}@ship.example`,
        domain: "deals.example.org",
      }),
    );
    await emailOn(buyer, shipper.id, "sent");
    const note = await forModel(buyer, true);
    expect(note).toMatchObject({ status: "live", dealers_written_to: 3 });
    expect(note).not.toHaveProperty("next_step");
  });

  it("gives an ended pass as ended, and a live row past its end as ended too", async () => {
    const ended = await newCustomer();
    await givePass(ended, "ended");
    expect(await forModel(ended, false)).toEqual({ on_sale: false, status: "ended" });
    const lapsed = await newCustomer();
    await givePass(lapsed, "live");
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`update passes set ends_at = now() - interval '1 minute' where customer_id = ${lapsed}`,
      ),
    );
    expect(await forModel(lapsed, true)).toEqual({ on_sale: true, status: "ended" });
  });

  it("reads nothing of another buyer's: their live pass and their threads are not this buyer's", async () => {
    const other = await newCustomer();
    await givePass(other, "live");
    await threadOf(other, "dealer");
    const buyer = await newCustomer();
    expect(await forModel(buyer, true)).toEqual({ on_sale: true, status: "none" });
  });

  it("is the last thing the note of a buyer's own run holds, and in no other run's note", async () => {
    const buyer = await newCustomer();
    await givePass(buyer, "live");
    const scope = customerScope(database.db, buyer);
    const conversationId = await scope.run((tx) => ensureCustomerConversation(tx, buyer));
    const clock = { now: () => new Date() };
    const keysOf = async (trust: "customer" | "third_party" | "system" | "alert") => {
      const built = await buildContext(scope, {
        trust,
        clock,
        conversationId,
        pass: { onSale: false, settings: SETTINGS },
      });
      const note = stateNoteOf(built);
      const json = note.slice(note.indexOf("{"));
      return Object.keys(JSON.parse(json) as object);
    };
    expect((await keysOf("customer")).at(-1)).toBe("buyer_pass");
    for (const trust of ["third_party", "system", "alert"] as const) {
      expect(await keysOf(trust), trust).not.toContain("buyer_pass");
    }
    // Nothing of it is in the rules: the system text is the same with it or without it.
    const withPass = await buildContext(scope, {
      trust: "customer",
      clock,
      conversationId,
      pass: { onSale: true, settings: SETTINGS },
    });
    const without = await buildContext(scope, { trust: "customer", clock, conversationId });
    expect(withPass.system).toBe(without.system);
    expect(stateNoteOf(without)).not.toContain("buyer_pass");
  });

  it("is read by a scripted model from the note, as the runner gives it, with sales off and on", async () => {
    for (const sales of ["off", "on"] as const) {
      const seen: unknown[] = [];
      const script = byBuyerText({
        "what is the buying pass?": (request, outputs) => {
          if (outputs.length > 0) {
            return undefined;
          }
          const note = stateNoteOf(request);
          seen.push(
            (JSON.parse(note.slice(note.indexOf("{"))) as { buyer_pass?: unknown }).buyer_pass,
          );
          return [call("reply_to_customer", { text: "Coming soon.", finished: true })];
        },
      });
      const h = harness(database, { script, settings: { PASS_SALES: sales } });
      const phone = newPhone();
      await h.text(phone, "what is the buying pass?");
      expect(seen, sales).toEqual([{ on_sale: sales === "on", status: "none" }]);
    }
  });
});
