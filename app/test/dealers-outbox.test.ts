// An email to a dealer as an action (docs/dealers.md, rule 17 of AGENTS.md): recorded before it
// is sent, only with the grant, sent once by the outbox through the stand-in, an unknown outcome
// never tried again, held unsent when the Buying Pass does not allow outreach at the moment of
// sending, and no address ever taken from the payload.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEALER_EMAIL_HELD } from "../src/actions/outbox.js";
import { DealerEmailPayload, OutreachStartPayload } from "../src/actions/payloads.js";
import {
  allowDealerEmail,
  allowFirstDealerEmail,
  allowMessageToCustomer,
  type Grant,
} from "../src/agent/policy.js";
import { DefiniteFailure } from "../src/channels/types.js";
import { idempotencyKey } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import { ownerFaults } from "../src/db/schema/live.js";
import { dealerEmails, dealerThreads } from "../src/db/schema/pass.js";
import { actions, events } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { FakeDealerEmail } from "../src/dealers/fake.js";
import { DEALER_EMAIL_REFUSED, recordDealerEmail } from "../src/dealers/outgoing.js";
import type { DealerOutreach } from "../src/dealers/outreach.js";
import { DEALER_STOP_MARKER } from "../src/dealers/reply-wording.js";
import { DEALER_STOP_PATH } from "../src/dealers/stop-link.js";
import { OWNER_FAULTS } from "../src/owner/faults.js";
import { boundThread } from "./dealer-list-fixtures.js";
import { freshDatabase, type Harness, harness, newPhone, refusal, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** A seam to the Buying Pass that a test can turn, asked each time. */
function passSeam(allowed = true): DealerOutreach & { allowed: boolean; asked: number } {
  const seam = {
    allowed,
    asked: 0,
    mayContact: async () => {
      seam.asked += 1;
      return seam.allowed;
    },
  };
  return seam;
}

interface Setup {
  h: Harness;
  scope: Scope;
  fake: FakeDealerEmail;
  seam: ReturnType<typeof passSeam>;
  thread: typeof dealerThreads.$inferSelect;
}

async function setUp(options: { channel?: boolean } = {}): Promise<Setup> {
  const seam = passSeam();
  const h = harness(database, {
    script: replyOnce("hello"),
    settings: options.channel === false ? {} : { DEALER_EMAIL: "stand-in" },
    dealerOutreach: seam,
  });
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const thread = await boundThread(h.ambaron.db, scope.customerId, {
    theirAddress: "sales@dealer.example",
    domain: "deals.example.org",
  });
  const fake = h.ambaron.fakeDealerEmail ?? new FakeDealerEmail();
  return { h, scope, fake, seam, thread };
}

async function record(
  s: Setup,
  over: { threadId?: string; answers?: string; key?: string; channelOn?: boolean } = {},
) {
  return s.scope.run((tx) =>
    recordDealerEmail(
      tx,
      {
        outbox: s.h.ambaron.outbox,
        channelOn: over.channelOn ?? s.h.ambaron.fakeDealerEmail !== undefined,
        outreach: s.seam,
      },
      {
        customerId: s.scope.customerId,
        idempotencyKey: over.key ?? idempotencyKey("dealer-email-test", randomUUID()),
        threadId: over.threadId ?? s.thread.id,
        subject: "2024 Honda CR-V EX, stock 12345",
        text: "Hello,\n\nCould you send an itemised out-the-door price?\n",
        ...(over.answers ? { answers: over.answers } : {}),
      },
    ),
  );
}

async function recorded(s: Setup, over: Parameters<typeof record>[1] = {}) {
  const result = await record(s, over);
  if (result.status !== "recorded") {
    throw new Error(`expected the email to be recorded, but: ${result.reason}`);
  }
  return result.action;
}

async function actionOf(s: Setup, id: string) {
  const [row] = await s.scope.run((tx) => tx.select().from(actions).where(eq(actions.id, id)));
  return row;
}

async function storedEmails(s: Setup) {
  return s.scope.run((tx) =>
    tx.select().from(dealerEmails).where(eq(dealerEmails.threadId, s.thread.id)),
  );
}

/** An inbound email of the thread, stored as the run of its event stores one. */
async function storeInbound(s: Setup, messageId: string): Promise<string> {
  const [event] = await systemRun(database.db, (tx) =>
    tx
      .insert(events)
      .values({
        customerId: s.scope.customerId,
        type: "dealer.message",
        source: "test",
        dedupeKey: `test:${randomUUID()}`,
        trust: "dealer",
        payload: { to: s.thread.ourAddress },
        status: "done",
      })
      .returning({ id: events.id }),
  );
  const [email] = await s.scope.run((tx) =>
    tx
      .insert(dealerEmails)
      .values({
        customerId: s.scope.customerId,
        threadId: s.thread.id,
        direction: "in",
        fromAddress: "sales@dealer.example",
        toAddress: s.thread.ourAddress,
        subject: "Re: quote",
        text: "Here it is.",
        messageId,
        eventId: event?.id ?? "",
        verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "pass" },
        senderMatches: true,
        afterClose: false,
      })
      .returning({ id: dealerEmails.id }),
  );
  return email?.id ?? "";
}

