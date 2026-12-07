// An email to a customer through the outbox (docs/alerts.md, "Alerts by email"): recorded once
// before it is sent, written at send time from stored rows to the customer's own proved address,
// with an HTML part, a text part, the one-click headers and the sender's postal address; held when
// the customer has stopped it; and never sent twice. The mail provider is the stand-in, the
// customers, cars and addresses are made up. Nothing reaches the network.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasMailAddress, mailAddressOf } from "../src/account/service.js";
import { allowAlert, allowMessageToCustomer } from "../src/agent/policy.js";
import {
  creditReminderLead,
  MAIL_WORDS,
  mailSubject,
  pausedLead,
  writeMail,
} from "../src/alerts/mail.js";
import { stopAllMail, stopSearchMail } from "../src/alerts/mail-store.js";
import { PLAN_NAMES } from "../src/billing/plan-names.js";
import type { Database, Tx } from "../src/db/client.js";
import { ownerFaults } from "../src/db/schema/live.js";
import { actions, customers, listings, searches, webAccounts } from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { unaskedTextsToday } from "../src/timers/unasked.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import { activeSearch, cleanCar, storedCars, webCustomer } from "./watch-mail-fixtures.js";

const POSTAL = "100 Example Street, Miami, FL 33101";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

function mailHarness(settings: Record<string, string> = {}): Harness {
  return harness(database, {
    settings: { BUYER_MAIL: "stand-in", ALERT_MAIL_POSTAL_ADDRESS: POSTAL, ...settings },
  });
}

function fakeMail(h: Harness) {
  const fake = h.ambaron.fakeBuyerMail;
  if (!fake) {
    throw new Error("the stand-in should be on");
  }
  return fake;
}

/** A customer with an active search and stored cars, the first with a photo and one without. */
async function customerWithCars(h: Harness) {
  const db = h.ambaron.db;
  const { customerId, email } = await webCustomer(db);
  const searchId = await activeSearch(db, customerId, { models: ["CX-5"], makes: ["Mazda"] });
  const cars = await storedCars(
    db,
    customerId,
    searchId,
    [cleanCar(), cleanCar({ photo_urls: [] })],
    h.clock.now(),
  );
  return { customerId, email, searchId, cars };
}

/** Records an email as the alert run or code would, and sends it. */
async function recordAndSend(
  h: Harness,
  customerId: string,
  payload: Record<string, unknown>,
  key = `mail-${Math.random()}`,
) {
  const scope = customerScope(h.ambaron.db, customerId);
  const { action } = await scope.run((tx) =>
    h.ambaron.outbox.record(tx, {
      customerId,
      kind: "mail.send",
      idempotencyKey: key,
      payload,
      status: "approved",
      grant:
        payload.kind === "alert"
          ? (allowAlert("alert") as NonNullable<ReturnType<typeof allowAlert>>)
          : allowMessageToCustomer("an email to the customer's own address, for a test"),
    }),
  );
  const result = await h.ambaron.outbox.dispatch(scope, action.id);
  return { action, result };
}

async function actionRow(h: Harness, id: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(actions).where(eq(actions.id, id)),
  );
  return row;
}

describe("the address an email goes to (mailAddressOf)", () => {
  /**
   * A customer whose only web account is a Google one, authoritative for its address or not. The
   * table holds the flag on every row with a Google account (google_accounts_google_together).
   */
  async function googleOnly(h: Harness, email: string, authoritative: boolean) {
    return systemRun(h.ambaron.db, async (tx) => {
      const [customer] = await tx.insert(customers).values({}).returning({ id: customers.id });
      if (!customer) {
        throw new Error("no customer");
      }
      await tx.insert(webAccounts).values({
        googleSub: `sub-${Math.random().toString(36).slice(2)}`,
        googleEmail: email,
        googleAuthoritative: authoritative,
        customerId: customer.id,
      });
      return customer.id;
    });
  }

  it("takes a Google address only when Google is authoritative for it, and a proved one always", async () => {
    const h = mailHarness();
    const db = h.ambaron.db;
    const gmail = await googleOnly(h, "owner@gmail.com", true);
    const workspace = await googleOnly(h, "buyer@company.example", true);
    // A Google account made with an outside address: Google verified it once, and the mailbox may
    // be someone else's now.
    const outside = await googleOnly(h, "reused@example.org", false);
    const read = (customerId: string) => systemRun(db, (tx) => mailAddressOf(tx, customerId));
    expect(await read(gmail)).toBe("owner@gmail.com");
    expect(await read(workspace)).toBe("buyer@company.example");
    expect(await read(outside)).toBeUndefined();
    expect(await hasMailAddress(db, outside)).toBe(false);
    const { customerId, email } = await webCustomer(db);
    expect(await read(customerId)).toBe(email);
    // The email search a buyer with only an outside Google address asks for has nowhere to go:
    // an alert to them is ended unsent.
    const searchId = await activeSearch(db, outside, { models: ["CX-5"], makes: ["Mazda"] });
    const cars = await storedCars(db, outside, searchId, [cleanCar()], h.clock.now());
    const { result } = await recordAndSend(h, outside, {
      kind: "alert",
      searchId,
      lead: "A new match.",
      cars: cars.map((car) => car.id),
      unasked: true,
    });
    expect(result.status).not.toBe("sent");
    expect(fakeMail(h).sent).toHaveLength(0);
  });
});

