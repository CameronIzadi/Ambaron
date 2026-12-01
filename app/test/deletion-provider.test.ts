// The payment provider's step of a buyer's deletion (docs/deletion.md, "The payment provider"):
// a request is only ever made on a fresh reading that the customer is still there, at most once
// each time the job is carried on, and nothing of the buyer's is deleted while the provider still
// has their customer. Every provider id here is the stand-in's.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BINDING_REFUSED_CLOSING } from "../src/billing/store.js";
import { billingAccounts } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { waitingLine } from "../src/deletion/deletions.js";
import {
  type Buyer,
  bindProviderCustomer,
  customerRow,
  deletionApp,
  deletionRow,
  deletionsOf,
  payments,
  textedBuyer,
} from "./deletion-fixtures.js";
import { freshDatabase, type Harness, type TestDatabase } from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/**
 * The stand-in's calls about customers, in order, with a mark where each carrying-on begins: the
 * proof that every request had a reading before it in the same carrying-on.
 */
function watch(h: Harness): string[] {
  const fake = payments(h);
  const order: string[] = [];
  const read = fake.customerPresence.bind(fake);
  const remove = fake.deleteCustomer.bind(fake);
  fake.customerPresence = (input) => {
    order.push("read");
    return read(input);
  };
  fake.deleteCustomer = (input) => {
    order.push("delete");
    return remove(input);
  };
  return order;
}

/** Carries the buyer's deletion on once (the first call closes the door), marking it in `order`. */
async function carry(h: Harness, buyer: Buyer, order: string[]) {
  order.push("carry");
  return h.ambaron.deletions.deleteBuyer(buyer.customerId);
}

/** Each carrying-on's calls: at most one request, and none without a reading before it. */
function heldToOneRequestAfterAReading(order: string[]): void {
  const carryings = order
    .join(" ")
    .split("carry")
    .map((part) => part.trim().split(" ").filter(Boolean))
    .slice(1);
  for (const calls of carryings) {
    expect(calls.filter((call) => call === "delete").length).toBeLessThanOrEqual(1);
    const at = calls.indexOf("delete");
    if (at >= 0) {
      expect(calls[at - 1]).toBe("read");
    }
  }
}

async function boundBuyer(h: Harness): Promise<{ buyer: Buyer; cus: string }> {
  const buyer = await textedBuyer(h);
  return { buyer, cus: await bindProviderCustomer(h, buyer) };
}