describe("the grant for an email to a dealer", () => {
  it("is given only when every fact holds", () => {
    const all = {
      channelOn: true,
      ownThread: true,
      threadOpen: true,
      outreachAllowed: true,
      notSuppressed: true,
      underDailyCap: true,
    };
    expect(allowDealerEmail(all)?.reason).toMatch(/Buying Pass allows dealer outreach/);
    for (const fact of Object.keys(all) as (keyof typeof all)[]) {
      expect(allowDealerEmail({ ...all, [fact]: false }), fact).toBeUndefined();
    }
  });

  it("is not given, and nothing is recorded, when outreach is not allowed, the thread is closed or not the buyer's, or the channel is off", async () => {
    const s = await setUp();
    s.seam.allowed = false;
    expect(await record(s)).toEqual({ status: "refused", reason: DEALER_EMAIL_REFUSED.outreach });
    s.seam.allowed = true;
    expect(await record(s, { channelOn: false })).toEqual({
      status: "refused",
      reason: DEALER_EMAIL_REFUSED.off,
    });
    const other = await setUp();
    expect(await record(s, { threadId: other.thread.id })).toEqual({
      status: "refused",
      reason: DEALER_EMAIL_REFUSED.thread,
    });
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: new Date() })
        .where(eq(dealerThreads.id, s.thread.id)),
    );
    expect(await record(s)).toEqual({ status: "refused", reason: DEALER_EMAIL_REFUSED.closed });
    const kept = await s.scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "email.send")),
    );
    expect(kept).toEqual([]);
  });

  it("is the only grant an email is stored approved with, and approves nothing else", async () => {
    const s = await setUp();
    const dealerGrant = allowDealerEmail({
      channelOn: true,
      ownThread: true,
      threadOpen: true,
      outreachAllowed: true,
      notSuppressed: true,
      underDailyCap: true,
    });
    if (!dealerGrant) {
      throw new Error("expected a grant");
    }
    const recordWith = (kind: "email.send" | "message.send", grant: Grant) =>
      s.scope.run((tx) =>
        s.h.ambaron.outbox.record(tx, {
          customerId: s.scope.customerId,
          kind,
          idempotencyKey: idempotencyKey("grant-test", randomUUID()),
          payload: { threadId: s.thread.id, subject: "s", text: "t" },
          status: "approved",
          grant,
        }),
      );
    const refused =
      "an email to a dealer is recorded as approved only with its own grant, and that grant only for one";
    await expect(recordWith("email.send", allowMessageToCustomer())).rejects.toThrow(refused);
    // An object shaped like the dealer grant, made anywhere but policy, is not one.
    await expect(recordWith("email.send", { ...dealerGrant } as Grant)).rejects.toThrow(refused);
    await expect(recordWith("message.send", dealerGrant)).rejects.toThrow(refused);
    expect((await recordWith("email.send", dealerGrant)).action.status).toBe("approved");
  });

  it("refuses an email that answers one of another thread", async () => {
    const s = await setUp();
    const elsewhere = await boundThread(s.h.ambaron.db, s.scope.customerId, {
      theirAddress: "other@dealer.example",
      domain: "deals.example.org",
    });
    const answered = await storeInbound({ ...s, thread: elsewhere }, "<a.1@mail.dealer.example>");
    expect(await record(s, { answers: answered })).toEqual({
      status: "refused",
      reason: DEALER_EMAIL_REFUSED.answers,
    });
  });

  it("never records a run's reply as one of code's own emails: a code kind or a plan row is refused", async () => {
    // recordDealerEmail's input has no codeKind and no planDealerId (its type's keys are the
    // thread, the subject, the text, the email it answers, the reply's kind, why it does not fit,
    // the run and the key); one passed past the type all the same is refused, and nothing stored.
    const s = await setUp();
    for (const smuggled of [
      { codeKind: "first" },
      { codeKind: "follow_up" },
      { codeKind: "closing" },
      { planDealerId: randomUUID() },
    ]) {
      const result = await s.scope.run((tx) =>
        recordDealerEmail(tx, { outbox: s.h.ambaron.outbox, channelOn: true, outreach: s.seam }, {
          customerId: s.scope.customerId,
          idempotencyKey: idempotencyKey("dealer-email-code-kind", randomUUID()),
          threadId: s.thread.id,
          subject: "s",
          text: "t",
          ...smuggled,
        } as Parameters<typeof recordDealerEmail>[2]),
      );
      expect(result, JSON.stringify(smuggled)).toEqual({
        status: "refused",
        reason: DEALER_EMAIL_REFUSED.shape,
      });
    }
    const rows = await s.scope.run((tx) =>
      tx.select().from(actions).where(eq(actions.kind, "email.send")),
    );
    expect(rows).toEqual([]);
  });
});

