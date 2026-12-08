// The repair job's pages through the whole app (docs/repair-job.md, "The pages"): the way from a
// repair estimate's result to the offer, the offer signed out and signed in, the page with the
// link to Stripe's checkout, the job's page in each state a customer acts in, its two forms, and
// the refusals: another customer's job, a form without the session's token, a ZIP code that is
// not one. Payments are the stand-in; nothing here reaches Stripe.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FakePayments } from "../src/billing/payments.js";
import { saveCheck } from "../src/check/store.js";
import { repairJobs } from "../src/db/schema/repair.js";
import { customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { JOB_WORDS, OFFER_WORDS } from "../src/repair-jobs/wording.js";
import { escapeHtml } from "../src/site/html.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import { deletionsOf } from "./deletion-fixtures.js";
import { freshDatabase, type Harness, harness, replyOnce, type TestDatabase } from "./helpers.js";
import { paidState } from "./pass-helpers.js";
import { repairResult, repairWithLines } from "./repair-job-fixtures.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const COOKIE = "__Host-ambaron_session";
const SETTINGS = {
  CHECK: "stand-in",
  REPAIR_JOB: "stand-in",
  BUYER_MAIL: "stand-in",
  ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street, Miami, FL 33101",
};

let phones = 0;
function newUsPhone(): string {
  phones += 1;
  return `+1203556${String(phones).padStart(4, "0")}`;
}

function form(fields: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

interface Buyer {
  cookie: string;
  token: string;
  phone: string;
}

/** A buyer made by texting and signed in through the texted link, with the session's form token. */
async function signedIn(h: Harness): Promise<Buyer> {
  const phone = newUsPhone();
  await h.text(phone, "hello");
  await h.ambaron.http.request("/signin/phone", form({ phone }));
  await h.ambaron.account.settled();
  const link = h.messaging
    .bodies(phone)
    .flatMap((body) => [
      ...body.matchAll(/https:\/\/ambaron\.test\/sign-in-link\/([A-Za-z0-9_-]+)/g),
    ])
    .map((match) => String(match[1]))
    .at(-1);
  const tapped = await h.ambaron.http.request(`/sign-in-link/${link}`, { method: "POST" });
  const value = new RegExp(`${COOKIE}=([^;]+)`).exec(tapped.headers.get("set-cookie") ?? "")?.[1];
  const cookie = `${COOKIE}=${value}`;
  const html = await (
    await h.ambaron.http.request("/account/vehicles", { headers: { cookie } })
  ).text();
  const token = /name="form" value="([0-9a-f]{64})"/.exec(html)?.[1] ?? "";
  expect(token).not.toBe("");
  return { cookie, token, phone };
}

async function get(h: Harness, buyer: Buyer | undefined, path: string): Promise<Response> {
  return h.ambaron.http.request(path, buyer ? { headers: { cookie: buyer.cookie } } : undefined);
}

async function post(
  h: Harness,
  buyer: Buyer,
  path: string,
  fields: Record<string, string>,
): Promise<Response> {
  const sent = form({ form: buyer.token, ...fields });
  return h.ambaron.http.request(path, {
    ...sent,
    headers: { ...(sent.headers as Record<string, string>), cookie: buyer.cookie },
  });
}

function fake(h: Harness): FakePayments {
  const payments = h.ambaron.fakePayments;
  if (!payments) {
    throw new Error("the stand-in payments should be on");
  }
  return payments;
}

async function storedRepairCheck(h: Harness, totalCents?: number): Promise<string> {
  const check = await saveCheck(h.ambaron.db, {
    result: repairResult(totalCents),
    now: h.clock.now(),
    settings: h.ambaron.config,
  });
  return check.id;
}

function expectPrivate(response: Response): void {
  expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
  expect(response.headers.get("cache-control")).toBe("no-store");
}

/** The job's id, from the pay page's link back to it. */
function jobIdOf(html: string): string {
  const id = /href="\/repair-jobs\/([0-9a-f-]{36})"/.exec(html)?.[1];
  if (!id) {
    throw new Error("no link back to the job");
  }
  return id;
}

/** A checkout started from the offer's form, paid at the stand-in, and the job's id. */
async function paidJob(h: Harness, buyer: Buyer): Promise<string> {
  const checkId = await storedRepairCheck(h);
  const answer = await post(h, buyer, `/repair-jobs/offer/${checkId}`, {
    zip: "33101",
    mileage: "52,000",
  });
  expect(answer.status).toBe(200);
  const jobId = jobIdOf(await answer.text());
  const made = fake(h).repairJobCheckouts.find((one) => one.jobId === jobId);
  if (!made) {
    throw new Error("no checkout at the stand-in");
  }
  fake(h).passPresent.set(
    made.sessionId,
    paidState({ amountPaidCents: 1500, providerPaymentId: `pi_pages_${jobId.slice(0, 8)}` }),
  );
  return jobId;
}

describe("the way to the offer", () => {
  it("leads from a repair estimate's Get me other quotes to the offer while the job is on", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const checkId = await storedRepairCheck(h);
    const answer = await h.ambaron.http.request(`/check/r/${checkId}/quotes`, { method: "POST" });
    expect(answer.status).toBe(303);
    expect(answer.headers.get("location")).toBe(`/repair-jobs/offer/${checkId}`);
  });

  it("keeps the earlier page while the job is off", async () => {
    const h = harness(database, { settings: { CHECK: "stand-in" } });
    const checkId = await storedRepairCheck(h);
    const answer = await h.ambaron.http.request(`/check/r/${checkId}/quotes`, { method: "POST" });
    expect(answer.status).toBe(200);
    // With the job off its paths are nobody's.
    expect((await h.ambaron.http.request(`/repair-jobs/offer/${checkId}`)).status).toBe(404);
  });
});

describe("the offer", () => {
  it("shows the job, the price and the guarantee, and asks a visitor to sign in", async () => {
    const h = harness(database, { settings: SETTINGS });
    const checkId = await storedRepairCheck(h);
    const answer = await get(h, undefined, `/repair-jobs/offer/${checkId}`);
    expect(answer.status).toBe(200);
    expectPrivate(answer);
    const html = await answer.text();
    expect(html).toContain(escapeHtml(OFFER_WORDS.title));
    expect(html).toContain(escapeHtml(OFFER_WORDS.guarantee(1500, 45_000)));
    expect(html).toContain(escapeHtml(OFFER_WORDS.signedOut));
    expect(html).toContain('href="/signin"');
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<script");
  });

  it("offers no job for an estimate longer than a call can ask a shop to quote, and starts none", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const buyer = await signedIn(h);
    const check = await saveCheck(h.ambaron.db, {
      result: repairWithLines(["a".repeat(110), "b".repeat(110)]),
      now: h.clock.now(),
      settings: h.ambaron.config,
    });
    const offer = await (await get(h, buyer, `/repair-jobs/offer/${check.id}`)).text();
    expect(offer).toContain(escapeHtml(OFFER_WORDS.tooLong));
    expect(offer).not.toContain(escapeHtml(OFFER_WORDS.pay(1500)));
    const answer = await post(h, buyer, `/repair-jobs/offer/${check.id}`, { zip: "33101" });
    expect(answer.status).not.toBe(200);
    expect(await answer.text()).toContain(escapeHtml(OFFER_WORDS.tooLong));
    expect(fake(h).repairJobCheckouts).toHaveLength(0);
  });

  it("answers a check that is not there with the not-found page", async () => {
    const h = harness(database, { settings: SETTINGS });
    const missing = await get(
      h,
      undefined,
      "/repair-jobs/offer/00000000-0000-4000-8000-000000000000",
    );
    expect(missing.status).toBe(404);
    expectPrivate(missing);
  });

  it("starts a checkout from the signed-in form and shows the link to Stripe's page", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const buyer = await signedIn(h);
    const checkId = await storedRepairCheck(h);
    const offer = await (await get(h, buyer, `/repair-jobs/offer/${checkId}`)).text();
    expect(offer).toContain(`action="/repair-jobs/offer/${checkId}"`);
    expect(offer).toContain(escapeHtml(OFFER_WORDS.pay(1500)));
    const answer = await post(h, buyer, `/repair-jobs/offer/${checkId}`, { zip: "33101" });
    expect(answer.status).toBe(200);
    expectPrivate(answer);
    const html = await answer.text();
    expect(html).toContain(escapeHtml(JOB_WORDS.payHeading));
    const jobId = jobIdOf(html);
    const made = fake(h).repairJobCheckouts.find((one) => one.jobId === jobId);
    expect(made).toBeDefined();
    expect(html).toContain(`/job/${made?.sessionId}"`);
    // The job's page before the payment: waiting, with a way to pay again.
    const waiting = await (await get(h, buyer, `/repair-jobs/${jobId}`)).text();
    expect(waiting).toContain(escapeHtml(JOB_WORDS.waitingPayment));
    expect(waiting).toContain(`action="/repair-jobs/${jobId}/pay"`);
  });

  it("refuses a ZIP code that is not one, and a mileage that is not a number, with the form again", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const buyer = await signedIn(h);
    const checkId = await storedRepairCheck(h);
    const badZip = await post(h, buyer, `/repair-jobs/offer/${checkId}`, { zip: "3310" });
    expect(badZip.status).toBe(400);
    expect(await badZip.text()).toContain(escapeHtml(OFFER_WORDS.zipRefused));
    const badMiles = await post(h, buyer, `/repair-jobs/offer/${checkId}`, {
      zip: "33101",
      mileage: "about 50k",
    });
    expect(badMiles.status).toBe(400);
    const html = await badMiles.text();
    expect(html).toContain(escapeHtml(OFFER_WORDS.mileageRefused));
    expect(html).toContain('value="about 50k"');
    expect(fake(h).repairJobCheckouts).toHaveLength(0);
  });

  it("refuses a form without the session's token, and sends a visitor with no session to sign in", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const buyer = await signedIn(h);
    const checkId = await storedRepairCheck(h);
    const wrong = await post(
      h,
      { ...buyer, token: "0".repeat(64) },
      `/repair-jobs/offer/${checkId}`,
      {
        zip: "33101",
      },
    );
    expect(wrong.status).toBe(403);
    expectPrivate(wrong);
    const noSession = await h.ambaron.http.request(
      `/repair-jobs/offer/${checkId}`,
      form({ zip: "33101" }),
    );
    expect(noSession.status).toBe(303);
    expect(noSession.headers.get("location")).toBe("/signin");
    expect(fake(h).repairJobCheckouts).toHaveLength(0);
  });
});

