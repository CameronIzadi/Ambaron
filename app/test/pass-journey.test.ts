// The Buying Pass's piece 9 end to end, through the app as wired and the stand-ins alone: a Florida
// buyer pays at night, is texted the live text and then the plan of first emails with its one link,
// taps it outside dealers' hours, and housekeeping sends the first emails, a follow-up to each
// dealer that stays silent, "no reply", and the second wave once fewer than two full written prices
// came in; dealers answer through the webhook and their runs choose, with a scripted model, among
// code's fixed replies (the seventh, about who Ambaron is, carrying the question about future
// requests, and a yes to it recorded as an opt-in); the buyer sees the quotes through show_quotes and
// ends the pass, and each dealer still in conversation gets one closing note. No fixture writes a
// plan, a thread or an email: every one is made by the code a real buyer's journey goes through.
// Across all of it, nothing of the buyer's but the ZIP code, and no other dealer's name, reaches a
// dealer or a dealer's run. Every buyer, dealer, address and car here is invented.

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OutreachStartPayload } from "../src/actions/payloads.js";
import type { ModelRequest } from "../src/agent/model.js";
import { call, type Script } from "../src/agent/models/scripted.js";
import { DEALER_RUN_RULES } from "../src/agent/rules/dealer-run.js";
import { closingNotesSettled } from "../src/billing/pass-send.js";
import { outreachBegun } from "../src/billing/pass-store.js";
import type { Database } from "../src/db/client.js";
import {
  dealerNews,
  dealerOptins,
  dealerQuotes,
  dealers,
  dealerThreads,
  passes,
  passPlanDealers,
  passPlans,
} from "../src/db/schema/pass.js";
import { actions, listings, messages, searches } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { NEWS_SENTENCES } from "../src/dealers/news-wording.js";
import {
  FUTURE_REQUESTS_PARAGRAPH,
  OUTREACH_APPROVAL_TITLE,
  OUTREACH_APPROVE_BUTTON,
} from "../src/dealers/outreach-wording.js";
import { dealerReplyText, withStopLinkShown } from "../src/dealers/reply-wording.js";
import { carName } from "../src/listings/wording.js";
import { replyFromDealer } from "./dealer-list-fixtures.js";
import {
  freshDatabase,
  type Harness,
  setCard,
  startedBy,
  toolOutputs,
  whatTheModelKnows,
} from "./helpers.js";
import { bought } from "./pass-helpers.js";
import { clockTo } from "./pass-plan-fixtures.js";
import { dealerWithCar, planApp, storeReach, tap, tokenIn } from "./plan-fixtures.js";
import { asSent } from "./stop-link-helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

// What the buyer's card holds: distinctive, so a scan finds any of it anywhere.
const CARD = {
  name: "Zebulon Quarterfield",
  phone: "+1 305 555 0199",
  email: "zebulon.quarterfield@buyer-mail.example",
  address: "4417 Larkspur Crescent",
  budget: "$31,750",
};

const SHOW = "show me the quotes";
const CANCEL = "cancel my pass";
const WHO =
  "Before I send a price: who is Ambaron? Is this a real buyer, and does the dealership pay anything?";
const quoteEmail = (vin: string, opening: string) => `${opening}
Your out-the-door quote for VIN ${vin}:
Selling price $28,500.00
Dealer fee $999.00
Protection package $495.00
Sales tax $1,849.00
Tag and title $338.00
Out the door: $32,181.00.`;
const YES_OPENING =
  "Yes, you may send future requests from your other buyers to this address, it is our internet sales desk.";
const QUOTE_LINES = [
  { kind: "price", label: "Selling price", amount: "28,500.00" },
  { kind: "dealer_fee", label: "Dealer fee", amount: "999.00" },
  { kind: "add_on", label: "Protection package", amount: "495.00" },
  { kind: "tax", label: "Sales tax", amount: "1,849.00" },
  { kind: "state_fee", label: "Tag and title", amount: "338.00" },
];
/** Every figure of the quote, as a buyer's run must never be shown it. */
const QUOTE_FIGURES = ["32,181", "32181", "28,500", "1,849", "3218100", "2850000"];