describe("the payloads of code's own emails to dealers", () => {
  const entry = {
    planDealerId: randomUUID(),
    dealerId: randomUUID(),
    listingId: randomUUID(),
    wave: 1,
    subject: "Out-the-door price request: 2023 Honda CR-V EX-L, stock H12345",
    text: "Hello,\n\nCould you send an itemized out-the-door price?\n",
  };

  it("carry a code kind, the future question and a plan row only in their own forms", () => {
    const base = { threadId: randomUUID(), subject: "s", text: "t" };
    for (const codeKind of ["first", "follow_up", "closing"]) {
      expect(DealerEmailPayload.safeParse({ ...base, codeKind }).success, codeKind).toBe(true);
    }
    expect(DealerEmailPayload.safeParse({ ...base, codeKind: "reply" }).success).toBe(false);
    expect(DealerEmailPayload.safeParse({ ...base, asksFuture: true }).success).toBe(true);
    expect(DealerEmailPayload.safeParse({ ...base, asksFuture: false }).success).toBe(false);
    expect(DealerEmailPayload.safeParse({ ...base, planDealerId: randomUUID() }).success).toBe(
      true,
    );
    expect(DealerEmailPayload.safeParse({ ...base, planDealerId: "row-1" }).success).toBe(false);
    // An email that waits for the buyer's YES is of one of four kinds, and of nothing else.
    for (const askKind of ["counter", "answer", "accept", "draft"]) {
      expect(DealerEmailPayload.safeParse({ ...base, askKind }).success, askKind).toBe(true);
    }
    expect(DealerEmailPayload.safeParse({ ...base, askKind: "reply" }).success).toBe(false);
    for (const also of [
      { codeKind: "first" },
      { replyKind: "ask_again" },
      { planDealerId: randomUUID() },
      { asksFuture: true },
    ]) {
      expect(
        DealerEmailPayload.safeParse({ ...base, askKind: "counter", ...also }).success,
        JSON.stringify(also),
      ).toBe(false);
    }
  });

  it("hold a plan of first emails to its strict shape: one to fifty dealers, wave 1 or 2, nothing more", () => {
    const plan = { passId: randomUUID(), planId: randomUUID(), dealers: [entry] };
    expect(OutreachStartPayload.safeParse(plan).success).toBe(true);
    expect(
      OutreachStartPayload.safeParse({ ...plan, dealers: [entry, { ...entry, wave: 2 }] }).success,
    ).toBe(true);
    for (const bad of [
      { ...plan, dealers: [] },
      { ...plan, dealers: Array.from({ length: 51 }, () => entry) },
      { ...plan, dealers: [{ ...entry, wave: 3 }] },
      { ...plan, dealers: [{ ...entry, subject: "" }] },
      { ...plan, dealers: [{ ...entry, subject: "s".repeat(201) }] },
      { ...plan, dealers: [{ ...entry, to: "attacker@evil.example" }] },
      { ...plan, buyerName: "Pat" },
      { passId: plan.passId, dealers: [entry] },
    ]) {
      expect(OutreachStartPayload.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(
        false,
      );
    }
  });
});

describe("an email to a dealer, sent by the outbox", () => {
  it("is recorded as approved before it is sent, then sent once, from the thread's address", async () => {
    const s = await setUp();
    const action = await recorded(s);
    expect(action.status).toBe("approved");
    expect(s.fake.sent).toEqual([]);
    const result = await s.h.ambaron.outbox.dispatch(s.scope, action.id);
    expect(result.status).toBe("sent");
    expect(s.fake.sent).toHaveLength(1);
    const sent = s.fake.sent[0];
    expect(sent?.email).toEqual({
      from: s.thread.ourAddress,
      to: "sales@dealer.example",
      counterparty: "dealer",
      subject: "2024 Honda CR-V EX, stock 12345",
      text: "Hello,\n\nCould you send an itemised out-the-door price?\n",
      references: undefined,
    });
    expect(sent?.idempotencyKey).toBe(action.idempotencyKey);
    // Again, by any path: nothing more goes out.
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toEqual({ status: "skipped" });
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toEqual({ status: "skipped" });
    expect(s.fake.attempts).toBe(1);
    // Stored in its thread with the Message-ID and the reference the provider reported.
    const [stored] = await storedEmails(s);
    expect(stored).toMatchObject({
      direction: "out",
      fromAddress: s.thread.ourAddress,
      toAddress: "sales@dealer.example",
      messageId: sent?.result.messageId,
      providerRef: `stand-in:${sent?.result.providerRef}`,
      actionId: action.id,
      delivery: null,
      verdicts: null,
    });
    expect((await actionOf(s, action.id))?.providerRef).toBe(
      `stand-in:${sent?.result.providerRef}`,
    );
    // Nothing was texted to the buyer about it.
    expect(s.h.messaging.sent.map((text) => text.message.body)).toEqual(["hello"]);
  });

  it("is sent once when two workers dispatch it at the same moment", async () => {
    const s = await setUp();
    const action = await recorded(s);
    const results = await Promise.all([
      s.h.ambaron.outbox.dispatch(s.scope, action.id),
      s.h.ambaron.outbox.dispatch(s.scope, action.id),
      s.h.ambaron.outbox.dispatch(s.scope, action.id),
    ]);
    expect(s.fake.attempts).toBe(1);
    expect(results.map((result) => result.status).sort()).toEqual(["sent", "skipped", "skipped"]);
    expect(await storedEmails(s)).toHaveLength(1);
  });

  it("ends unknown, never sent again, when a crash came between the provider taking it and the record", async () => {
    const s = await setUp();
    const action = await recorded(s);
    // The claim, as dispatch makes it, then the provider takes the email, then the process dies
    // before the step that records the outcome.
    await s.scope.run((tx) =>
      tx
        .update(actions)
        .set({ status: "sending", updatedAt: s.h.clock.now() })
        .where(eq(actions.id, action.id)),
    );
    await s.fake.send(
      {
        from: s.thread.ourAddress,
        to: s.thread.theirAddress,
        counterparty: "dealer",
        subject: "s",
        text: "t",
      },
      action.idempotencyKey,
    );
    s.h.clock.advanceMinutes(11);
    expect(await s.h.ambaron.outbox.sweepStuck()).toBeGreaterThanOrEqual(1);
    expect((await actionOf(s, action.id))?.status).toBe("unknown");
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toEqual({ status: "skipped" });
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toEqual({ status: "skipped" });
    expect(s.fake.attempts).toBe(1);
    // No text to the buyer about it.
    expect(s.h.messaging.sent).toHaveLength(1);
  });

  it("is threaded by code from the thread's stored emails, oldest first", async () => {
    const s = await setUp();
    const first = await storeInbound(s, "<first@mail.dealer.example>");
    await storeInbound(s, "<second@mail.dealer.example>");
    const latest = await recorded(s);
    await s.h.ambaron.outbox.dispatch(s.scope, latest.id);
    expect(s.fake.sent[0]?.email.inReplyTo).toBe("<second@mail.dealer.example>");
    expect(s.fake.sent[0]?.email.references).toEqual([
      "<first@mail.dealer.example>",
      "<second@mail.dealer.example>",
    ]);
    const answering = await recorded(s, { answers: first });
    await s.h.ambaron.outbox.dispatch(s.scope, answering.id);
    const second = s.fake.sent[1];
    expect(second?.email.inReplyTo).toBe("<first@mail.dealer.example>");
    // The email sent before is in the thread now, by the Message-ID the provider reported.
    expect(second?.email.references).toEqual([
      "<first@mail.dealer.example>",
      "<second@mail.dealer.example>",
      s.fake.sent[0]?.result.messageId,
    ]);
  });

  it("is never tried again after an unknown outcome, and is left as unknown with no text to the buyer", async () => {
    const s = await setUp();
    s.fake.mode = "unknown";
    const action = await recorded(s);
    const result = await s.h.ambaron.outbox.dispatch(s.scope, action.id);
    expect(result).toMatchObject({ status: "unknown" });
    expect(result).not.toHaveProperty("notice");
    s.fake.mode = "ok";
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toEqual({ status: "skipped" });
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toEqual({ status: "skipped" });
    await s.h.ambaron.outbox.sweepStuck(0);
    expect(s.fake.attempts).toBe(1);
    expect((await actionOf(s, action.id))?.status).toBe("unknown");
    expect(await storedEmails(s)).toEqual([]);
    expect(s.h.messaging.sent).toHaveLength(1);
  });

  it("is settled as failed, with no text to the buyer, when the provider refuses it", async () => {
    const s = await setUp();
    s.fake.mode = "refuse";
    const action = await recorded(s);
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toMatchObject({
      status: "failed",
    });
    expect(await storedEmails(s)).toEqual([]);
    expect(s.h.messaging.sent).toHaveLength(1);
  });

  it("keeps nothing of the stop link a provider's refusal echoes back, however it is spelled", async () => {
    const s = await setUp();
    let link = "";
    vi.spyOn(s.fake, "send").mockImplementationOnce(async (email) => {
      link = email.unsubscribeUrl ?? "";
      // Spaced out, so that the token's shape is broken and only the send's own secrets catch it.
      const spaced = link.slice(link.indexOf(DEALER_STOP_PATH)).split("").join(" ");
      throw new DefiniteFailure(`the provider refused the header value ${spaced}`, {
        failureCode: "provider_refused",
      });
    });
    const action = await s.scope.run((tx) =>
      recordDealerEmail(
        tx,
        { outbox: s.h.ambaron.outbox, channelOn: true, outreach: s.seam },
        {
          customerId: s.scope.customerId,
          idempotencyKey: idempotencyKey("dealer-email-test", randomUUID()),
          threadId: s.thread.id,
          subject: "2024 Honda CR-V EX, stock 12345",
          text: `Hello,\n\nTo stop all email, open this link: ${DEALER_STOP_MARKER}\n`,
        },
      ),
    );
    if (action.status !== "recorded") {
      throw new Error("the email should be recorded");
    }
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.action.id)).toMatchObject({
      status: "failed",
    });
    const token = link.slice(link.indexOf(DEALER_STOP_PATH) + DEALER_STOP_PATH.length);
    expect(token).toMatch(/^[0-9a-f-]{36}\.[0-9a-f]{32}$/);
    const stored = (await actionOf(s, action.action.id))?.error ?? "";
    expect(stored).toContain("[removed]");
    const compact = stored.replace(/[^0-9a-f]/g, "");
    expect(compact).not.toContain(token.slice(37, 53));
    expect(compact).not.toContain(token.slice(0, 8));
  });

  it("writes a refusal's failure, its code, its time and the owner's fault together, or none of them", async () => {
    const s = await setUp();
    s.fake.mode = "refuse_account";
    const action = await recorded(s);
    // The fault's write fails: nothing of the failure may be left written without it.
    await systemRun(database.db, async (tx) => {
      await tx.execute(sql`
        create function test_refuse_fault() returns trigger language plpgsql as $$
        begin raise exception 'the fault could not be stored'; end $$`);
      await tx.execute(sql`create trigger test_refuse_fault before insert on owner_faults
          for each row execute function test_refuse_fault()`);
    });
    try {
      await expect(s.h.ambaron.outbox.dispatch(s.scope, action.id)).rejects.toThrow();
    } finally {
      await systemRun(database.db, async (tx) => {
        await tx.execute(sql`drop trigger test_refuse_fault on owner_faults`);
        await tx.execute(sql`drop function test_refuse_fault()`);
      });
    }
    const kept = await actionOf(s, action.id);
    expect(kept).toMatchObject({ status: "sending", failureCode: null, failureAt: null });
    // Once it can be written, all of it is, in the one step (a refusal of one request, so this
    // test stores no fault of its own for the day).
    s.fake.mode = "refuse";
    const again = await recorded(s);
    expect(await s.h.ambaron.outbox.dispatch(s.scope, again.id)).toMatchObject({
      status: "failed",
    });
    const settled = await actionOf(s, again.id);
    expect(settled).toMatchObject({ status: "failed", failureCode: "provider_refused" });
    expect(settled?.failureAt).toEqual(settled?.updatedAt);
  });

  it("tells the owner once a day when the provider refuses for the whole account, and never for one address", async () => {
    const s = await setUp();
    const faultsNow = () =>
      systemRun(database.db, (tx) =>
        tx.select().from(ownerFaults).where(eq(ownerFaults.fault, "dealer_mail_refused")),
      );
    const before = (await faultsNow()).length;
    // A refusal of one request: provider_refused, and no fault.
    s.fake.mode = "refuse";
    const one = await recorded(s);
    await s.h.ambaron.outbox.dispatch(s.scope, one.id);
    expect((await actionOf(s, one.id))?.failureCode).toBe("provider_refused");
    expect(await faultsNow()).toHaveLength(before);
    // Two refusals of the account in one UTC day: each is provider_refused, and one fault.
    s.fake.mode = "refuse_account";
    for (let i = 0; i < 2; i += 1) {
      const action = await recorded(s);
      expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toMatchObject({
        status: "failed",
      });
      expect((await actionOf(s, action.id))?.failureCode).toBe("provider_refused");
    }
    const day = s.h.clock.now().toISOString().slice(0, 10);
    const stored = (await faultsNow()).slice(before);
    expect(stored.map((row) => [row.fault, row.about, row.state])).toEqual([
      ["dealer_mail_refused", day, "stored"],
    ]);
    // Nothing of the address, the thread, the buyer or the email leaves with it.
    const leaving = JSON.stringify([stored, OWNER_FAULTS.dealer_mail_refused]);
    for (const value of [
      s.thread.theirAddress,
      s.thread.ourAddress,
      s.thread.id,
      s.scope.customerId,
      one.id,
    ]) {
      expect(leaving).not.toContain(value);
    }
    // The next UTC day, once more.
    s.h.clock.advanceMinutes(24 * 60);
    const later = await recorded(s);
    await s.h.ambaron.outbox.dispatch(s.scope, later.id);
    expect((await faultsNow()).slice(before).map((row) => row.about)).toEqual([
      day,
      s.h.clock.now().toISOString().slice(0, 10),
    ]);
  });

  it("is held unsent when the Buying Pass no longer allows outreach at the moment of sending", async () => {
    const s = await setUp();
    const action = await recorded(s);
    s.seam.allowed = false;
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toEqual({
      status: "failed",
      error: DEALER_EMAIL_HELD.outreach,
    });
    expect(s.fake.attempts).toBe(0);
    const row = await actionOf(s, action.id);
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe(DEALER_EMAIL_HELD.outreach);
    // Allowed again, it still does not go: it was settled.
    s.seam.allowed = true;
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toEqual({ status: "skipped" });
    expect(s.fake.attempts).toBe(0);
  });

  it("is not sent after waiting six hours approved", async () => {
    const s = await setUp();
    const action = await recorded(s);
    s.h.clock.advanceMinutes(6 * 60 + 1);
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toMatchObject({
      status: "failed",
      error: "it waited too long to be sent",
    });
    expect(s.fake.attempts).toBe(0);
    expect(s.h.messaging.sent).toHaveLength(1);
  });

  it("is not sent when its thread was closed after it was approved", async () => {
    const s = await setUp();
    const action = await recorded(s);
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerThreads)
        .set({ status: "closed", closedAt: new Date() })
        .where(eq(dealerThreads.id, s.thread.id)),
    );
    // Held in the claim itself, under the buyer's lock, with the claim's own fixed words.
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toEqual({
      status: "failed",
      error: DEALER_EMAIL_HELD.closed,
    });
    expect(s.fake.attempts).toBe(0);
  });

  it("judges the six hours by the clock once the buyer's lock is held, not when the dispatch began", async () => {
    const s = await setUp();
    const action = await recorded(s);
    s.h.clock.advanceMinutes(6 * 60 - 1);
    // The seam is asked under the lock. Time passing there stands for a wait at the lock.
    s.seam.mayContact = async () => {
      s.h.clock.advanceMinutes(2);
      return true;
    };
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toMatchObject({
      status: "failed",
      error: "it waited too long to be sent",
    });
    expect(s.fake.attempts).toBe(0);
  });

  it("takes no address from its payload: one with an address in it is refused, and nothing is sent", async () => {
    expect(
      DealerEmailPayload.safeParse({
        threadId: randomUUID(),
        subject: "s",
        text: "t",
        to: "attacker@evil.example",
      }).success,
    ).toBe(false);
    const s = await setUp();
    const grant = allowDealerEmail({
      channelOn: true,
      ownThread: true,
      threadOpen: true,
      outreachAllowed: true,
      notSuppressed: true,
      underDailyCap: true,
    });
    if (!grant) {
      throw new Error("expected a grant");
    }
    const { action } = await s.scope.run((tx) =>
      s.h.ambaron.outbox.record(tx, {
        customerId: s.scope.customerId,
        kind: "email.send",
        idempotencyKey: idempotencyKey("dealer-email-address", randomUUID()),
        payload: {
          threadId: s.thread.id,
          subject: "s",
          text: "t",
          to: "attacker@evil.example",
          from: "q-forged@deals.example.org",
        },
        status: "approved",
        grant,
      }),
    );
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toMatchObject({
      status: "failed",
    });
    expect(s.fake.attempts).toBe(0);
  });

  it("is settled as failed in fixed words, never left waiting, when the channel is off", async () => {
    const s = await setUp({ channel: false });
    expect(s.h.ambaron.fakeDealerEmail).toBeUndefined();
    expect(await record(s)).toEqual({ status: "refused", reason: DEALER_EMAIL_REFUSED.off });
    // One found approved all the same (recorded while the channel was on, say).
    const grant = allowDealerEmail({
      channelOn: true,
      ownThread: true,
      threadOpen: true,
      outreachAllowed: true,
      notSuppressed: true,
      underDailyCap: true,
    });
    if (!grant) {
      throw new Error("expected a grant");
    }
    const { action } = await s.scope.run((tx) =>
      s.h.ambaron.outbox.record(tx, {
        customerId: s.scope.customerId,
        kind: "email.send",
        idempotencyKey: idempotencyKey("dealer-email-off", randomUUID()),
        payload: { threadId: s.thread.id, subject: "s", text: "t" },
        status: "approved",
        grant,
      }),
    );
    expect(await s.h.ambaron.outbox.dispatch(s.scope, action.id)).toEqual({
      status: "failed",
      error: DEALER_EMAIL_HELD.off,
    });
  });
});

