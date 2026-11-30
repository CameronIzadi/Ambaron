// A dealer's no, enforced by code for every buyer (docs/dealers.md, "A dealer's no"): the opt-out
// read from a reply's own first line, a complaint, a permanent and a temporary bounce, and a
// report that comes before its email's row or about a send whose outcome was unknown. Replies and
// reports come through the webhook as SES and SNS would deliver them, signed by the stand-in.
// Nothing reaches the network.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEALER_EMAIL_HELD } from "../src/actions/outbox.js";
import type { Database } from "../src/db/client.js";
import {
  dealerEmails,
  dealerOptins,
  dealerPendingReports,
  dealerSuppressionSources,
  dealerSuppressions,
  dealers,
} from "../src/db/schema/pass.js";
import { actions } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  addDealerNo,
  applyDeliveryReport,
  applyOptOutReply,
  applyPendingReports,
  logReply,
} from "../src/dealers/directory.js";
import { firstLineOf, isOptOutReply, OPT_OUT_LINES } from "../src/dealers/no.js";
import { recordDealerEmail } from "../src/dealers/outgoing.js";
import { reachOfDealer } from "../src/dealers/reach.js";
import { openThread } from "../src/dealers/threads.js";
import {
  DOMAIN,
  listApp,
  listedDealer,
  newBuyer,
  replyFromDealer,
  sendInThread,
  threadNow,
  threadWith,
  unique,
} from "./dealer-list-fixtures.js";
import { freshDatabase, refusal } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const YES = { mayContact: async () => true };

async function suppressionsOf(target: { address?: string; dealerId?: string }) {
  return systemRun(database.db, (tx) =>
    tx
      .select()
      .from(dealerSuppressions)
      .where(
        target.address
          ? eq(dealerSuppressions.address, target.address)
          : eq(dealerSuppressions.dealerId, target.dealerId ?? ""),
      ),
  );
}

async function dealerNow(id: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(dealers).where(eq(dealers.id, id)),
  );
  return row;
}

/** A stored outgoing email's row, by the action that sent it. */
async function sentEmail(actionId: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(dealerEmails).where(eq(dealerEmails.actionId, actionId)),
  );
  return row;
}

describe("the reply's own first line", () => {
  it("is the first line with words, trimmed, lower-cased and without trailing punctuation", () => {
    expect(firstLineOf("\n\n  STOP.  \nOn Monday Ambaron wrote:\n> Hello")).toBe("stop");
    expect(firstLineOf("Remove   Me!!\n")).toBe("remove me");
    expect(firstLineOf("> stop\nquoted only")).toBeUndefined();
    expect(firstLineOf("   \n\t\n")).toBeUndefined();
  });

  it("is a no only when it is one of the fixed lines, whole", () => {
    for (const line of OPT_OUT_LINES) {
      expect(isOptOutReply(`${line.toUpperCase()}.`), line).toBe(true);
    }
    for (const text of [
      "please stop by the showroom",
      "Stop by any time this week",
      "Don't stop: the price is $27,412",
      "Thanks!\nstop",
      "> STOP",
      "stopp",
    ]) {
      expect(isOptOutReply(text), text).toBe(false);
    }
  });
});

