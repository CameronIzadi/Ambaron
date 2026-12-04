import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelRequest, ModelResponse } from "../src/agent/model.js";
import { call } from "../src/agent/models/scripted.js";
import { keyMaker } from "../src/agent/tools.js";
import { sha256Hex } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import { lockCustomer } from "../src/db/queries.js";
import { actions, approvals, events } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { APPROVAL_PAGE_HEADERS } from "../src/http/app.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import {
  everythingTheModelSaw,
  freshDatabase,
  harness,
  newPhone,
  startedBy,
  toolOutputs,
} from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** Whether the run was started by the buyer's asking to pay. The buyer's other texts ask for nothing. */
const asksToPay = (request: ModelRequest) => /^pay\b/i.test(startedBy(request));

/** A model that asks to pay the buyer's salon $45, once per run, when their text asks it to pay. */
function paymentScript(
  amountCents = 4500,
  times = 1,
  payee: (request: ModelRequest) => string = () => "Halo Nails",
  reason = "Deposit for a gel manicure on Thursday",
) {
  return (request: ModelRequest): ModelResponse => {
    if (!asksToPay(request) || toolOutputs(request).length >= times) {
      return { toolCalls: [] };
    }
    return {
      toolCalls: [
        call("propose_payment", { amount_cents: amountCents, payee: payee(request), reason }),
      ],
    };
  };
}

async function askToPay(options: { amountCents?: number; times?: number } = {}) {
  const h = harness(database, { script: paymentScript(options.amountCents, options.times) });
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  await h.text(phone, "Pay the deposit at Halo Nails");
  const payment = async () => {
    const [row] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "payment.make")),
    );
    return row;
  };
  return { h, phone, scope, token: h.lastApprovalToken(), payment };
}