describe("an alert email through the outbox", () => {
  it("goes to the proved address with both parts, the one-click headers and the postal address", async () => {
    const h = mailHarness();
    const { customerId, email, searchId, cars } = await customerWithCars(h);
    const ids = cars.map((car) => car.id);
    const { action, result } = await recordAndSend(h, customerId, {
      kind: "alert",
      searchId,
      lead: "Two new CX-5s under your budget.",
      cars: ids,
      unasked: true,
    });
    expect(result).toMatchObject({ status: "sent", providerRef: "ses:stand-in-1" });
    const [sent] = fakeMail(h).sent;
    expect(sent?.to).toBe(email);
    expect(sent?.subject).toBe("New matches for your car search");
    expect(sent?.text).toContain("Two new CX-5s under your budget.");
    expect(sent?.text).toContain("Your search: Mazda CX-5");
    expect(sent?.text).toContain(POSTAL);
    expect(sent?.html).toContain(POSTAL);
    // Each car's link goes through /go/ and names this email; the dealer's page is never written in.
    for (const car of cars) {
      expect(sent?.text).toMatch(new RegExp(`/go/${action.id}\\.${car.id}\\.[0-9a-f]{32}`));
      expect(sent?.html).not.toContain(car.pageUrl ?? "never");
    }
    // The first car's photo is hotlinked with its name as alt text; the second has none.
    const [withPhoto, without] = cars;
    expect(sent?.html).toContain(`src="${withPhoto?.photoUrl}"`);
    expect(sent?.html).toContain(`alt="2025 Mazda CX-5 2.5 S Select"`);
    expect(without?.photoUrl).toBeNull();
    expect(sent?.html?.match(/<img /g)).toHaveLength(1);
    expect(sent?.headers).toEqual([
      {
        name: "List-Unsubscribe",
        value: expect.stringMatching(
          new RegExp(
            `^<https://ambaron\\.test/mail-stop/${customerId}\\.${searchId}\\.[0-9a-f]{32}>$`,
          ),
        ),
      },
      { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
    ]);
    expect(Buffer.byteLength(sent?.html ?? "")).toBeLessThan(30_000);
    // The cars count as shown only now; nothing of a link is stored on the action.
    const shown = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ status: listings.status }).from(listings).where(eq(listings.searchId, searchId)),
    );
    expect(shown.map((row) => row.status)).toEqual(["shown", "shown"]);
    const stored = await actionRow(h, action.id);
    expect(JSON.stringify(stored?.payload)).not.toContain("/go/");
    expect(JSON.stringify(stored?.payload)).not.toContain(email);
  });

  it("is ended unsent when the customer stopped its search's email or all email first", async () => {
    const h = mailHarness();
    const one = await customerWithCars(h);
    await stopSearchMail(h.ambaron.db, { ...one, now: h.clock.now() });
    const held = await recordAndSend(h, one.customerId, {
      kind: "alert",
      searchId: one.searchId,
      lead: "A new match.",
      cars: [one.cars[0]?.id],
      unasked: true,
    });
    expect(held.result).toEqual({
      status: "failed",
      error: "the email was not sent: this search's email stopped",
    });
    const two = await customerWithCars(h);
    await stopAllMail(h.ambaron.db, two.customerId, h.clock.now());
    const all = await recordAndSend(h, two.customerId, {
      kind: "credit_reminder",
      lead: "Your free quarter.",
    });
    expect(all.result).toEqual({
      status: "failed",
      error: "the email was not sent: all email stopped",
    });
    expect(fakeMail(h).asked).toEqual([]);
  });

  it("is ended unsent when a stop is pressed, or STOP texted, after the claim and before the provider is called", async () => {
    // The press lands while the email is being written: the outbox reads the address after its
    // claim checked the switches, and the press is made in that same moment's transaction.
    const between = (h: Harness, press: (tx: Tx, customerId: string) => Promise<unknown>) => {
      const settings = (
        h.ambaron.outbox as unknown as {
          deps: {
            customerMail: { addressOf: (tx: Tx, id: string) => Promise<string | undefined> };
          };
        }
      ).deps.customerMail;
      const read = settings.addressOf;
      settings.addressOf = async (tx, customerId) => {
        await press(tx, customerId);
        return read(tx, customerId);
      };
    };
    const now = new Date();
    const cases: [string, (tx: Tx, customerId: string) => Promise<unknown>, string][] = [
      [
        "all",
        (tx, customerId) =>
          tx.update(customers).set({ mailOffAt: now }).where(eq(customers.id, customerId)),
        "the email was not sent: all email stopped",
      ],
      [
        "search",
        (tx, customerId) =>
          tx.update(searches).set({ mailOffAt: now }).where(eq(searches.customerId, customerId)),
        "the email was not sent: this search's email stopped",
      ],
      [
        "text",
        (tx, customerId) =>
          tx.update(customers).set({ unaskedOffAt: now }).where(eq(customers.id, customerId)),
        "the email was not sent: the customer texted STOP",
      ],
    ];
    for (const [name, press, error] of cases) {
      const h = mailHarness();
      const one = await customerWithCars(h);
      between(h, press);
      const { result } = await recordAndSend(h, one.customerId, {
        kind: "alert",
        searchId: one.searchId,
        lead: "A new match.",
        cars: [one.cars[0]?.id],
        unasked: true,
      });
      expect(result, name).toMatchObject({ status: "failed", error });
      expect(fakeMail(h).asked, name).toEqual([]);
    }
  });

  it("sends nothing with no postal address, no proved address, or a car no longer listed", async () => {
    const bare = harness(database, { settings: { BUYER_MAIL: "stand-in" } });
    const a = await customerWithCars(bare);
    const noPostal = await recordAndSend(bare, a.customerId, {
      kind: "alert",
      searchId: a.searchId,
      lead: "A new match.",
      cars: [a.cars[0]?.id],
      unasked: true,
    });
    expect(noPostal.result).toMatchObject({
      status: "failed",
      error: "no postal address is set for emails to customers",
    });
    expect(fakeMail(bare).asked).toEqual([]);

    const h = mailHarness();
    const b = await customerWithCars(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ status: "gone" })
        .where(eq(listings.id, b.cars[0]?.id ?? "")),
    );
    const gone = await recordAndSend(h, b.customerId, {
      kind: "alert",
      searchId: b.searchId,
      lead: "A new match.",
      cars: [b.cars[0]?.id],
      unasked: true,
    });
    expect(gone.result).toMatchObject({ status: "failed" });
    expect(fakeMail(h).asked).toEqual([]);
  });

  it("is failed on a refusal, tells the owner of a refusal of the whole account, and is unknown otherwise", async () => {
    const h = mailHarness();
    const fake = fakeMail(h);
    const c = await customerWithCars(h);
    fake.answer = "failed";
    const refused = await recordAndSend(h, c.customerId, { kind: "credit_reminder", lead: "x y" });
    expect(refused.result).toMatchObject({ status: "failed" });
    fake.answer = "account_refused";
    await recordAndSend(h, c.customerId, { kind: "credit_reminder", lead: "x y" });
    const faults = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(ownerFaults).where(eq(ownerFaults.fault, "sign_in_mail_refused")),
    );
    expect(faults.length).toBeGreaterThan(0);
    fake.answer = "unknown";
    const unknown = await recordAndSend(h, c.customerId, { kind: "credit_reminder", lead: "x y" });
    expect(unknown.result).toMatchObject({ status: "unknown" });
    // Never sent again by code: a second dispatch of the same action does nothing.
    const again = await h.ambaron.outbox.dispatch(
      customerScope(h.ambaron.db, c.customerId),
      unknown.action.id,
    );
    expect(again).toEqual({ status: "skipped" });
    expect(fake.asked).toHaveLength(3);
  });

  it("holds every customer's emails together under the day's ceiling", async () => {
    const h = mailHarness({ ALERT_MAIL_DAILY_MAX: "1" });
    // Past the other tests' emails in this database, which count for 24 hours.
    h.clock.advanceMinutes(3 * 24 * 60);
    const first = await customerWithCars(h);
    const second = await customerWithCars(h);
    expect(
      (await recordAndSend(h, first.customerId, { kind: "credit_reminder", lead: "x y" })).result,
    ).toMatchObject({ status: "sent" });
    expect(
      (await recordAndSend(h, second.customerId, { kind: "credit_reminder", lead: "x y" })).result,
    ).toMatchObject({
      status: "failed",
      error: "the day's ceiling on emails to customers is reached",
    });
  });
});