describe("the payment provider's step", () => {
  it("is done with no request when the provider no longer has the customer", async () => {
    const h = deletionApp(database);
    const { buyer, cus } = await boundBuyer(h);
    payments(h).deletedCustomers.add(cus);
    const order = watch(h);
    const answer = await carry(h, buyer, order);
    expect(answer).not.toMatchObject({ waitingOn: "provider" });
    expect(order).toEqual(["carry", "read"]);
    expect(payments(h).deletedAsked).toEqual([]);
  });

  it("deletes a customer the provider still has with one request after one reading", async () => {
    const h = deletionApp(database);
    const { buyer, cus } = await boundBuyer(h);
    const order = watch(h);
    const answer = await carry(h, buyer, order);
    expect(answer).not.toMatchObject({ waitingOn: "provider" });
    expect(order).toEqual(["carry", "read", "delete"]);
    expect(payments(h).deletedAsked).toEqual([cus]);
    expect(payments(h).deletedCustomers.has(cus)).toBe(true);
    if (answer.status === "started") {
      expect((await deletionRow(h, answer.deletionId))?.providerAskedAt).toBeInstanceOf(Date);
    }
  });

  for (const [status, word] of [
    [401, "provider_key_refused"],
    [403, "provider_key_refused"],
    [429, "provider_rate_limited"],
    [400, "provider_refused"],
    [409, "provider_refused"],
  ] as const) {
    it(`waits on a refusal with ${status} as ${word}, and asks again only after a fresh reading`, async () => {
      const lines: string[] = [];
      const h = deletionApp(database);
      const { buyer, cus } = await boundBuyer(h);
      const deletions = deletionsOf(h, { log: (line) => lines.push(line) });
      payments(h).deleteOutcome = { kind: "refuse", status, code: 7 };
      const order = watch(h);
      order.push("carry");
      const first = await deletions.deleteBuyer(buyer.customerId);
      if (first.status !== "started") {
        throw new Error("expected the deletion to wait");
      }
      expect(first.waitingOn).toBe("provider");
      const row = await deletionRow(h, first.deletionId);
      expect(row?.waitingReason).toBe(word);
      expect(lines).toEqual([waitingLine(first.deletionId, "provider", word)]);
      // The customer is still at the provider, so nothing of the buyer's is deleted here.
      expect(await customerRow(h, buyer.customerId)).toBeDefined();
      // Carried on again within the minute: a reading, and no request while the last ask holds.
      order.push("carry");
      await deletions.deleteBuyer(buyer.customerId);
      expect((await deletionRow(h, first.deletionId))?.waitingReason).toBe(
        "provider_asked_recently",
      );
      // Carried on twice more a minute apart while the provider still refuses: one reading, then
      // one request, each time, and the line is not logged again for the same word.
      h.clock.advanceMinutes(1);
      order.push("carry");
      await deletions.deleteBuyer(buyer.customerId);
      h.clock.advanceMinutes(1);
      order.push("carry");
      await deletions.deleteBuyer(buyer.customerId);
      expect(order).toEqual([
        "carry",
        "read",
        "delete",
        "carry",
        "read",
        "carry",
        "read",
        "delete",
        "carry",
        "read",
        "delete",
      ]);
      expect(lines).toEqual([
        waitingLine(first.deletionId, "provider", word),
        waitingLine(first.deletionId, "provider", "provider_asked_recently"),
        waitingLine(first.deletionId, "provider", word),
      ]);
      // The provider takes it at last.
      payments(h).deleteOutcome = undefined;
      h.clock.advanceMinutes(1);
      order.push("carry");
      const last = await deletions.deleteBuyer(buyer.customerId);
      expect(last).not.toMatchObject({ waitingOn: "provider" });
      expect(payments(h).deletedCustomers.has(cus)).toBe(true);
      heldToOneRequestAfterAReading(order);
      expect(JSON.stringify(lines)).not.toContain(cus);
      expect(JSON.stringify(lines)).not.toContain(buyer.customerId);
    });
  }

  it("sends no second request while the first is still at the provider", async () => {
    const h = deletionApp(database);
    const { buyer, cus } = await boundBuyer(h);
    const fake = payments(h);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inside = () => {};
    const reached = new Promise<void>((resolve) => {
      inside = resolve;
    });
    fake.whileDeleting = async () => {
      inside();
      await held;
    };
    // The first carrying-on's request is at the provider; a second press comes meanwhile.
    const first = h.ambaron.deletions.deleteBuyer(buyer.customerId);
    await reached;
    fake.whileDeleting = undefined;
    h.clock.advanceMinutes(0.5);
    const second = await h.ambaron.deletions.deleteBuyer(buyer.customerId);
    expect(second).toMatchObject({ status: "started", waitingOn: "provider" });
    if (second.status === "started") {
      expect((await deletionRow(h, second.deletionId))?.waitingReason).toBe(
        "provider_asked_recently",
      );
    }
    expect(fake.deletedAsked).toEqual([cus]);
    release();
    expect(await first).not.toMatchObject({ waitingOn: "provider" });
    expect(fake.deletedAsked).toEqual([cus]);
    expect(fake.deletedCustomers.has(cus)).toBe(true);
  });

  it("on an unknown outcome that took effect, reads next time and finds it done with no second request", async () => {
    const h = deletionApp(database);
    const { buyer, cus } = await boundBuyer(h);
    payments(h).deleteOutcome = { kind: "unknown", tookEffect: true };
    const order = watch(h);
    const first = await carry(h, buyer, order);
    expect(first).toMatchObject({ status: "started", waitingOn: "provider" });
    if (first.status === "started") {
      expect((await deletionRow(h, first.deletionId))?.waitingReason).toBe(
        "provider_outcome_unknown",
      );
    }
    const next = await carry(h, buyer, order);
    expect(next).not.toMatchObject({ waitingOn: "provider" });
    expect(order).toEqual(["carry", "read", "delete", "carry", "read"]);
    expect(payments(h).deletedAsked).toEqual([cus]);
  });

  it("on an unknown outcome that did not take effect, reads next time and then asks once", async () => {
    const h = deletionApp(database);
    const { buyer, cus } = await boundBuyer(h);
    payments(h).deleteOutcome = { kind: "unknown", tookEffect: false };
    const order = watch(h);
    await carry(h, buyer, order);
    expect(await customerRow(h, buyer.customerId)).toBeDefined();
    payments(h).deleteOutcome = undefined;
    h.clock.advanceMinutes(1);
    const next = await carry(h, buyer, order);
    expect(next).not.toMatchObject({ waitingOn: "provider" });
    expect(order).toEqual(["carry", "read", "delete", "carry", "read", "delete"]);
    expect(payments(h).deletedAsked).toEqual([cus, cus]);
    heldToOneRequestAfterAReading(order);
  });

  it("takes an id the provider does not know for no deletion: it asks nothing, deletes nothing, and tells the owner after the hour", async () => {
    const h = deletionApp(database);
    const { buyer, cus } = await boundBuyer(h);
    // As every stored id answers under a key for another account or mode.
    payments(h).unknownCustomers.add(cus);
    const order = watch(h);
    const answer = await carry(h, buyer, order);
    expect(answer).toMatchObject({ status: "started", waitingOn: "provider" });
    if (answer.status !== "started") {
      throw new Error("expected the deletion to wait");
    }
    expect((await deletionRow(h, answer.deletionId))?.waitingReason).toBe(
      "provider_customer_unknown",
    );
    await carry(h, buyer, order);
    expect(order).toEqual(["carry", "read", "carry", "read"]);
    expect(await customerRow(h, buyer.customerId)).toBeDefined();
    h.clock.advanceMinutes(61);
    await h.ambaron.deletions.continueAll();
    expect((await deletionRow(h, answer.deletionId))?.stuckAt).toEqual(h.clock.now());
    expect(payments(h).deletedAsked).toEqual([]);
    expect(await customerRow(h, buyer.customerId)).toBeDefined();
  });

  it("binds no provider customer after the door, so the provider's step cannot be passed by one made later", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    // An upgrade asks the provider for its customer, and is still waiting when the door closes.
    const fake = payments(h);
    const ensure = fake.ensureCustomer.bind(fake);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inside = () => {};
    const reached = new Promise<void>((resolve) => {
      inside = resolve;
    });
    fake.ensureCustomer = async (input) => {
      inside();
      await held;
      return ensure(input);
    };
    const upgrade = h.ambaron.billing.providerCustomerFor(buyer.customerId);
    await reached;
    // The door closes and the provider's step finds no customer on record; the job stops there.
    const stopped = deletionsOf(h, {
      afterStep: (step) => {
        if (step === "provider") {
          throw new Error("stopped after the provider's step");
        }
      },
    });
    expect(await stopped.deleteBuyer(buyer.customerId)).toMatchObject({
      status: "started",
      waitingOn: "last_text",
    });
    release();
    await expect(upgrade).rejects.toThrow(BINDING_REFUSED_CLOSING);
    const bound = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(billingAccounts).where(eq(billingAccounts.customerId, buyer.customerId)),
    );
    expect(bound).toEqual([]);
    expect((await h.ambaron.deletions.continueAll()).finished).toBeGreaterThanOrEqual(1);
    expect(await customerRow(h, buyer.customerId)).toBeUndefined();
  });

  it("asks nothing when the reading fails, and waits as provider_unreachable", async () => {
    const h = deletionApp(database);
    const { buyer } = await boundBuyer(h);
    payments(h).failing = true;
    const order = watch(h);
    const answer = await carry(h, buyer, order);
    expect(answer).toMatchObject({ status: "started", waitingOn: "provider" });
    expect(order).toEqual(["carry", "read"]);
    if (answer.status === "started") {
      expect((await deletionRow(h, answer.deletionId))?.waitingReason).toBe("provider_unreachable");
    }
    expect(await customerRow(h, buyer.customerId)).toBeDefined();
  });

  it("is skipped for a buyer with no provider customer on record", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const order = watch(h);
    const answer = await carry(h, buyer, order);
    expect(answer).not.toMatchObject({ waitingOn: "provider" });
    expect(order).toEqual(["carry"]);
  });

  it("waits with payments off for a buyer with a provider customer on record, and deletes nothing around the provider", async () => {
    const h = deletionApp(database);
    const { buyer } = await boundBuyer(h);
    const off = deletionsOf(h, { payments: undefined });
    const answer = await off.deleteBuyer(buyer.customerId);
    expect(answer).toMatchObject({ status: "started", waitingOn: "provider" });
    if (answer.status === "started") {
      expect((await deletionRow(h, answer.deletionId))?.waitingReason).toBe("payments_off");
    }
    expect(await customerRow(h, buyer.customerId)).toBeDefined();
    const [account] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(billingAccounts).where(eq(billingAccounts.customerId, buyer.customerId)),
    );
    expect(account?.providerCustomerId).toBeTruthy();
  });
});
