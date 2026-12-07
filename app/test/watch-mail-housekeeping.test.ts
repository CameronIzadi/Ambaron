// Housekeeping's emails to customers (docs/alerts.md, "Alerts by email"): a search of a customer
// reached by email is paused after MAIL_IDLE_PAUSE_DAYS with no click, visit or change, with one
// email that carries a Resume link; a customer Ambaron texts keeps the texted question and pause and
// gets neither; and a Buying Pass credit about to lapse unstarted gets one reminder email, recorded
// once. The mail provider is the stand-in; every customer and address is made up.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEXT_ALWAYS } from "../src/alerts/channel.js";
import { mailSubject, pausedLead } from "../src/alerts/mail.js";
import { MailHousekeeping } from "../src/alerts/mail-housekeeping.js";
import { markMailActive, stopSearchMail } from "../src/alerts/mail-store.js";
import { PLAN_NAMES } from "../src/billing/plan-names.js";
import { passCredits, passes } from "../src/db/schema/pass.js";
import { timers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { TimerSweep } from "../src/timers/sweep.js";
import { freshDatabase, type Harness, harness, type TestDatabase } from "./helpers.js";
import { activeSearch, searchRow, webCustomer } from "./watch-mail-fixtures.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const POSTAL = "100 Example Street, Miami, FL 33101";
const DAY = 24 * 60 * 60_000;

function mailHarness(): Harness {
  return harness(database, {
    mayTextFor: "wired",
    settings: { BUYER_MAIL: "stand-in", ALERT_MAIL_POSTAL_ADDRESS: POSTAL },
  });
}

function housekeeping(h: Harness, channelOf = h.ambaron.channelOf) {
  return new MailHousekeeping({
    db: h.ambaron.db,
    clock: h.clock,
    outbox: h.ambaron.outbox,
    channelOf,
    idleDays: 28,
    baseUrl: h.ambaron.config.PUBLIC_BASE_URL,
  });
}

const fakeMail = (h: Harness) => {
  const fake = h.ambaron.fakeBuyerMail;
  if (!fake) {
    throw new Error("the stand-in should be on");
  }
  return fake;
};

/** A customer of the website alone with a search made `daysAgo` days before the clock. */
async function quietSearch(h: Harness, daysAgo: number) {
  const { customerId, email } = await webCustomer(h.ambaron.db);
  const searchId = await activeSearch(h.ambaron.db, customerId, {
    createdAt: new Date(h.clock.now().getTime() - daysAgo * DAY),
  });
  return { customerId, email, searchId };
}

const sentTo = (h: Harness, email: string) => fakeMail(h).sent.filter((mail) => mail.to === email);

describe("the idle pause by email", () => {
  it("pauses a search with no sign of reading for 28 days, with one email that carries Resume", async () => {
    const h = mailHarness();
    const { customerId, email, searchId } = await quietSearch(h, 29);
    expect(await housekeeping(h).idlePause()).toBeGreaterThanOrEqual(1);
    expect((await searchRow(h.ambaron.db, searchId))?.status).toBe("paused");
    const [mail] = sentTo(h, email);
    expect(mail?.subject).toBe(mailSubject("paused", 0));
    expect(mail?.text).toContain(pausedLead(28));
    expect(mail?.html).toContain("/mail-resume/");
    // Paused once: the next pass sends nothing more.
    await housekeeping(h).idlePause();
    expect(sentTo(h, email)).toHaveLength(1);
    expect(customerId).toBeTruthy();
  });

  it("leaves a search whose customer clicked, visited or changed it within the 28 days", async () => {
    const h = mailHarness();
    const young = await quietSearch(h, 20);
    const visited = await quietSearch(h, 40);
    await markMailActive(h.ambaron.db, visited.customerId, new Date(h.clock.now().getTime() - DAY));
    await housekeeping(h).idlePause();
    expect((await searchRow(h.ambaron.db, young.searchId))?.status).toBe("active");
    expect((await searchRow(h.ambaron.db, visited.searchId))?.status).toBe("active");
    expect(sentTo(h, young.email)).toHaveLength(0);
    expect(sentTo(h, visited.email)).toHaveLength(0);
  });

  it("leaves a customer Ambaron texts, and one whose search's emails are stopped", async () => {
    const h = mailHarness();
    const texted = await quietSearch(h, 40);
    await housekeeping(h, TEXT_ALWAYS).idlePause();
    expect((await searchRow(h.ambaron.db, texted.searchId))?.status).toBe("active");

    const stopped = await quietSearch(h, 40);
    await stopSearchMail(h.ambaron.db, {
      customerId: stopped.customerId,
      searchId: stopped.searchId,
      now: h.clock.now(),
    });
    await housekeeping(h).idlePause();
    expect((await searchRow(h.ambaron.db, stopped.searchId))?.status).toBe("active");
    expect(sentTo(h, stopped.email)).toHaveLength(0);
  });

  it("reaches a quiet email search behind a full batch of stopped and texted ones", async () => {
    const h = mailHarness();
    // A hundred older searches whose email is stopped, filtered out in SQL before the limit...
    for (let n = 0; n < 100; n += 1) {
      const stopped = await quietSearch(h, 300);
      await stopSearchMail(h.ambaron.db, {
        customerId: stopped.customerId,
        searchId: stopped.searchId,
        now: h.clock.now(),
      });
    }
    // ...and a hundred more of customers Ambaron texts, which only channelOf tells and the pass
    // pages past.
    const texted = new Set<string>();
    for (let n = 0; n < 100; n += 1) {
      texted.add((await quietSearch(h, 200)).customerId);
    }
    const quiet = await quietSearch(h, 40);
    const channelOf = async (customerId: string) =>
      texted.has(customerId) ? ("text" as const) : h.ambaron.channelOf(customerId);
    await housekeeping(h, channelOf).idlePause();
    expect((await searchRow(h.ambaron.db, quiet.searchId))?.status).toBe("paused");
    expect(sentTo(h, quiet.email)).toHaveLength(1);
  });

  it("plans no texted question for a customer reached by email", async () => {
    const h = mailHarness();
    const quiet = await quietSearch(h, 40);
    const sweep = new TimerSweep({
      db: h.ambaron.db,
      clock: h.clock,
      settings: { quietStartHour: 21, quietEndHour: 8, unaskedPerDay: 3 },
      ingest: (event) => h.ambaron.router.ingest(event),
      idle: { askDays: 14, pauseDays: 7 },
      channelOf: h.ambaron.channelOf,
      log: () => {},
    });
    await sweep.plan();
    const planned = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(timers).where(eq(timers.customerId, quiet.customerId)),
    );
    expect(planned).toHaveLength(0);
  });
});