const isDealerRun = (request: ModelRequest) => String(request.system).startsWith(DEALER_RUN_RULES);
const lastUserText = (request: ModelRequest) => {
  const last = [...request.messages].reverse().find((message) => message.role === "user");
  return last && "content" in last ? String(last.content) : "";
};
const emailIdOf = (request: ModelRequest) =>
  /email ([0-9a-f-]{36})/.exec(lastUserText(request))?.[1] ?? "";

/**
 * The model, scripted: a dealer's run chooses by its email's words among code's tools, one answer
 * and then nothing; the buyer's own run answers a greeting, asks for the quotes or the cancel. An
 * alert run, should one start, does nothing.
 */
const script: Script = (request) => {
  if (toolOutputs(request).length > 0) {
    return { toolCalls: [] };
  }
  if (isDealerRun(request)) {
    const text = lastUserText(request);
    if (text.includes("future requests")) {
      return {
        toolCalls: [
          call("record_dealer_reply", { kind: "partial_price" }),
          call("record_quote", {
            email_id: emailIdOf(request),
            attachment: null,
            stated_total: "32,181.00",
            vin: null,
            lines: QUOTE_LINES,
          }),
          call("record_future_answer", { answer: "yes" }),
          call("reply_to_dealer", { kind: "quote_received" }),
          call("finish", { reason: "quote and a yes recorded" }),
        ],
      };
    }
    if (text.includes("who is Ambaron")) {
      return {
        toolCalls: [
          call("record_dealer_reply", { kind: "asked_about_ambaron" }),
          call("reply_to_dealer", { kind: "about_ambaron" }),
          call("finish", { reason: "told who Ambaron is" }),
        ],
      };
    }
    if (text.includes("out-the-door quote")) {
      // The quote is recorded, and the run chooses to send the dealer nothing at all.
      return {
        toolCalls: [
          call("record_dealer_reply", { kind: "partial_price" }),
          call("record_quote", {
            email_id: emailIdOf(request),
            attachment: null,
            stated_total: "32,181.00",
            vin: null,
            lines: QUOTE_LINES,
          }),
          call("finish", { reason: "quote recorded, no reply" }),
        ],
      };
    }
    return { toolCalls: [] };
  }
  switch (startedBy(request)) {
    case "hello":
      return { toolCalls: [call("reply_to_customer", { text: "Hi!", finished: true })] };
    case SHOW:
      return { toolCalls: [call("show_quotes", { thread: null })] };
    case CANCEL:
      return { toolCalls: [call("end_buying_pass", { reason: "cancel" })] };
    default:
      return { toolCalls: [] };
  }
};

/** Moments on Miami's clock (UTC-5 in November 2026); the harness starts on Friday 13th, 10:00. */
const AT = {
  friday23: "2026-11-14T04:00:00Z",
  saturday09: "2026-11-14T14:00:00Z",
  saturday19: "2026-11-15T00:00:00Z",
  monday09: "2026-11-16T14:00:00Z",
  monday11: "2026-11-16T16:00:00Z",
  tuesday10: "2026-11-17T15:00:00Z",
  wednesday09: "2026-11-18T14:00:00Z",
  thursday09: "2026-11-19T14:00:00Z",
  friday09: "2026-11-20T14:00:00Z",
  friday10: "2026-11-20T15:00:00Z",
  friday11: "2026-11-20T16:00:00Z",
  friday12: "2026-11-20T17:00:00Z",
  monday10: "2026-11-23T15:00:00Z",
  tuesday10next: "2026-11-24T15:00:00Z",
} as const;