describe("a reply whose first line is a no", () => {
  it("suppresses the dealer and the sender for every buyer, closes every buyer's thread with it, and withdraws its agreement", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const dealer = await listedDealer(h, { address: null });
    const sender = `${unique("sales")}@stop.example`;
    await logReply(database.db, {
      dealerId: dealer.id,
      address: sender,
      name: "Pat Example",
      role: "Internet Sales Director",
      at: new Date(),
      words: "yes",
    });
    const first = await newBuyer(h);
    const second = await newBuyer(h);
    const a = await threadWith(h, first.scope, dealer, sender);
    const b = await threadWith(h, second.scope, dealer, sender);
    const response = await replyFromDealer(
      h,
      fake,
      a,
      "STOP.\n\nOn Monday Ambaron wrote:\n> Hello",
      `Pat <${sender}>`,
    );
    expect(response.status).toBe(200);
    expect((await suppressionsOf({ address: sender })).map((row) => row.reason)).toEqual([
      "opt_out",
    ]);
    expect((await suppressionsOf({ dealerId: dealer.id })).map((row) => row.reason)).toEqual([
      "opt_out",
    ]);
    // Both buyers' threads are closed with the reason, and the one it came in is marked with it.
    expect(await threadNow(h, a.id)).toMatchObject({
      status: "closed",
      closeReason: "opt_out",
      reply: "opt_out",
    });
    expect(await threadNow(h, b.id)).toMatchObject({ status: "closed", closeReason: "opt_out" });
    expect((await threadNow(h, b.id))?.reply).toBeNull();
    expect(await dealerNow(dealer.id)).toMatchObject({ agreedAddress: null });
    const [optin] = await systemRun(database.db, (tx) =>
      tx.select().from(dealerOptins).where(eq(dealerOptins.dealerId, dealer.id)),
    );
    expect(optin).toMatchObject({ status: "withdrawn", withdrawnReason: "opt_out" });
    // The no is the second buyer's too: no new thread, and the dealer is suppressed for them.
    const fresh = await dealerNow(dealer.id);
    expect(fresh && (await second.scope.run((tx) => reachOfDealer(tx, fresh)))).toEqual({
      kind: "suppressed",
    });
    expect(
      await refusal(
        second.scope.run((tx) =>
          openThread(tx, {
            customerId: second.scope.customerId,
            counterparty: "dealer",
            theirAddress: sender,
            domain: DOMAIN,
          }),
        ),
      ),
    ).toContain("asked not to be contacted");
    // What it was read from is kept with the buyer's email, where no run may read it.
    const [source] = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(dealerSuppressionSources)
        .innerJoin(
          dealerSuppressions,
          eq(dealerSuppressions.id, dealerSuppressionSources.suppressionId),
        )
        .where(eq(dealerSuppressions.dealerId, dealer.id)),
    );
    expect(source?.dealer_suppression_sources.customerId).toBe(first.scope.customerId);
    expect(source?.dealer_suppression_sources.emailId).toBeTruthy();
    // The buyers are told nothing.
    expect(h.messaging.sent.filter((text) => /stop|dealer/i.test(JSON.stringify(text)))).toEqual(
      [],
    );
  });

  it("stops the thread's own address too when a colleague says no from another one", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const theirs = `${unique("sales")}@colleague.example`;
    const colleague = `${unique("pat")}@colleague.example`;
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, null, theirs);
    await replyFromDealer(h, fake, thread, "Remove me", colleague);
    expect(await suppressionsOf({ address: colleague })).toHaveLength(1);
    expect(await suppressionsOf({ address: theirs })).toHaveLength(1);
    expect(await threadNow(h, thread.id)).toMatchObject({
      status: "closed",
      closeReason: "opt_out",
      reply: "opt_out",
    });
  });

  it("changes nothing when the first line is an ordinary sentence", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const dealer = await listedDealer(h, { address: null });
    const sender = `${unique("sales")}@showroom.example`;
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, sender);
    await replyFromDealer(h, fake, thread, "Please stop by the showroom on Saturday.\nPat", sender);
    expect(await suppressionsOf({ address: sender })).toEqual([]);
    expect(await suppressionsOf({ dealerId: dealer.id })).toEqual([]);
    expect(await threadNow(h, thread.id)).toMatchObject({ status: "open", reply: null });
  });

  it("is safe to read again for the same event, and adds nothing the second time", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const dealer = await listedDealer(h, { address: null });
    const sender = `${unique("sales")}@again.example`;
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, sender);
    await replyFromDealer(h, fake, thread, "unsubscribe", sender);
    const [email] = await systemRun(database.db, (tx) =>
      tx.select().from(dealerEmails).where(eq(dealerEmails.threadId, thread.id)),
    );
    expect(
      await applyOptOutReply(database.db, {
        customerId: buyer.scope.customerId,
        eventId: email?.eventId ?? "",
      }),
    ).toBe(true);
    expect(await suppressionsOf({ address: sender })).toHaveLength(1);
  });

  it("holds an email approved before the no, unsent, at the claim", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const dealer = await listedDealer(h, { address: null });
    const sender = `${unique("sales")}@held.example`;
    const buyer = await newBuyer(h);
    const other = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, sender);
    const theirs = await threadWith(h, other.scope, dealer, sender);
    // An email of the other buyer's, approved and not yet sent.
    const recorded = await other.scope.run((tx) =>
      recordDealerEmail(
        tx,
        { outbox: h.ambaron.outbox, channelOn: true, outreach: YES },
        {
          customerId: other.scope.customerId,
          idempotencyKey: unique("key-").padEnd(40, "0").slice(0, 40),
          threadId: theirs.id,
          subject: "Out-the-door price request",
          text: "Hello",
        },
      ),
    );
    if (recorded.status !== "recorded") {
      throw new Error("the email should be recorded");
    }
    await replyFromDealer(h, fake, thread, "STOP", sender);
    const before = fake.sent.length;
    expect(await h.ambaron.outbox.dispatch(other.scope, recorded.action.id)).toMatchObject({
      status: "failed",
    });
    const [row] = await other.scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.id, recorded.action.id)),
    );
    // Its thread was closed by the no, which holds it first; the no holds it too.
    expect([DEALER_EMAIL_HELD.closed, DEALER_EMAIL_HELD.suppressed]).toContain(row?.error);
    expect(fake.sent.length).toBe(before);
  });

  it("adds a suppression and nothing else when a dealer's run records a no in its own words", async () => {
    const { h } = listApp(database);
    const dealer = await listedDealer(h);
    await addDealerNo(database.db, {
      dealerId: dealer.id,
      address: "  Sales@Own-Words.example ",
      reason: "opt_out",
      source: { note: "asked in its own words" },
    });
    expect(await suppressionsOf({ dealerId: dealer.id })).toHaveLength(1);
    expect(await suppressionsOf({ address: "sales@own-words.example" })).toHaveLength(1);
    // Again changes nothing.
    await addDealerNo(database.db, { dealerId: dealer.id, reason: "manual", source: {} });
    expect((await suppressionsOf({ dealerId: dealer.id })).map((row) => row.reason)).toEqual([
      "opt_out",
    ]);
  });
});