describe("the reminder of a free quarter", () => {
  it("emails once for a credit about to lapse unstarted, and marks it reminded", async () => {
    const h = mailHarness();
    const { customerId, email } = await webCustomer(h.ambaron.db);
    // The reminder's window is read on the database's clock.
    const lapsesAt = new Date(Date.now() + 7 * DAY);
    const creditId = await systemRun(h.ambaron.db, async (tx) => {
      const [pass] = await tx
        .insert(passes)
        .values({
          customerId,
          provider: "stand-in",
          providerSessionId: `cs_mail_reminder_${customerId.slice(0, 8)}`,
          offeredAt: new Date(),
          status: "ended",
          endReason: "checkout_expired",
          endedAt: new Date(),
        })
        .returning({ id: passes.id });
      const [credit] = await tx
        .insert(passCredits)
        .values({ customerId, passId: String(pass?.id), grantedAt: new Date(), lapsesAt })
        .returning({ id: passCredits.id });
      return String(credit?.id);
    });
    expect(await housekeeping(h).creditReminders()).toBeGreaterThanOrEqual(1);
    const [mail] = sentTo(h, email);
    expect(mail?.subject).toBe(`Start your 90 days of ${PLAN_NAMES.plans.owner_small}`);
    expect(mail?.text).toContain(`${h.ambaron.config.PUBLIC_BASE_URL}/account`);
    const [credit] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(passCredits).where(eq(passCredits.id, creditId)),
    );
    expect(credit?.remindedAt).not.toBeNull();
    await housekeeping(h).creditReminders();
    expect(sentTo(h, email)).toHaveLength(1);
  });
});