describe("the email's words", () => {
  const card = {
    car: {
      year: 2024,
      make: "Honda",
      model: "CR-V",
      trim: "EX",
      price: 28_400,
      miles: 12_000,
      distanceMiles: 8,
      dealerName: "Example Honda",
      dealerCity: "Doral",
      dealerState: "FL",
      photoUrl: "https://photos.example-dealer.test/cr-v.webp",
    },
    link: "https://ambaron.test/go/token",
    estimateLines: ["About $30,812 out the door"],
  };
  const base = {
    accountLink: "https://ambaron.test/account",
    stopLink: "https://ambaron.test/mail-stop/token",
    postalAddress: POSTAL,
  };

  it("writes each card whole without its picture, and shows a picture only when it may", () => {
    const mail = writeMail({
      kind: "alert",
      lead: "One <b>new</b> match.",
      cards: [card],
      ...base,
    });
    expect(mail.text).toContain(
      [
        "2024 Honda CR-V EX",
        "$28,400 · 12,000 miles · 8 miles away",
        "Example Honda, Doral, FL",
        "About $30,812 out the door",
        `${MAIL_WORDS.viewListing}: https://ambaron.test/go/token`,
      ].join("\n"),
    );
    // A .webp address is not one a picture is shown from.
    expect(mail.html).not.toContain("<img");
    expect(mail.html).toContain("One &lt;b&gt;new&lt;/b&gt; match.");
    expect(mail.subject).toBe(mailSubject("alert", 1));
    const withPicture = writeMail({
      kind: "alert",
      lead: "One new match.",
      cards: [
        { ...card, car: { ...card.car, photoUrl: "https://photos.example-dealer.test/a.jpg" } },
      ],
      ...base,
    });
    expect(withPicture.html).toContain('alt="2024 Honda CR-V EX"');
  });

  it("gives the reminder the other emails' button to the account page, and its address in the text", () => {
    const lead = creditReminderLead(new Date("2027-06-04T12:00:00Z"));
    expect(lead).toBe(
      `You can start your 90 days of ${PLAN_NAMES.plans.owner_small} anytime until June 4, 2027, on your account page.`,
    );
    expect(MAIL_WORDS.startButton).toBe(`Start 90 days of ${PLAN_NAMES.plans.owner_small}`);
    const mail = writeMail({ kind: "credit_reminder", lead, cards: [], ...base });
    // The same pill as "Resume search" and "View listing", to the account page.
    expect(mail.html).toMatch(
      new RegExp(
        `<p style="margin:0 0 20px"><a href="https://ambaron\\.test/account" style="[^"]*border-radius:999px">${MAIL_WORDS.startButton}</a></p>`,
      ),
    );
    const resume = writeMail({
      kind: "paused",
      lead: "Paused.",
      cards: [],
      resumeLink: "https://ambaron.test/mail-resume/token",
      ...base,
    });
    const pill = (html: string) => /<a href="[^"]*" (style="[^"]*")>/.exec(html)?.[1];
    expect(pill(mail.html)).toBe(pill(resume.html));
    expect(mail.text).toContain(
      `${lead}\n\n${MAIL_WORDS.startButton}: https://ambaron.test/account`,
    );
    // Only the reminder carries it.
    expect(resume.html).not.toContain(MAIL_WORDS.startButton);
  });

  it("keeps every subject plain ASCII, and says the pause in weeks or days", () => {
    for (const kind of ["alert", "first", "paused", "credit_reminder"] as const) {
      for (const cars of [0, 1, 5]) {
        expect(mailSubject(kind, cars)).toMatch(/^[ -~]{1,80}$/);
      }
    }
    expect(pausedLead(28)).toContain("in 4 weeks.");
    expect(pausedLead(7)).toContain("in 1 week.");
    expect(pausedLead(30)).toContain("in 30 days.");
  });
});

describe("the day's cap on unasked messages", () => {
  it("counts an unasked email as it counts an unasked text, and an asked one not at all", async () => {
    const h = mailHarness();
    const c = await customerWithCars(h);
    const count = () =>
      systemRun(h.ambaron.db, (tx) =>
        unaskedTextsToday(tx, {
          customerId: c.customerId,
          timezone: "America/New_York",
          now: h.clock.now(),
        }),
      );
    expect(await count()).toBe(0);
    await recordAndSend(h, c.customerId, {
      kind: "first",
      searchId: c.searchId,
      lead: MAIL_WORDS.firstLead,
      cars: [c.cars[0]?.id],
    });
    expect(await count()).toBe(0);
    await recordAndSend(h, c.customerId, {
      kind: "alert",
      searchId: c.searchId,
      lead: "A new match.",
      cars: [c.cars[1]?.id],
      unasked: true,
    });
    expect(await count()).toBe(1);
  });
});