describe("a Buying Pass from the payment to the closing notes", () => {
  it("asks dealers once the buyer taps, follows up, opens the second wave, and closes, telling dealers nothing of the buyer's but the ZIP code", async () => {
    const h: Harness = planApp(database, script);
    const fake = h.ambaron.fakeDealerEmail;
    if (!fake) {
      throw new Error("the dealer channel's stand-in should be on");
    }
    const db = h.ambaron.db;

    // Friday 23:00 on the buyer's clock: inside their quiet hours.
    clockTo(h, AT.friday23);
    let searchId = "";
    let cars: Awaited<ReturnType<typeof dealerWithCar>>[] = [];
    const who = await bought(h, {}, async (buyer) => {
      await setCard(buyer.scope, CARD);
      const [search] = await systemRun(db, (tx) =>
        tx
          .select({ id: searches.id })
          .from(searches)
          .where(eq(searches.customerId, buyer.customerId)),
      );
      searchId = search?.id ?? "";
      // Seven dealers that publish a sales address, each with a car of the search, cheapest
      // first: five in the first wave, two in the second. The reach is stored with the buyer's
      // ask, as an offer leaves it, so the plan counts it again with no network call.
      cars = [];
      for (let at = 0; at < 7; at += 1) {
        cars.push(
          await dealerWithCar(
            h,
            { customerId: buyer.customerId, searchId },
            { price: 20_000 + at * 1_000 },
          ),
        );
      }
      await storeReach(
        h,
        { customerId: buyer.customerId, searchId },
        cars.map((car) => car.member),
      );
    });
    const names = cars.map((car) => car.dealer.name);
    const addresses = cars.map((car) => car.dealer.publishedAddress ?? "");
    const [a, b, c, d, e, f, g] = cars;
    if (!a || !b || !c || !d || !e || !f || !g) {
      throw new Error("seven dealers");
    }

    // 1. The payment's delivery at night: the live text and then the approval text go at once.
    const texts = h.messaging.bodies(who.phone);
    expect(texts.at(-2)).toMatch(/^Your Buying Pass is live until /);
    const approvalText = texts.at(-1) ?? "";
    expect(approvalText.startsWith("Here's my plan for your Buying Pass.")).toBe(true);
    const [plan] = await systemRun(db, (tx) =>
      tx.select().from(passPlans).where(eq(passPlans.passId, who.passId)),
    );
    expect(plan?.state).toBe("waiting");
    const [start] = await systemRun(db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.id, plan?.actionId ?? "")),
    );
    expect(start).toMatchObject({ kind: "outreach.start", status: "awaiting_approval" });
    const approved = start?.payload as OutreachStartPayload;
    // Wave one is the five cheapest, wave two the other two, in the plan's order.
    expect(approved.dealers.map((one) => [one.dealerId, one.wave])).toEqual(
      cars.map((car, index) => [car.dealer.id, index < 5 ? 1 : 2]),
    );
    // The text names every dealer and holds the first email word for word.
    for (const name of names) {
      expect(approvalText).toContain(`${name}: 2023 Honda CR-V EX-L`);
    }
    const firstEntry = approved.dealers[0];
    // The stop link's marker is shown as fixed words: the buyer is sent no working link to it.
    expect(approvalText).toContain(
      `Subject: ${firstEntry?.subject}\n\n${withStopLinkShown(firstEntry?.text ?? "")}`,
    );
    expect(approvalText).not.toContain("/dealer-stop/");
    // The link is in neither the stored message nor anything the model is shown.
    const token = tokenIn(approvalText);
    expect(token).not.toBe("");
    const stored = await systemRun(db, (tx) =>
      tx
        .select({ body: messages.body })
        .from(messages)
        .where(eq(messages.customerId, who.customerId)),
    );
    const storedApproval = stored.find((one) => one.body.startsWith("Here's my plan"));
    expect(storedApproval).toBeDefined();
    expect(stored.some((one) => one.body.includes(token))).toBe(false);
    expect(JSON.stringify(h.model.requests)).not.toContain(token);

    // 2. Before the tap nothing exists that could reach a dealer, and housekeeping inside send
    // hours sends nothing.
    const threadsNow = () =>
      systemRun(db, (tx) =>
        tx.select().from(dealerThreads).where(eq(dealerThreads.customerId, who.customerId)),
      );
    const emailSends = () =>
      systemRun(db, (tx) =>
        tx
          .select()
          .from(actions)
          .where(and(eq(actions.customerId, who.customerId), eq(actions.kind, "email.send"))),
      );
    expect(await threadsNow()).toEqual([]);
    expect(await emailSends()).toEqual([]);
    clockTo(h, AT.saturday09);
    await h.ambaron.housekeeping();
    expect(fake.sent).toEqual([]);
    expect(await threadsNow()).toEqual([]);

    // 3. The tap, Saturday 19:00, outside send hours. The page shows every dealer and the email
    // and changes nothing; the POST releases the plan, and still nothing is sent.
    clockTo(h, AT.saturday19);
    const page = await (await h.ambaron.http.request(`/a/${token}`)).text();
    expect(page).toContain(OUTREACH_APPROVAL_TITLE);
    expect(page).toContain(OUTREACH_APPROVE_BUTTON);
    for (const name of names) {
      expect(page).toContain(name);
    }
    // The email is set as a letter: its subject in the bar, and its text under it, word for word.
    expect(page).toContain(
      `<span class="kt-approve__label">Subject</span> <span class="kt-approve__subject">${firstEntry?.subject}</span>`,
    );
    expect(page).toContain(`<pre class="kt-approve__text">${firstEntry?.text.split("\n")[0]}`);
    expect(page).not.toContain("<script");
    const [stillWaiting] = await systemRun(db, (tx) =>
      tx
        .select()
        .from(passPlans)
        .where(eq(passPlans.id, plan?.id ?? "")),
    );
    expect(stillWaiting?.state).toBe("waiting");
    expect((await tap(h, token)).status).toBe(200);
    const [released] = await systemRun(db, (tx) =>
      tx
        .select()
        .from(passPlans)
        .where(eq(passPlans.id, plan?.id ?? "")),
    );
    expect(released?.state).toBe("released");
    await h.ambaron.housekeeping();
    expect(fake.sent).toEqual([]);
    expect(await emailSends()).toEqual([]);
    expect(await systemRun(db, (tx) => outreachBegun(tx, who.customerId, who.passId))).toBe(false);

    // 4. Monday 09:00 (Sunday is not a send day): wave one's first emails, once each, byte for
    // byte the approved text, each from its thread's own address.
    clockTo(h, AT.monday09);
    await h.ambaron.housekeeping();
    const firstSent = [...fake.sent];
    expect(firstSent.map((one) => one.email.to)).toEqual(addresses.slice(0, 5));
    const threads = await threadsNow();
    const threadOf = (car: typeof a) => {
      const thread = threads.find((one) => one.dealerId === car.dealer.id);
      if (!thread) {
        throw new Error(`no thread for ${car.dealer.name}`);
      }
      return thread;
    };
    for (const [index, one] of firstSent.entries()) {
      const entry = approved.dealers[index];
      expect(one.email.subject).toBe(entry?.subject);
      expect(one.email.text).toBe(asSent(h.ambaron, entry?.dealerId ?? "", entry?.text ?? ""));
      expect(one.email.from).toBe(threadOf(cars[index] as typeof a).ourAddress);
    }
    await h.ambaron.housekeeping();
    expect(fake.sent).toHaveLength(5);
    expect(await systemRun(db, (tx) => outreachBegun(tx, who.customerId, who.passId))).toBe(true);

    // 5. Monday 11:00: dealer A asks who Ambaron is. Its run sends the seventh reply, with the
    // question about future requests (A was never asked), and the buyer is texted nothing.
    clockTo(h, AT.monday11);
    const buyerTexts = () => h.messaging.bodies(who.phone).length;
    let told = buyerTexts();
    expect(
      (await replyFromDealer(h, fake, threadOf(a), WHO, `Pat <${a.dealer.publishedAddress}>`))
        .status,
    ).toBe(200);
    const [carA] = await systemRun(db, (tx) =>
      tx.select().from(listings).where(eq(listings.id, a.listingId)),
    );
    const factsA = { car: carName(carA as never), vin: carA?.vin ?? "", zip: "33101" };
    expect(fake.sent).toHaveLength(6);
    expect(fake.sent[5]?.email).toMatchObject({
      to: a.dealer.publishedAddress,
      from: threadOf(a).ourAddress,
      text: asSent(h.ambaron, a.dealer.id, dealerReplyText("about_ambaron", factsA, true)),
    });
    expect(fake.sent[5]?.email.text).toContain(FUTURE_REQUESTS_PARAGRAPH);
    expect(buyerTexts()).toBe(told);
    const [askedA] = await systemRun(db, (tx) =>
      tx.select().from(dealers).where(eq(dealers.id, a.dealer.id)),
    );
    expect(askedA?.askedAboutFutureAt).not.toBeNull();

    // 6. Tuesday 10:00: dealer B sends a full written quote, and its run sends B no reply at all.
    // The quote's news is code's text to the buyer.
    clockTo(h, AT.tuesday10);
    const [carB] = await systemRun(db, (tx) =>
      tx.select().from(listings).where(eq(listings.id, b.listingId)),
    );
    told = buyerTexts();
    await replyFromDealer(
      h,
      fake,
      threadOf(b),
      quoteEmail(carB?.vin ?? "", "Thanks for reaching out."),
      `Lee <${b.dealer.publishedAddress}>`,
    );
    expect(fake.sent).toHaveLength(6);
    const threadReply = async (car: typeof a) => {
      const [row] = await systemRun(db, (tx) =>
        tx
          .select()
          .from(dealerThreads)
          .where(eq(dealerThreads.id, threadOf(car).id)),
      );
      return row?.reply;
    };
    expect(await threadReply(b)).toBe("full_quote");
    expect(h.messaging.bodies(who.phone).slice(told)).toEqual([
      expect.stringContaining(NEWS_SENTENCES.quoteArrived(b.dealer.name)),
    ]);

    // 7. Wednesday 09:00, two business days on: one follow-up to each dealer that stayed silent
    // (C, D, E), none to A (who wrote) and none to B (who sent a quote and got no reply).
    clockTo(h, AT.wednesday09);
    await h.ambaron.housekeeping();
    const followUps = fake.sent.slice(6);
    expect(followUps.map((one) => one.email.to).sort()).toEqual(
      [c, d, e].map((car) => car.dealer.publishedAddress).sort(),
    );
    for (const one of followUps) {
      expect(one.email.subject.startsWith("Re: Out-the-door price request:")).toBe(true);
    }
    await h.ambaron.housekeeping();
    expect(fake.sent).toHaveLength(9);

    // 8. Thursday 09:00, three business days after the first emails with one full written price:
    // wave two's first emails go to exactly the dealers the approval named for it, and the buyer's
    // news of it is recorded once.
    clockTo(h, AT.thursday09);
    await h.ambaron.housekeeping();
    const waveTwo = fake.sent.slice(9);
    expect(waveTwo.map((one) => one.email.to)).toEqual([
      f.dealer.publishedAddress,
      g.dealer.publishedAddress,
    ]);
    for (const [index, one] of waveTwo.entries()) {
      const entry = approved.dealers[5 + index];
      expect(one.email.text).toBe(asSent(h.ambaron, entry?.dealerId ?? "", entry?.text ?? ""));
    }
    await h.ambaron.housekeeping();
    expect(fake.sent).toHaveLength(11);
    const secondWaveNews = await systemRun(db, (tx) =>
      tx
        .select()
        .from(dealerNews)
        .where(and(eq(dealerNews.customerId, who.customerId), eq(dealerNews.kind, "second_wave"))),
    );
    expect(secondWaveNews).toHaveLength(1);
    const rows = await systemRun(db, (tx) =>
      tx
        .select()
        .from(passPlanDealers)
        .where(eq(passPlanDealers.planId, plan?.id ?? ""))
        .orderBy(passPlanDealers.position),
    );
    expect(rows.map((row) => row.state)).toEqual(Array(7).fill("asked"));

    // 9. Friday 09:00, two business days after the follow-ups: the silent three are "no reply".
    clockTo(h, AT.friday09);
    await h.ambaron.housekeeping();
    for (const car of [c, d, e]) {
      expect(await threadReply(car)).toBe("no_reply");
    }
    expect(fake.sent).toHaveLength(11);

    // 10. Friday 10:00: dealer A answers yes to the question, with a full written quote. The yes
    // is recorded for the address it wrote from, the quote is stored, and its news is texted.
    clockTo(h, AT.friday10);
    told = buyerTexts();
    await replyFromDealer(
      h,
      fake,
      threadOf(a),
      quoteEmail(carA?.vin ?? "", YES_OPENING),
      `Pat <${a.dealer.publishedAddress}>`,
    );
    const optins = await systemRun(db, (tx) =>
      tx.select().from(dealerOptins).where(eq(dealerOptins.dealerId, a.dealer.id)),
    );
    expect(optins).toHaveLength(1);
    expect(optins[0]?.designatedAddress).toBe(a.dealer.publishedAddress);
    expect(optins[0]?.status).toBe("confirmed");
    expect(await threadReply(a)).toBe("full_quote");
    const quotes = await systemRun(db, (tx) =>
      tx.select().from(dealerQuotes).where(eq(dealerQuotes.customerId, who.customerId)),
    );
    expect(quotes).toHaveLength(2);
    expect(h.messaging.bodies(who.phone).slice(told)).toEqual([
      expect.stringContaining(NEWS_SENTENCES.quoteArrived(a.dealer.name)),
    ]);
    // The run's reply thanks A for the quote, and asks nothing about future requests again.
    const toA = fake.sent.slice(11);
    expect(toA.map((one) => one.email.text)).toEqual([
      asSent(h.ambaron, a.dealer.id, dealerReplyText("quote_received", factsA)),
    ]);

    // 11. Friday 11:00: the buyer asks to see the quotes. Code's side by side goes, naming both
    // dealers, and no figure of a quote is in what the buyer's run was shown.
    clockTo(h, AT.friday11);
    const asked = h.model.requests.length;
    told = buyerTexts();
    await h.text(who.phone, SHOW);
    const shown = h.messaging.bodies(who.phone).slice(told);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain(a.dealer.name);
    expect(shown[0]).toContain(b.dealer.name);
    expect(shown[0]).toContain("$32,181");
    const showRequests = h.model.requests.slice(asked).filter((request) => !isDealerRun(request));
    expect(showRequests.length).toBeGreaterThan(0);
    for (const request of showRequests) {
      // The note code wrote for the run, and every tool's answer to it.
      const note = JSON.stringify(whatTheModelKnows(request));
      const outputs = JSON.stringify(toolOutputs(request));
      for (const figure of QUOTE_FIGURES) {
        expect(note).not.toContain(figure);
        expect(outputs).not.toContain(figure);
      }
    }

    // 12. Friday 12:00: the buyer ends the pass. Outreach has begun, so no refund; one closing note
    // is recorded for each thread in conversation (A and B), sent by the sweep once, and nothing
    // else goes after the end.
    clockTo(h, AT.friday12);
    await h.text(who.phone, CANCEL);
    h.clock.advanceMinutes(1);
    await h.text(who.phone, "YES");
    const [ended] = await systemRun(db, (tx) =>
      tx.select().from(passes).where(eq(passes.id, who.passId)),
    );
    expect(ended).toMatchObject({ status: "ended", endReason: "cancelled", refundCase: null });
    const refunds = await systemRun(db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(and(eq(actions.customerId, who.customerId), eq(actions.kind, "refund.make"))),
    );
    expect(refunds).toEqual([]);
    const closing = (await emailSends()).filter(
      (one) => (one.payload as { codeKind?: string }).codeKind === "closing",
    );
    expect(closing.map((one) => (one.payload as { threadId: string }).threadId).sort()).toEqual(
      [threadOf(a).id, threadOf(b).id].sort(),
    );
    h.clock.advanceMinutes(3);
    await h.ambaron.housekeeping();
    const notes = fake.sent.slice(12);
    expect(notes.map((one) => one.email.to).sort()).toEqual(
      [a.dealer.publishedAddress, b.dealer.publishedAddress].sort(),
    );
    for (const note of notes) {
      expect(note.email.text).toContain("is no longer looking, so I'm closing this request.");
    }
    expect(await closingNotesSettled(db, who.customerId)).toBe(true);
    for (const moment of [AT.monday10, AT.tuesday10next]) {
      clockTo(h, moment);
      await h.ambaron.housekeeping();
    }
    expect(fake.sent).toHaveLength(14);

    // 13. The privacy scan over the whole journey: every email a dealer received and every request a
    // dealer's run sent the model hold nothing of the buyer's but the ZIP code, and no dealer's
    // name but the dealer's own.
    const buyerValues = [...Object.values(CARD), who.phone, who.phone.slice(2)];
    for (const one of fake.sent) {
      const whole = `${one.email.subject}\n${one.email.text}`;
      for (const value of buyerValues) {
        expect(whole).not.toContain(value);
      }
      const own = cars.find((car) => car.dealer.publishedAddress === one.email.to);
      for (const car of cars) {
        if (car !== own) {
          expect(whole).not.toContain(car.dealer.name);
        }
      }
    }
    const dealerRequests = h.model.requests.filter(isDealerRun);
    expect(dealerRequests.length).toBeGreaterThan(0);
    for (const request of dealerRequests) {
      const whole = JSON.stringify(request);
      for (const value of buyerValues) {
        expect(whole).not.toContain(value);
      }
      const own = cars.filter((car) => whole.includes(car.dealer.name));
      expect(own.length).toBeLessThanOrEqual(1);
    }
  });
});