describe("the job's page", () => {
  it("finds the payment on load, shows the shops, and takes the approval", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const buyer = await signedIn(h);
    const jobId = await paidJob(h, buyer);
    const shown = await get(h, buyer, `/repair-jobs/${jobId}`);
    expect(shown.status).toBe(200);
    expectPrivate(shown);
    const html = await shown.text();
    expect(html).toContain(escapeHtml(JOB_WORDS.approveHeading));
    expect(html).toContain("Example Auto Care");
    // Each shop with the number it will be called on, and what the calls share.
    expect(html).toContain("(305) 555-0101");
    expect(html).toContain(escapeHtml(OFFER_WORDS.shared));
    expect(html).toContain(`action="/repair-jobs/${jobId}/approve"`);
    expect(html).toContain(`action="/repair-jobs/${jobId}/cancel"`);
    const approved = await post(h, buyer, `/repair-jobs/${jobId}/approve`, {});
    expect(approved.status).toBe(200);
    const after = await approved.text();
    expect(after).toContain(escapeHtml(JOB_WORDS.approvedAnswer));
    expect(after).toContain(escapeHtml(JOB_WORDS.calling));
    // Approved once: a second press (a double click) answers the same and hands nothing over
    // again, and the cancel is gone.
    expect(after).not.toContain(`action="/repair-jobs/${jobId}/cancel"`);
    const again = await (await post(h, buyer, `/repair-jobs/${jobId}/approve`, {})).text();
    expect(again).toContain(escapeHtml(JOB_WORDS.approvedAnswer));
    const cancel = await (await post(h, buyer, `/repair-jobs/${jobId}/cancel`, {})).text();
    expect(cancel).toContain(escapeHtml(JOB_WORDS.cancelRefused));
  });

  it("cancels a paid job before the approval, with the refund on its way", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const buyer = await signedIn(h);
    const jobId = await paidJob(h, buyer);
    await get(h, buyer, `/repair-jobs/${jobId}`);
    const cancelled = await post(h, buyer, `/repair-jobs/${jobId}/cancel`, {});
    expect(cancelled.status).toBe(200);
    const html = await cancelled.text();
    expect(html).toContain(escapeHtml(JOB_WORDS.cancelledAnswer));
    expect(html).toContain(escapeHtml(JOB_WORDS.cancelled(1500)));
    expect(html).not.toContain(`action="/repair-jobs/${jobId}/approve"`);
  });

  it("is not shown to another customer, and their forms change nothing", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const owner = await signedIn(h);
    const other = await signedIn(h);
    const jobId = await paidJob(h, owner);
    await get(h, owner, `/repair-jobs/${jobId}`);
    const seen = await get(h, other, `/repair-jobs/${jobId}`);
    expect(seen.status).toBe(404);
    expectPrivate(seen);
    expect(await seen.text()).toContain(escapeHtml(JOB_WORDS.notYours));
    const cancel = await post(h, other, `/repair-jobs/${jobId}/cancel`, {});
    expect(cancel.status).toBe(404);
    // Still the owner's, still waiting for the approval.
    const mine = await (await get(h, owner, `/repair-jobs/${jobId}`)).text();
    expect(mine).toContain(`action="/repair-jobs/${jobId}/approve"`);
  });

  it("sends a visitor with no session to sign in, and refuses a form without the token", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const buyer = await signedIn(h);
    const jobId = await paidJob(h, buyer);
    const noSession = await get(h, undefined, `/repair-jobs/${jobId}`);
    expect(noSession.status).toBe(303);
    expect(noSession.headers.get("location")).toBe("/signin");
    expectPrivate(noSession);
    const wrong = await post(
      h,
      { ...buyer, token: "0".repeat(64) },
      `/repair-jobs/${jobId}/cancel`,
      {},
    );
    expect(wrong.status).toBe(403);
    const html = await (await get(h, buyer, `/repair-jobs/${jobId}`)).text();
    expect(html).toContain(`action="/repair-jobs/${jobId}/cancel"`);
  });
});