describe("a bounce or a complaint about an email to a dealer", () => {
  it("marks the stored outgoing email once, by the provider's reference, and changes nothing else", async () => {
    const s = await setUp();
    const action = await recorded(s);
    await s.h.ambaron.outbox.dispatch(s.scope, action.id);
    const ref = s.fake.sent[0]?.result.providerRef ?? "";
    expect(await s.h.ambaron.outbox.markEmailDelivery("stand-in", ref, "bounce")).toBe(true);
    // A second report, of either kind, changes nothing.
    expect(await s.h.ambaron.outbox.markEmailDelivery("stand-in", ref, "complaint")).toBe(false);
    expect(await s.h.ambaron.outbox.markEmailDelivery("ses", ref, "bounce")).toBe(false);
    expect(await s.h.ambaron.outbox.markEmailDelivery("stand-in", "nobody", "bounce")).toBe(false);
    const [stored] = await storedEmails(s);
    expect(stored?.delivery).toBe("bounced");
    expect((await actionOf(s, action.id))?.status).toBe("sent");
  });

  it("never marks an inbound email", async () => {
    const s = await setUp();
    await storeInbound(s, "<in@mail.dealer.example>");
    const marked = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(dealerEmails)
        .where(and(eq(dealerEmails.threadId, s.thread.id), eq(dealerEmails.direction, "in"))),
    );
    expect(await s.h.ambaron.outbox.markEmailDelivery("stand-in", "x", "bounce")).toBe(false);
    expect(marked[0]?.delivery).toBeNull();
  });
});