describe("a complaint or a bounce", () => {
  async function sentThread(over: { reading?: boolean } = {}) {
    const { h, fake } = listApp(database, {}, YES);
    const address = `${unique("sales")}@reported.example`;
    const dealer = await listedDealer(h, { address: over.reading === false ? null : address });
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, address);
    const sent = await sendInThread(h, buyer.scope, thread.id);
    expect(sent.status).toBe("sent");
    const ref = fake.sent.at(-1)?.result.providerRef ?? "";
    return { h, fake, dealer, buyer, thread, address, ref, actionId: sent.actionId ?? "" };
  }

  function post(h: ReturnType<typeof listApp>["h"], body: string) {
    return h.ambaron.http.request("/webhooks/dealer-email", {
      method: "POST",
      body,
      headers: { "content-type": "text/plain; charset=UTF-8" },
    });
  }

  it("suppresses the address and its dealer for a complaint, and closes the thread with the reason", async () => {
    const s = await sentThread();
    const response = await post(s.h, s.fake.report(s.ref, "Complaint", { at: s.h.clock.now() }));
    expect(response.status).toBe(200);
    expect((await sentEmail(s.actionId))?.delivery).toBe("complained");
    expect((await suppressionsOf({ address: s.address })).map((row) => row.reason)).toEqual([
      "complaint",
    ]);
    expect((await suppressionsOf({ dealerId: s.dealer.id })).map((row) => row.reason)).toEqual([
      "complaint",
    ]);
    expect(await threadNow(s.h, s.thread.id)).toMatchObject({
      status: "closed",
      closeReason: "complaint",
    });
  });

  it("suppresses the address only for a permanent bounce, and clears it as the dealer's published address", async () => {
    const s = await sentThread();
    expect((await dealerNow(s.dealer.id))?.publishedAddress).toBe(s.address);
    await post(s.h, s.fake.report(s.ref, "Bounce", { at: s.h.clock.now() }));
    expect((await sentEmail(s.actionId))?.delivery).toBe("bounced");
    expect((await suppressionsOf({ address: s.address })).map((row) => row.reason)).toEqual([
      "bounce",
    ]);
    expect(await suppressionsOf({ dealerId: s.dealer.id })).toEqual([]);
    expect((await dealerNow(s.dealer.id))?.publishedAddress).toBeNull();
    expect(await threadNow(s.h, s.thread.id)).toMatchObject({
      status: "closed",
      closeReason: "bounce",
    });
  });

  it("changes nothing for a temporary bounce", async () => {
    const s = await sentThread();
    await post(
      s.h,
      s.fake.report(s.ref, "Bounce", { bounceType: "Transient", at: s.h.clock.now() }),
    );
    expect((await sentEmail(s.actionId))?.delivery).toBeNull();
    expect(await suppressionsOf({ address: s.address })).toEqual([]);
    expect(await threadNow(s.h, s.thread.id)).toMatchObject({ status: "open" });
  });

  it("is held when it comes before its email's row, and applied when the row is stored", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const address = `${unique("sales")}@early.example`;
    const dealer = await listedDealer(h, { address: null });
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, address);
    const ref = `stand-in-${unique("early")}`;
    expect(
      await applyDeliveryReport(database.db, fake.name, {
        providerRef: ref,
        kind: "complaint",
        permanent: false,
      }),
    ).toBe("held");
    const [held] = await systemRun(database.db, (tx) =>
      tx.select().from(dealerPendingReports).where(eq(dealerPendingReports.providerRef, ref)),
    );
    expect(held).toMatchObject({ kind: "complaint", appliedAt: null });
    // The send reports that very reference; storing its row applies the report at once.
    fake.nextRefs.push(ref);
    const sent = await sendInThread(h, buyer.scope, thread.id);
    expect(sent.status).toBe("sent");
    expect((await sentEmail(sent.actionId ?? ""))?.delivery).toBe("complained");
    expect(await suppressionsOf({ address })).toHaveLength(1);
    expect(await threadNow(h, thread.id)).toMatchObject({ closeReason: "complaint" });
  });

  it("is applied by housekeeping when the step after the send could not apply it", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const address = `${unique("sales")}@later.example`;
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, null, address);
    const ref = `stand-in-${unique("later")}`;
    await applyDeliveryReport(database.db, fake.name, {
      providerRef: ref,
      kind: "bounce",
      permanent: true,
    });
    // The row appears as if the step after the send never ran.
    const [action] = await buyer.scope.run((tx) =>
      tx
        .insert(actions)
        .values({
          customerId: buyer.scope.customerId,
          kind: "email.send",
          idempotencyKey: unique("k").padEnd(40, "0").slice(0, 40),
          payload: { threadId: thread.id, subject: "x", text: "x" },
          status: "approved",
          policyReason: "for a test",
        })
        .returning({ id: actions.id }),
    );
    await buyer.scope.run((tx) =>
      tx.insert(dealerEmails).values({
        customerId: buyer.scope.customerId,
        threadId: thread.id,
        direction: "out",
        fromAddress: thread.ourAddress,
        toAddress: address,
        subject: "x",
        text: "x",
        providerRef: `${fake.name}:${ref}`,
        actionId: action?.id ?? "",
      }),
    );
    expect((await applyPendingReports(database.db)).applied).toBeGreaterThanOrEqual(1);
    expect((await sentEmail(action?.id ?? ""))?.delivery).toBe("bounced");
    expect(await suppressionsOf({ address })).toHaveLength(1);
  });

  it("is matched by its address when it is about a send whose outcome was unknown", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const address = `${unique("sales")}@unknown.example`;
    const dealer = await listedDealer(h, { address: null });
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, address);
    fake.mode = "unknown";
    const sent = await sendInThread(h, buyer.scope, thread.id);
    expect(sent.status).toBe("unknown");
    fake.mode = "ok";
    const response = await h.ambaron.http.request("/webhooks/dealer-email", {
      method: "POST",
      body: fake.report(`stand-in-${unique("never-learned")}`, "Complaint", {
        at: h.clock.now(),
        recipients: [address.toUpperCase()],
      }),
      headers: { "content-type": "text/plain; charset=UTF-8" },
    });
    expect(response.status).toBe(200);
    expect((await suppressionsOf({ address })).map((row) => row.reason)).toEqual(["complaint"]);
    expect((await suppressionsOf({ dealerId: dealer.id })).map((row) => row.reason)).toEqual([
      "complaint",
    ]);
    expect(await threadNow(h, thread.id)).toMatchObject({ closeReason: "complaint" });
  });

  it("matches nothing, and is dropped once its time is up, when nothing it names is ours", async () => {
    const { fake } = listApp(database);
    const ref = `stand-in-${unique("stray")}`;
    expect(
      await applyDeliveryReport(database.db, fake.name, {
        providerRef: ref,
        kind: "bounce",
        permanent: true,
        recipients: ["nobody@stray.example"],
      }),
    ).toBe("held");
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerPendingReports)
        .set({
          receivedAt: sql`now() - interval '8 days'`,
          expiresAt: sql`now() - interval '1 day'`,
        })
        .where(eq(dealerPendingReports.providerRef, ref)),
    );
    await applyPendingReports(database.db);
    expect(
      await systemRun(database.db, (tx) =>
        tx.select().from(dealerPendingReports).where(eq(dealerPendingReports.providerRef, ref)),
      ),
    ).toEqual([]);
    expect(await suppressionsOf({ address: "nobody@stray.example" })).toEqual([]);
  });
});