describe("deleting the account while a job's money is open", () => {
  it("is refused with the job's own sentence while a paid job runs, and nothing is changed", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const buyer = await signedIn(h);
    const { customerId } = await h.scopeFor(buyer.phone);
    const jobId = await paidJob(h, buyer);
    await get(h, buyer, `/repair-jobs/${jobId}`);
    const page = await get(h, buyer, "/account/delete");
    expect(await page.text()).toContain(escapeHtml(JOB_WORDS.deleteRefused));
    const deletions = deletionsOf(h, { log: () => {} });
    expect(await deletions.check(customerId)).toEqual({ allowed: false, reason: "has_repair_job" });
    expect(await deletions.deleteBuyer(customerId)).toEqual({
      status: "refused",
      reason: "has_repair_job",
    });
    const [still] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ closingAt: customers.closingAt })
        .from(customers)
        .where(eq(customers.id, customerId)),
    );
    expect(still?.closingAt).toBeNull();
  });

  it("goes ahead once the job has ended and its refund has gone through, and takes the job's rows", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const buyer = await signedIn(h);
    const { customerId } = await h.scopeFor(buyer.phone);
    const jobId = await paidJob(h, buyer);
    await get(h, buyer, `/repair-jobs/${jobId}`);
    await post(h, buyer, `/repair-jobs/${jobId}/cancel`, {});
    const deletions = deletionsOf(h, { log: () => {} });
    // The refund is requested and not yet settled: still refused.
    expect(await deletions.check(customerId)).toEqual({ allowed: false, reason: "has_repair_job" });
    h.clock.advanceMinutes(11);
    await h.ambaron.repairJobs?.housekeeping();
    expect((await deletions.check(customerId)).allowed).toBe(true);
    const answer = await deletions.deleteBuyer(customerId);
    expect(answer.status).toBe("deleted");
    const left = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ id: repairJobs.id })
        .from(repairJobs)
        .where(eq(repairJobs.customerId, customerId)),
    );
    expect(left).toEqual([]);
  });

  it("expires a checkout that was never paid at Stripe before the door, and goes ahead", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const buyer = await signedIn(h);
    const { customerId } = await h.scopeFor(buyer.phone);
    const checkId = await storedRepairCheck(h);
    const answer = await post(h, buyer, `/repair-jobs/offer/${checkId}`, { zip: "33101" });
    const jobId = jobIdOf(await answer.text());
    const made = fake(h).repairJobCheckouts.find((one) => one.jobId === jobId);
    const deletions = deletionsOf(h, { log: () => {} });
    // The button is offered: pressing it is what closes the checkout.
    expect((await deletions.check(customerId)).allowed).toBe(true);
    expect((await deletions.deleteBuyer(customerId)).status).toBe("deleted");
    expect(fake(h).expired).toContain(made?.sessionId);
    expect(fake(h).passPresent.get(made?.sessionId ?? "")).toEqual({ kind: "expired" });
  });

  it("holds the door when the open checkout turns out paid, and deletes nothing", async () => {
    const h = harness(database, { script: replyOnce("Hi!"), settings: SETTINGS });
    const buyer = await signedIn(h);
    const { customerId } = await h.scopeFor(buyer.phone);
    const checkId = await storedRepairCheck(h);
    const answer = await post(h, buyer, `/repair-jobs/offer/${checkId}`, { zip: "33101" });
    const jobId = jobIdOf(await answer.text());
    const made = fake(h).repairJobCheckouts.find((one) => one.jobId === jobId);
    // Paid at Stripe, and the delivery not yet here: our row still says offered.
    fake(h).passPresent.set(
      made?.sessionId ?? "",
      paidState({ amountPaidCents: 1500, providerPaymentId: "pi_paid_late" }),
    );
    const deletions = deletionsOf(h, { log: () => {} });
    expect(await deletions.deleteBuyer(customerId)).toEqual({
      status: "refused",
      reason: "has_repair_job",
    });
    const [job] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(repairJobs).where(eq(repairJobs.id, jobId)),
    );
    expect(job?.status).toBe("offered");
    expect(job?.reconcileDueAt).not.toBeNull();
  });
});