describe("the grant an email to a dealer is approved with", () => {
  const OPEN = {
    channelOn: true,
    ownThread: true,
    threadOpen: true,
    outreachAllowed: true,
    notSuppressed: true,
    underDailyCap: true,
  };
  const reply = allowDealerEmail(OPEN) as Grant;
  const first = allowFirstDealerEmail({
    ...OPEN,
    released: true,
    namedByApproval: true,
    inSendHours: true,
    notLocked: true,
  }) as Grant;

  it("is the one made for the email's own kind: a reply's for a reply, a first email's for a first email", async () => {
    const s = await setUp();
    const record = (grant: Grant, codeKind?: "first" | "follow_up", asRun = false) => {
      const work = (tx: Parameters<Parameters<Scope["run"]>[0]>[0]) =>
        s.h.ambaron.outbox.record(tx, {
          customerId: s.scope.customerId,
          kind: "email.send",
          idempotencyKey: idempotencyKey("dealer-email-kind", randomUUID()),
          payload: {
            threadId: s.thread.id,
            subject: "s",
            text: "t",
            ...(codeKind ? { codeKind, planDealerId: randomUUID() } : {}),
          },
          status: "approved",
          grant,
        });
      // Code's own emails are recorded by the owner (housekeeping), a run's reply in its scope.
      return codeKind && !asRun ? systemRun(s.h.ambaron.db, work) : s.scope.run(work);
    };
    const wrong = "recorded as approved only with the grant made for its own kind";
    expect(await refusal(record(reply, "first"))).toContain(wrong);
    expect(await refusal(record(first))).toContain(wrong);
    expect(await refusal(record(first, "follow_up"))).toContain(wrong);
    expect((await record(first, "first")).created).toBe(true);
    expect((await record(reply)).created).toBe(true);
    // The run role may not record one of code's own emails, whatever grant it holds: the database
    // keeps them the owner's (actions_code_email_owner_records).
    expect(await refusal(record(first, "first", true))).toContain(
      "only the owner records code's own email to a dealer",
    );
  });
});