describe("approval links", () => {
  it("parks anything that costs money until the buyer approves it", async () => {
    const { h, payment } = await askToPay();
    expect((await payment())?.status).toBe("awaiting_approval");
    const text = h.messaging.bodies().at(-1) ?? "";
    expect(text).toContain("Pay $45.00 to Halo Nails?");
    expect(text).toContain("The link works once and expires in 30 minutes.");
  });

  it("stores only a hash of the link's token", async () => {
    const { scope, token } = await askToPay();
    const [approval] = await scope.run((tx) => tx.select().from(approvals));
    expect(approval?.tokenHash).toBe(sha256Hex(token));
    expect(JSON.stringify(approval)).not.toContain(token);
  });

  it("builds the page from the stored approval", async () => {
    const { h, token } = await askToPay();
    const page = await h.ambaron.http.request(`/a/${token}`);
    const html = await page.text();
    expect(page.status).toBe(200);
    // The amount and the payee, as stored with the action the buyer's tap will release.
    expect(html).toContain("Pay $45.00 to Halo Nails?");
    expect(html).toContain('<p class="kt-approve__amount">$45.00</p>');
    expect(html).toContain("To: Halo Nails.");
    expect(html).toContain("For: Deposit for a gel manicure on Thursday.");
  });

  it("gives every answer under the link its own headers: never kept, no referrer, no script", async () => {
    const { h, token } = await askToPay();
    const answers = [
      await h.ambaron.http.request(`/a/${token}`),
      await h.ambaron.http.request(`/a/${token}`, { method: "POST" }),
      // A second tap is refused, and a link nobody made is not found: both are answers too.
      await h.ambaron.http.request(`/a/${token}`, { method: "POST" }),
      await h.ambaron.http.request("/a/no-such-link-0123456789abcdef"),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 409, 404]);
    for (const answer of answers) {
      for (const [name, value] of Object.entries(APPROVAL_PAGE_HEADERS)) {
        expect(answer.headers.get(name)).toBe(value);
      }
      const html = await answer.text();
      expect(html).not.toContain("<script");
      expect(html).not.toMatch(/<style|style="/);
      // The private class's policy: the site's own stylesheets, pictures and fonts, no script and
      // no inline style.
      expect(answer.headers.get("Content-Security-Policy")).toBe(PRIVATE_CSP);
      expect(answer.headers.get("Content-Security-Policy")).not.toMatch(/script-src|unsafe-inline/);
    }
  });

  it("releases the stored action on the buyer's tap, once", async () => {
    const { h, token, payment } = await askToPay();
    const first = await h.ambaron.http.request(`/a/${token}`, { method: "POST" });
    expect(first.status).toBe(200);
    // Payments are not connected, so the released action fails cleanly and the buyer is told.
    expect((await payment())?.status).toBe("failed");
    expect(h.messaging.bodies().at(-1)).toBe("I could not pay Halo Nails. No money moved.");

    const second = await h.ambaron.http.request(`/a/${token}`, { method: "POST" });
    expect(second.status).toBe(409);
    expect(await second.text()).toContain("already approved");
  });

  it("lets only one of two taps at the same moment win", async () => {
    const { h, token } = await askToPay();
    const results = await Promise.all([
      h.ambaron.approvals.redeem(token),
      h.ambaron.approvals.redeem(token),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });

  it("asks once, even when the model proposes the same payment again", async () => {
    const { h, scope } = await askToPay({ times: 3 });
    expect(await scope.run((tx) => tx.select().from(approvals))).toHaveLength(1);
    expect(h.messaging.bodies().filter((body) => body.includes("Approve here"))).toHaveLength(1);
    expect(
      await scope.run((tx) => tx.select().from(actions).where(eq(actions.kind, "payment.make"))),
    ).toHaveLength(1);
    expect(everythingTheModelSaw(h.model)).toContain(
      "The buyer has been sent an approval link. Do not ask again.",
    );
  });

  it("replaces a waiting request when the buyer asks again, and ends the old link", async () => {
    const { h, phone, scope, token: oldToken } = await askToPay();
    h.clock.advanceMinutes(5);
    await h.text(phone, "Pay the deposit at Halo Nails please");
    const newToken = h.lastApprovalToken();
    expect(newToken).not.toBe(oldToken);

    const payments = () =>
      scope.run((tx) =>
        tx
          .select()
          .from(actions)
          .where(eq(actions.kind, "payment.make"))
          .orderBy(actions.createdAt),
      );
    expect((await payments()).map((row) => row.status)).toEqual(["cancelled", "awaiting_approval"]);

    // The old link is dead, and the page says so. The new one works.
    const oldTap = await h.ambaron.http.request(`/a/${oldToken}`, { method: "POST" });
    expect(oldTap.status).toBe(409);
    expect(await oldTap.text()).toContain("This link has expired");
    expect((await h.ambaron.http.request(`/a/${newToken}`, { method: "POST" })).status).toBe(200);
    expect((await payments()).map((row) => row.status)).toEqual(["cancelled", "failed"]);
  });

  it("withdraws the request when the text with the link cannot be sent", async () => {
    const h = harness(database, { script: paymentScript() });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    h.messaging.mode = "refuse";
    await h.text(phone, "Pay the deposit at Halo Nails");

    const [payment] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "payment.make")),
    );
    expect(payment?.status).toBe("cancelled");
    const [approval] = await scope.run((tx) => tx.select().from(approvals));
    expect(approval?.usedAt).toBeNull();
    expect(approval?.expiresAt.getTime()).toBeLessThanOrEqual(h.clock.now().getTime());
    // The model is told the truth: the buyer has no link.
    expect(everythingTheModelSaw(h.model)).toContain("could not be sent, so nothing is waiting");
    expect(everythingTheModelSaw(h.model)).not.toContain(
      "The buyer has been sent an approval link",
    );
  });

  it("asks before paying again when an earlier payment could not be confirmed", async () => {
    const { h, phone, scope } = await askToPay();
    // Pretend that payment went out and its result never came back.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(actions)
        .set({ status: "unknown" })
        .where(and(eq(actions.kind, "payment.make"), eq(actions.customerId, scope.customerId))),
    );
    h.clock.advanceMinutes(5);
    await h.text(phone, "Pay the deposit at Halo Nails again");

    const text = h.messaging.bodies().at(-1) ?? "";
    expect(text).toContain("Pay $45.00 to Halo Nails again?");
    expect(text).toContain(
      "An earlier payment could not be confirmed, so it may have gone through.",
    );
    const payments = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "payment.make")).orderBy(actions.createdAt),
    );
    expect(payments.at(-1)?.status).toBe("awaiting_approval");
    expect(payments.at(-1)?.payload).toMatchObject({ repeatAfterUnknown: true });
  });

  it("shows on the page the action the buyer's tap will release, even after a retry proposed something else", async () => {
    // First attempt: a $90 payment was recorded, then the run died before any link was made.
    const h = harness(database, { queueMode: "manual", script: paymentScript(4500) });
    const phone = newPhone();
    await h.text(phone, "hi");
    await h.ambaron.inlineQueue?.drain();
    const scope = await h.scopeFor(phone);
    const text = await h.text(phone, "Pay the deposit at Halo Nails");
    if (text.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    await scope.run((tx) =>
      h.ambaron.outbox.record(tx, {
        customerId: scope.customerId,
        kind: "payment.make",
        idempotencyKey: keyMaker(text.eventId)("payment"),
        payload: { amountCents: 9000, payee: "Halo Nails", reason: "Deposit for a cut and color" },
        status: "awaiting_approval",
        reason: "anything that costs money needs the buyer's approval",
      }),
    );

    // The retry: this time the model proposes $45 for the same step.
    await h.ambaron.inlineQueue?.drain();

    const page = await (await h.ambaron.http.request(`/a/${h.lastApprovalToken()}`)).text();
    expect(page).toContain("$90.00");
    expect(page).toContain("Deposit for a cut and color");
    expect(page).not.toContain("$45.00");
    const stored = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "payment.make")),
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]?.payload).toMatchObject({ amountCents: 9000 });
  });

  it("will not release an action that changed after the link was made", async () => {
    const { h, scope, token, payment } = await askToPay();
    const before = await payment();
    // A run cannot do this: the run role may not write an action's payload at all (see
    // isolation.test.ts). The fingerprint is the second line of defence, against anything that can.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(actions)
        .set({ payload: { ...before?.payload, amountCents: 99_900 } })
        .where(and(eq(actions.kind, "payment.make"), eq(actions.customerId, scope.customerId))),
    );
    const tapped = await h.ambaron.http.request(`/a/${token}`, { method: "POST" });
    expect(tapped.status).toBe(409);
    expect(await tapped.text()).toContain("Something changed");
    expect((await payment())?.status).toBe("awaiting_approval");
    // The refusal rolled back, so the link itself was not used up.
    const [approval] = await scope.run((tx) => tx.select().from(approvals));
    expect(approval?.usedAt).toBeNull();
  });

  it("recovers a release that was lost between the buyer's tap and the queue", async () => {
    const { h, token, payment } = await askToPay();
    // Pretend the server died right after the tap was saved: nothing was queued.
    const tap = await h.ambaron.approvals.redeem(token);
    expect(tap.ok).toBe(true);
    expect((await payment())?.status).toBe("approved");

    // The buyer taps again. The page says it was already approved, and the release is queued now.
    const again = await h.ambaron.http.request(`/a/${token}`, { method: "POST" });
    expect(again.status).toBe(409);
    expect((await payment())?.status).toBe("failed");
    expect(h.messaging.bodies().at(-1)).toBe("I could not pay Halo Nails. No money moved.");
  });

  it("recovers a lost release by housekeeping when the buyer does not tap again", async () => {
    const { h, token, payment } = await askToPay();
    await h.ambaron.approvals.redeem(token);
    expect((await payment())?.status).toBe("approved");
    h.clock.advanceMinutes(3);
    const swept = await h.ambaron.housekeeping();
    expect(swept.released).toBeGreaterThanOrEqual(1);
    expect((await payment())?.status).toBe("failed");
  });

  it("refuses an expired link and leaves the action waiting", async () => {
    const { h, token, payment } = await askToPay();
    h.clock.advanceMinutes(31);
    const page = await h.ambaron.http.request(`/a/${token}`);
    expect(await page.text()).toContain("This link has expired");
    const tapped = await h.ambaron.http.request(`/a/${token}`, { method: "POST" });
    expect(tapped.status).toBe(409);
    expect((await payment())?.status).toBe("awaiting_approval");
  });

  it("does not approve when a tap that began before expiry waits past it for the buyer's lock", async () => {
    const { h, token, payment } = await askToPay();
    h.clock.advanceMinutes(29);
    // The tap finds its link, and then another transaction holds the buyer's lock, the one
    // the tap takes, until the link has expired. The tap must judge expiry by the clock once
    // it holds the lock. The blocker takes that lock and not merely the database, so that
    // the test means the same on a real Postgres server, where a plain query would block
    // nothing, as on PGlite, where every transaction waits for the one before.
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocker: Promise<unknown> | undefined;
    const approvalsWithFind = h.ambaron.approvals as unknown as {
      find(token: string): Promise<{ customerId: string } | undefined>;
    };
    const find = approvalsWithFind.find.bind(approvalsWithFind);
    approvalsWithFind.find = async (asked: string) => {
      const found = await find(asked);
      if (!found) {
        throw new Error("the tap did not find its link");
      }
      await new Promise<void>((held) => {
        blocker = systemRun(h.ambaron.db, async (tx) => {
          await lockCustomer(tx, found.customerId);
          held();
          await gate;
        });
      });
      return found;
    };
    const tap = h.ambaron.approvals.redeem(token);
    await new Promise((resolve) => setTimeout(resolve, 50));
    h.clock.advanceMinutes(2);
    release();
    await blocker;
    expect(await tap).toEqual({ ok: false, reason: "expired" });
    expect((await payment())?.status).toBe("awaiting_approval");
  });

  it("answers an unknown link with a plain not-found page", async () => {
    const { h } = await askToPay();
    const page = await h.ambaron.http.request("/a/this-is-not-a-real-token-0000000000");
    expect(page.status).toBe(404);
    const tapped = await h.ambaron.http.request("/a/this-is-not-a-real-token-0000000000", {
      method: "POST",
    });
    expect(tapped.status).toBe(404);
  });

  it("escapes text on the page", async () => {
    const h = harness(database, {
      script: paymentScript(100, 1, () => "Halo Nails", "<script>alert(1)</script>"),
    });
    const phone = newPhone();
    await h.text(phone, "hi");
    await h.text(phone, "pay Halo Nails");
    const page = await h.ambaron.http.request(`/a/${h.lastApprovalToken()}`);
    const html = await page.text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("still delivers the link when the run dies between making it and sending it", async () => {
    const h = harness(database, { script: paymentScript() });
    const phone = newPhone();
    await h.text(phone, "hi");
    // Pretend the process died at the moment the text with the link was about to be sent.
    const dispatch = h.ambaron.outbox.dispatch.bind(h.ambaron.outbox);
    h.ambaron.outbox.dispatch = async () => {
      throw new Error("the process died");
    };
    await h.text(phone, "Pay the deposit at Halo Nails");
    expect(h.messaging.sent).toHaveLength(0);
    h.ambaron.outbox.dispatch = dispatch;

    // The link and its text were written down in one step, so housekeeping can send it.
    h.clock.advanceMinutes(3);
    await h.ambaron.housekeeping();
    expect(h.messaging.bodies().filter((body) => body.includes("Approve here"))).toHaveLength(1);
    const tapped = await h.ambaron.http.request(`/a/${h.lastApprovalToken()}`, { method: "POST" });
    expect(tapped.status).toBe(200);
  });

  it("withdraws the request when housekeeping's try to deliver the link is refused", async () => {
    const h = harness(database, { script: paymentScript() });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    // The process dies before the text with the link goes out.
    const dispatch = h.ambaron.outbox.dispatch.bind(h.ambaron.outbox);
    h.ambaron.outbox.dispatch = async () => {
      throw new Error("the process died");
    };
    await h.text(phone, "Pay the deposit at Halo Nails");
    h.ambaron.outbox.dispatch = dispatch;

    // Housekeeping tries to deliver it, and the provider refuses outright.
    h.messaging.mode = "refuse";
    h.clock.advanceMinutes(3);
    await h.ambaron.housekeeping();

    const [payment] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "payment.make")),
    );
    expect(payment?.status).toBe("cancelled");
    const [approval] = await scope.run((tx) => tx.select().from(approvals));
    expect(approval?.usedAt).toBeNull();
    expect(approval?.expiresAt.getTime()).toBeLessThanOrEqual(h.clock.now().getTime());
  });

  it("counts the approval text against the run's limit on texts", async () => {
    const h = harness(database, {
      script: (request) => {
        const outputs = toolOutputs(request);
        if (!asksToPay(request)) {
          return { toolCalls: [] };
        }
        if (outputs.length < 3) {
          return {
            toolCalls: [
              call("reply_to_customer", { text: `note ${outputs.length + 1}`, finished: false }),
            ],
          };
        }
        if (outputs.length === 3) {
          return {
            toolCalls: [
              call("propose_payment", {
                amount_cents: 4500,
                payee: "Halo Nails",
                reason: "Deposit",
              }),
            ],
          };
        }
        return { toolCalls: [] };
      },
    });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    await h.text(phone, "Pay the deposit at Halo Nails");

    // Three replies used the run's texts, so no fourth text carries a link, and nothing waits.
    expect(h.messaging.attempts).toBe(3);
    expect(
      await scope.run((tx) => tx.select().from(actions).where(eq(actions.kind, "payment.make"))),
    ).toEqual([]);
    expect(everythingTheModelSaw(h.model)).toContain(
      "no more texts can go to the buyer in this run",
    );
  });

  it("does not send an approval text after a text that could not be confirmed", async () => {
    const h = harness(database, {
      script: (request) => {
        const outputs = toolOutputs(request);
        if (!asksToPay(request)) {
          return { toolCalls: [] };
        }
        if (outputs.length === 0) {
          return {
            toolCalls: [call("reply_to_customer", { text: "One moment.", finished: true })],
          };
        }
        if (outputs.length === 1) {
          return {
            toolCalls: [
              call("propose_payment", {
                amount_cents: 4500,
                payee: "Halo Nails",
                reason: "Deposit",
              }),
            ],
          };
        }
        return { toolCalls: [] };
      },
    });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    h.messaging.mode = "unknown";
    await h.text(phone, "Pay the deposit at Halo Nails");
    expect(h.messaging.attempts).toBe(1);
    expect(
      await scope.run((tx) => tx.select().from(actions).where(eq(actions.kind, "payment.make"))),
    ).toEqual([]);
  });

  it("starts a link's clock when its text is really sent, however late", async () => {
    const h = harness(database, { script: paymentScript() });
    const phone = newPhone();
    await h.text(phone, "hi");
    const dispatch = h.ambaron.outbox.dispatch.bind(h.ambaron.outbox);
    h.ambaron.outbox.dispatch = async () => {
      throw new Error("the process died");
    };
    await h.text(phone, "Pay the deposit at Halo Nails");
    h.ambaron.outbox.dispatch = dispatch;

    // Longer than a link lasts goes by before housekeeping can send the text.
    h.clock.advanceMinutes(45);
    await h.ambaron.housekeeping();
    const text = h.messaging.bodies().find((body) => body.includes("Approve here")) ?? "";
    expect(text).toContain("expires in 30 minutes");

    // What the text says is true: the link works now, and for 30 minutes from now.
    h.clock.advanceMinutes(29);
    const tapped = await h.ambaron.http.request(`/a/${h.lastApprovalToken()}`, { method: "POST" });
    expect(tapped.status).toBe(200);
  });

  it("does not send a text whose link belongs to a request that was replaced", async () => {
    const h = harness(database, { script: paymentScript() });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    // The first request's text is written down and never sent.
    const dispatch = h.ambaron.outbox.dispatch.bind(h.ambaron.outbox);
    h.ambaron.outbox.dispatch = async () => {
      throw new Error("the process died");
    };
    await h.text(phone, "Pay the deposit at Halo Nails");
    h.ambaron.outbox.dispatch = dispatch;

    // The buyer asks again, which replaces the first request, and gets a link for the new one.
    h.clock.advanceMinutes(1);
    await h.text(phone, "Pay the deposit at Halo Nails please");
    const links = () => h.messaging.bodies().filter((body) => body.includes("Approve here"));
    expect(links()).toHaveLength(1);

    // Housekeeping finds the first text still unsent. Its link is dead, so it is not sent.
    h.clock.advanceMinutes(3);
    await h.ambaron.housekeeping();
    expect(links()).toHaveLength(1);
    const payments = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "payment.make")).orderBy(actions.createdAt),
    );
    expect(payments.map((row) => row.status).sort()).toEqual(["awaiting_approval", "cancelled"]);
    expect(
      (await h.ambaron.http.request(`/a/${h.lastApprovalToken()}`, { method: "POST" })).status,
    ).toBe(200);
  });

  it("keeps a newer link alive when an older text for the same request is dropped", async () => {
    const h = harness(database, { script: paymentScript() });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    // Text A is written down and never sent.
    const dispatch = h.ambaron.outbox.dispatch.bind(h.ambaron.outbox);
    h.ambaron.outbox.dispatch = async () => {
      throw new Error("the process died");
    };
    const asked = await h.text(phone, "Pay the deposit at Halo Nails");
    if (asked.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.ambaron.outbox.dispatch = dispatch;

    // Seven hours later the same event is run again. It makes a fresh link, B, and sends it.
    h.clock.advanceMinutes(7 * 60);
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(events).set({ status: "received" }).where(eq(events.id, asked.eventId)),
    );
    await h.ambaron.runner.processEvent(asked.eventId);
    const linkB = h.lastApprovalToken();

    // Housekeeping then finds text A, far too old to send, and drops it.
    await h.ambaron.housekeeping();
    const [payment] = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "payment.make")),
    );
    expect(payment?.status).toBe("awaiting_approval");
    // Link B, which the buyer really has, still works.
    expect((await h.ambaron.http.request(`/a/${linkB}`, { method: "POST" })).status).toBe(200);
  });

  it("does not replace a request while the text with its link is on its way to the buyer", async () => {
    const h = harness(database, { script: paymentScript() });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    let secondRun: string | undefined;
    h.messaging.whileSending = async (message) => {
      if (!message.body.includes("Approve here") || secondRun) {
        return;
      }
      // While the provider is still sending the link, the buyer asks again and that run happens.
      const again = await h.ambaron.router.ingestExternal({
        type: "message.received",
        source: "test",
        externalId: `again-${phone}`,
        channel: "imessage",
        from: phone,
        body: "Pay the deposit at Halo Nails please",
      });
      if (again.status === "accepted") {
        secondRun = (await h.ambaron.runner.processEvent(again.eventId)).status;
      }
    };
    await h.text(phone, "Pay the deposit at Halo Nails");

    expect(secondRun).toBe("done");
    // One request, one link. The link that was in flight is the one the buyer can use.
    const payments = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "payment.make")),
    );
    expect(payments.map((row) => row.status)).toEqual(["awaiting_approval"]);
    expect(h.messaging.bodies().filter((body) => body.includes("Approve here"))).toHaveLength(1);
    expect(
      (await h.ambaron.http.request(`/a/${h.lastApprovalToken()}`, { method: "POST" })).status,
    ).toBe(200);
  });

  it("counts a link's time from when the provider took the text, if the provider was slow", async () => {
    const h = harness(database, { script: paymentScript() });
    const phone = newPhone();
    await h.text(phone, "hi");
    // The provider takes 31 minutes to accept the text.
    h.messaging.whileSending = async (message) => {
      if (message.body.includes("Approve here")) {
        h.clock.advanceMinutes(31);
      }
    };
    await h.text(phone, "Pay the deposit at Halo Nails");
    h.clock.advanceMinutes(29);
    const tapped = await h.ambaron.http.request(`/a/${h.lastApprovalToken()}`, { method: "POST" });
    expect(tapped.status).toBe(200);
  });

  it("treats a payee written in another case or spacing as the same payee", async () => {
    const h = harness(database, {
      script: paymentScript(4500, 1, (request) =>
        /please/.test(startedBy(request)) ? "halo   NAILS" : "Halo Nails",
      ),
    });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    await h.text(phone, "Pay the deposit at Halo Nails");
    h.clock.advanceMinutes(5);
    await h.text(phone, "Pay the deposit at Halo Nails please");
    const payments = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "payment.make")).orderBy(actions.createdAt),
    );
    // The second request replaced the first: they are one payee. Each is stored cleaned.
    expect(payments.map((row) => row.status)).toEqual(["cancelled", "awaiting_approval"]);
    expect(payments.map((row) => row.payload.payee)).toEqual(["Halo Nails", "halo NAILS"]);
  });

  it("keeps a request to another payee apart from one that is waiting", async () => {
    const h = harness(database, {
      script: paymentScript(4500, 1, (request) =>
        /please/.test(startedBy(request)) ? "Glow Bar" : "Halo Nails",
      ),
    });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    await h.text(phone, "Pay the deposit at Halo Nails");
    h.clock.advanceMinutes(5);
    await h.text(phone, "Pay the deposit at Glow Bar please");
    const payments = await scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "payment.make")).orderBy(actions.createdAt),
    );
    expect(payments.map((row) => row.status)).toEqual(["awaiting_approval", "awaiting_approval"]);
  });

  it("neither offers nor runs the payment tool while PAY_ON_BEHALF is off", async () => {
    const h = harness(database, { script: paymentScript(), settings: { PAY_ON_BEHALF: "off" } });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    await h.text(phone, "Pay the deposit at Halo Nails");
    const asked = h.model.requests.filter(asksToPay);
    expect(asked.length).toBeGreaterThan(0);
    for (const request of asked) {
      expect(request.tools.map((tool) => tool.name)).not.toContain("propose_payment");
    }
    // The model asked for it anyway, and executeTool refused it.
    expect(asked.flatMap(toolOutputs)).toContainEqual({
      ok: false,
      error: 'the tool "propose_payment" is not available in this run',
    });
    expect(
      await scope.run((tx) => tx.select().from(actions).where(eq(actions.kind, "payment.make"))),
    ).toEqual([]);
    expect(await scope.run((tx) => tx.select().from(approvals))).toEqual([]);
  });

  it("does not replace a request while a text with its link may still arrive", async () => {
    const h = harness(database, { script: paymentScript() });
    const phone = newPhone();
    await h.text(phone, "hi");
    const scope = await h.scopeFor(phone);
    // The text with the link times out at the provider. It may still be delivered.
    h.messaging.mode = "unknown";
    await h.text(phone, "Pay the deposit at Halo Nails");
    h.messaging.mode = "ok";
    const payments = () =>
      scope.run((tx) =>
        tx
          .select()
          .from(actions)
          .where(eq(actions.kind, "payment.make"))
          .orderBy(actions.createdAt),
      );
    const links = () => h.messaging.bodies().filter((body) => body.includes("Approve here"));

    // The buyer asks again a few minutes later. The buyer's first link may yet arrive, so it is kept.
    h.clock.advanceMinutes(5);
    await h.text(phone, "Pay the deposit at Halo Nails please");
    expect((await payments()).map((row) => row.status)).toEqual(["awaiting_approval"]);
    expect(links()).toHaveLength(0);

    // Once that link has run out, a new request takes its place and gets a link of its own.
    h.clock.advanceMinutes(31);
    await h.text(phone, "Pay the deposit at Halo Nails now");
    expect((await payments()).map((row) => row.status)).toEqual(["cancelled", "awaiting_approval"]);
    expect(links()).toHaveLength(1);
  });
});
