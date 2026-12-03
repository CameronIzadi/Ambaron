// What each state of a subscription means (src/billing/status.ts; docs/billing.md, "What each
// subscription state means"): one table, asked by every other place, and the stand-in held to it.

import { describe, expect, it } from "vitest";
import { FakePayments } from "../src/billing/payments.js";
import {
  type BillingStatus,
  readStoredStatus,
  readSubscriptionStatus,
  SUBSCRIPTION_STATUSES,
  statusMeaning,
  storedStatusMeaning,
} from "../src/billing/status.js";

/** The table of docs/billing.md, row by row. */
const TABLE: Record<
  BillingStatus,
  {
    plan: "free" | "plus";
    block: string;
    blocksCheckout: boolean;
    cardChange: boolean;
    periodEndChange: boolean;
    cancelAtOnce: boolean;
    owedWithoutPlus: boolean;
  }
> = {
  active: paid(),
  trialing: paid(),
  past_due: retrying(),
  unpaid: stoppedRetrying(),
  incomplete: free(),
  paused: free(),
  canceled: free(),
  incomplete_expired: free(),
  none: free(),
};

function paid() {
  return {
    plan: "plus" as const,
    block: "by_plan",
    blocksCheckout: true,
    cardChange: true,
    periodEndChange: true,
    cancelAtOnce: false,
    owedWithoutPlus: false,
  };
}

/** A payment failed and Stripe is retrying it: Plus stays on, and its period does not renew. */
function retrying() {
  return {
    plan: "plus" as const,
    block: "retrying",
    blocksCheckout: true,
    cardChange: true,
    periodEndChange: false,
    cancelAtOnce: true,
    owedWithoutPlus: false,
  };
}

/** Stripe stopped retrying and the invoice stays open: Free, and the payment may still be owed. */
function stoppedRetrying() {
  return {
    plan: "free" as const,
    block: "stopped_retrying",
    blocksCheckout: true,
    cardChange: true,
    periodEndChange: false,
    cancelAtOnce: true,
    owedWithoutPlus: true,
  };
}

function free() {
  return {
    plan: "free" as const,
    block: "by_plan",
    blocksCheckout: false,
    cardChange: false,
    periodEndChange: false,
    cancelAtOnce: false,
    owedWithoutPlus: false,
  };
}

describe("what each subscription state means", () => {
  it("lists exactly Stripe's eight states", () => {
    expect([...SUBSCRIPTION_STATUSES].sort()).toEqual(
      [
        "active",
        "canceled",
        "incomplete",
        "incomplete_expired",
        "past_due",
        "paused",
        "trialing",
        "unpaid",
      ].sort(),
    );
  });

  it("gives each of the eight and none its meaning by name", () => {
    for (const [status, meaning] of Object.entries(TABLE)) {
      expect(statusMeaning(status as BillingStatus), status).toMatchObject(meaning);
    }
  });

  it("ranks a paid subscription first, then one being retried, then one Stripe stopped retrying, then the rest", () => {
    const rank = (status: BillingStatus) => statusMeaning(status).rank;
    expect(rank("active")).toBe(rank("trialing"));
    expect(rank("active")).toBeLessThan(rank("past_due"));
    expect(rank("past_due")).toBeLessThan(rank("unpaid"));
    for (const rest of ["incomplete", "paused", "canceled", "incomplete_expired"] as const) {
      expect(rank("unpaid")).toBeLessThan(rank(rest));
    }
  });

  it("reads Stripe's words and nothing else as states, and a stored word that is none of them as unrecognised", () => {
    for (const status of SUBSCRIPTION_STATUSES) {
      expect(readSubscriptionStatus(status)).toBe(status);
      expect(readStoredStatus(status)).toBe(status);
    }
    for (const odd of ["none", "Active", "past-due", "", "suspended", 7, null]) {
      expect(readSubscriptionStatus(odd), String(odd)).toBeUndefined();
    }
    expect(readStoredStatus("none")).toBe("none");
    for (const odd of ["Active", "past-due", "", "suspended"]) {
      expect(readStoredStatus(odd), odd).toBe("unrecognised");
    }
  });

  it("reads a stored unrecognised word as nothing the provider said: the stored plan decides, and nothing is owed", () => {
    expect(storedStatusMeaning("unrecognised")).toEqual({
      block: "by_plan",
      blocksCheckout: false,
      cardChange: false,
      periodEndChange: false,
      cancelAtOnce: false,
      owedWithoutPlus: false,
    });
    expect(storedStatusMeaning("past_due")).toMatchObject(TABLE.past_due);
  });
});

describe("the stand-in, held to the same list", () => {
  it("refuses to answer with a state none of the eight, in the adapter's words", async () => {
    const fake = new FakePayments();
    fake.present.set("cus_1", { plan: "free", providerSubscriptionId: "sub_1", status: "odd" });
    await expect(fake.presentState({ providerCustomerId: "cus_1" })).rejects.toThrow(
      "Stripe's list of subscriptions named a state this code does not know",
    );
    await expect(
      fake.readSubscription({ providerCustomerId: "cus_1", providerSubscriptionId: "sub_1" }),
    ).rejects.toThrow("Stripe's subscription answer named a state this code does not know");
  });

  it("answers Plus for a subscription Stripe is retrying, and Free for one it stopped retrying", async () => {
    const fake = new FakePayments();
    fake.present.set("cus_1", {
      plan: "plus",
      providerSubscriptionId: "sub_1",
      status: "past_due",
    });
    expect(await fake.presentState({ providerCustomerId: "cus_1" })).toMatchObject({
      plan: "plus",
      status: "past_due",
    });
    fake.present.set("cus_1", {
      plan: "free",
      providerSubscriptionId: "sub_1",
      status: "past_due",
    });
    await expect(fake.presentState({ providerCustomerId: "cus_1" })).rejects.toThrow(
      "the stand-in was told plan free for a past_due subscription",
    );
    fake.present.set("cus_1", { plan: "free", providerSubscriptionId: "sub_1", status: "unpaid" });
    expect(await fake.presentState({ providerCustomerId: "cus_1" })).toMatchObject({
      plan: "free",
      status: "unpaid",
    });
  });

  it("refuses a plan its state does not give, a test's own mistake", async () => {
    const fake = new FakePayments();
    fake.present.set("cus_1", { plan: "free", providerSubscriptionId: "sub_1", status: "active" });
    await expect(fake.presentState({ providerCustomerId: "cus_1" })).rejects.toThrow(
      "the stand-in was told plan free for a active subscription",
    );
    fake.present.set("cus_1", { plan: "plus", providerSubscriptionId: "sub_1", status: "active" });
    expect(await fake.presentState({ providerCustomerId: "cus_1" })).toMatchObject({
      plan: "plus",
      status: "active",
    });
  });
});
