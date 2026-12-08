// The alerts about saved vehicles (docs/owner-alerts.md): recalls NHTSA lists for a saved
// vehicle's model year, make and model, reminders before the renewal dates the owner added, and
// the typical asking price of similar vehicles for sale, each told once, by email or to a member by
// text, under the same limits as every unasked message. The recalls provider and the listings desk
// are stand-ins, and every customer, address and vehicle is made up.

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEXT_ALWAYS } from "../src/alerts/channel.js";
import { mailSubject } from "../src/alerts/mail.js";
import { stopAllMail } from "../src/alerts/mail-store.js";
import {
  vehicleRecallCampaigns,
  vehicleRenewals,
  vehicleWatch,
} from "../src/db/schema/ownership.js";
import { householdCars } from "../src/db/schema/vehicles.js";
import { actions, customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import type { ListingDesk } from "../src/listings/desk.js";
import { readVehicleStopToken, VEHICLE_MAIL_STOP_PATH } from "../src/owner-alerts/mail.js";
import {
  movedEnough,
  newsOf,
  type OwnerAlertSettings,
  OwnerAlerts,
  stopVehicleMail,
} from "../src/owner-alerts/owner.js";
import { NHTSA_RECALLS_URL, OWNER_ALERT_WORDS } from "../src/owner-alerts/wording.js";
import { RecallDesk } from "../src/recalls/desk.js";
import type { RecallAnswer, RecallProvider } from "../src/recalls/types.js";
import { DEFAULT_PACING } from "../src/timers/pacing.js";
import { freshDatabase, type Harness, harness, type TestDatabase } from "./helpers.js";
import { activeSearch, webCustomer } from "./watch-mail-fixtures.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const POSTAL = "100 Example Street, Miami, FL 33101";

const SETTINGS: OwnerAlertSettings = {
  VEHICLE_RECALLS_EVERY_DAYS: 7,
  VEHICLE_RECALLS_FIRST: "summary",
  VEHICLE_RECALLS_TELL: "all",
  VEHICLE_RECALL_LOOKUPS_PER_PASS: 25,
  VEHICLE_RENEWAL_DAYS: [30, 7],
  VEHICLE_VALUE_EVERY_DAYS: 30,
  VEHICLE_VALUE_MIN_DOLLARS: 500,
  VEHICLE_VALUE_MIN_PERCENT: 3,
  VEHICLE_VALUE_RADIUS_MILES: 75,
  VEHICLE_VALUE_LOOKUPS_PER_PASS: 20,
  VEHICLE_ALERT_MAIL_TO_MEMBERS: "off",
  UNASKED_TEXTS_PER_DAY: 3,
};

function record(campaign: string, reported: string, park = false): Record<string, unknown> {
  return {
    NHTSACampaignNumber: campaign,
    parkIt: park,
    parkOutSide: false,
    ReportReceivedDate: reported,
    Summary: "never read",
  };
}

/** A recalls provider whose answer the test sets, counting its calls. */
function provider(): RecallProvider & { answer: RecallAnswer | Error; calls: number } {
  const stub = {
    name: "stub",
    calls: 0,
    answer: { kind: "records", records: [] } as RecallAnswer | Error,
    async byVehicle() {
      stub.calls += 1;
      if (stub.answer instanceof Error) {
        throw stub.answer;
      }
      return stub.answer;
    },
  };
  return stub;
}

/** A listings desk with only the price statistics, answering what the test sets. */
function prices() {
  const stub = {
    calls: 0,
    answer: { count: 40, median: 20_000 } as { count: number; median: number | null } | Error,
    async priceStats() {
      stub.calls += 1;
      if (stub.answer instanceof Error) {
        throw stub.answer;
      }
      return stub.answer;
    },
  };
  return stub;
}

interface Rig {
  h: Harness;
  alerts: OwnerAlerts;
  recalls: ReturnType<typeof provider>;
  listings: ReturnType<typeof prices>;
}

function rig(
  over: Partial<OwnerAlertSettings> = {},
  channelOf?: Harness["ambaron"]["channelOf"],
): Rig {
  const h = harness(database, {
    mayTextFor: "wired",
    settings: { BUYER_MAIL: "stand-in", ALERT_MAIL_POSTAL_ADDRESS: POSTAL },
  });
  const recalls = provider();
  const listings = prices();
  const alerts = new OwnerAlerts({
    db: h.ambaron.db,
    clock: h.clock,
    outbox: h.ambaron.outbox,
    channelOf: channelOf ?? h.ambaron.channelOf,
    recalls: new RecallDesk({
      provider: recalls,
      clock: h.clock,
      dailyMax: 300,
      log: () => {},
    }),
    listings: listings as unknown as ListingDesk,
    settings: { ...SETTINGS, ...over },
    timers: { quietStartHour: 20, quietEndHour: 9, unaskedPerDay: 3 },
    pacing: DEFAULT_PACING,
  });
  return { h, alerts, recalls, listings };
}

async function savedCar(
  h: Harness,
  customerId: string,
  over: Partial<typeof householdCars.$inferInsert> = {},
): Promise<string> {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(householdCars)
      .values({
        customerId,
        modelYear: 2019,
        make: "HONDA",
        model: "CR-V",
        entered: "typed",
        ...over,
      })
      .returning({ id: householdCars.id }),
  );
  if (!row) {
    throw new Error("no car");
  }
  return row.id;
}

/** A texting member: their first text, then the Plus plan, which includes texting. */
async function textingMember(h: Harness, phone: string) {
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(customers).set({ plan: "owner_small" }).where(eq(customers.id, scope.customerId)),
  );
  return scope;
}

const mailTo = (h: Harness, email: string) =>
  (h.ambaron.fakeBuyerMail?.sent ?? []).filter((mail) => mail.to === email);

async function campaignsOf(h: Harness, carId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(vehicleRecallCampaigns)
      .where(eq(vehicleRecallCampaigns.carId, carId))
      .orderBy(vehicleRecallCampaigns.campaign),
  );
}

describe("recall alerts", () => {
  it("tells a vehicle's first lookup once, as a summary, by email with NHTSA's lookup and a stop of its own", async () => {
    const { h, alerts, recalls } = rig();
    const { customerId, email } = await webCustomer(h.ambaron.db);
    const carId = await savedCar(h, customerId);
    recalls.answer = {
      kind: "records",
      records: [record("19V000001", "05/12/2019"), record("21V000002", "01/02/2021", true)],
    };
    const pass = await alerts.pass();
    expect(pass.recallLookups).toBe(1);
    expect(pass.recallsTold).toBe(1);
    const [mail, ...rest] = mailTo(h, email);
    expect(rest).toHaveLength(0);
    expect(mail?.subject).toBe(mailSubject("vehicle_recall", 0));
    expect(mail?.text).toContain(
      "NHTSA, the federal safety agency, lists 2 safety recalls for 2019 Honda CR-V models.",
    );
    expect(mail?.text).toContain(OWNER_ALERT_WORDS.recallCaveat);
    expect(mail?.text).toContain(
      "Recall 21V000002, reported February 1, 2021, with a do-not-drive",
    );
    expect(mail?.text).toContain(NHTSA_RECALLS_URL);
    expect(mail?.text).toContain(OWNER_ALERT_WORDS.stopVehicle);
    expect(mail?.text).toContain(POSTAL);
    // Never says the owner's own vehicle is affected.
    expect(mail?.text).not.toMatch(/your (car|vehicle) (has|is affected|is recalled)/i);
    const stop = mail?.headers?.find((one) => one.name === "List-Unsubscribe")?.value ?? "";
    expect(stop).toContain(VEHICLE_MAIL_STOP_PATH);
    const token = stop.slice(
      stop.indexOf(VEHICLE_MAIL_STOP_PATH) + VEHICLE_MAIL_STOP_PATH.length,
      -1,
    );
    expect(readVehicleStopToken(h.ambaron.vault, token)).toBe(customerId);
    expect((await campaignsOf(h, carId)).map((row) => row.news)).toEqual(["told", "told"]);

    // A second pass, the lookup not yet due: nothing more is asked or told.
    await alerts.pass();
    expect(recalls.calls).toBe(1);
    expect(mailTo(h, email)).toHaveLength(1);
  });

  it("keeps the first lookup as the baseline when set to, and tells only a campaign listed later", async () => {
    const { h, alerts, recalls } = rig({ VEHICLE_RECALLS_FIRST: "baseline" });
    const { customerId, email } = await webCustomer(h.ambaron.db);
    const carId = await savedCar(h, customerId, { model: "Pilot" });
    recalls.answer = { kind: "records", records: [record("19V000011", "05/12/2019")] };
    await alerts.pass();
    expect(mailTo(h, email)).toHaveLength(0);
    expect((await campaignsOf(h, carId)).map((row) => row.news)).toEqual(["baseline"]);

    h.clock.advanceMinutes(8 * 24 * 60);
    recalls.answer = {
      kind: "records",
      records: [record("19V000011", "05/12/2019"), record("26V000012", "12/01/2026")],
    };
    await alerts.pass();
    const [mail] = mailTo(h, email);
    expect(mail?.text).toContain(
      "NHTSA, the federal safety agency, has listed a new safety recall for 2019 Honda Pilot models.",
    );
    expect(mail?.text).toContain("Recall 26V000012");
    expect(mail?.text).not.toContain("19V000011");
  });

  it("tells only a campaign with a warning when set to, keeping the rest on the page", () => {
    const warningOnly = {
      VEHICLE_RECALLS_FIRST: "summary",
      VEHICLE_RECALLS_TELL: "warning",
    } as const;
    expect(newsOf({ parkWarning: false }, false, warningOnly)).toBe("baseline");
    expect(newsOf({ parkWarning: true }, false, warningOnly)).toBe("pending");
    expect(newsOf({ parkWarning: false }, true, warningOnly)).toBe("pending");
  });

  it("writes nothing when a lookup could not be made, and marks a make NHTSA did not match", async () => {
    const { h, alerts, recalls } = rig();
    const { customerId, email } = await webCustomer(h.ambaron.db);
    const carId = await savedCar(h, customerId, { model: "Odyssey" });
    recalls.answer = new Error("down");
    await alerts.pass();
    const unwatched = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(vehicleWatch).where(eq(vehicleWatch.carId, carId)),
    );
    expect(unwatched[0]?.recallsCheckedAt ?? null).toBeNull();

    recalls.answer = { kind: "not_matched" };
    await alerts.pass();
    const [watch] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(vehicleWatch).where(eq(vehicleWatch.carId, carId)),
    );
    expect(watch?.recallsMatched).toBe(false);
    expect(watch?.recallsListed).toBeNull();
    expect(mailTo(h, email)).toHaveLength(0);
  });

  it("marks a vehicle no provider would take as not matched, and checks the vehicles behind it", async () => {
    const { h, alerts, recalls } = rig();
    const { customerId } = await webCustomer(h.ambaron.db);
    // Saved first, and before NHTSA's list starts: the desk refuses it as a bad query.
    const oldId = await savedCar(h, customerId, {
      modelYear: 1932,
      make: "FORD",
      model: "Model B",
    });
    h.clock.advanceMinutes(1);
    const newId = await savedCar(h, customerId, { model: "Passport" });
    recalls.answer = { kind: "records", records: [record("19V000031", "05/12/2019")] };
    const pass = await alerts.pass();
    expect(pass.recallLookups).toBe(1);
    expect(recalls.calls).toBe(1);
    const watched = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(vehicleWatch).where(eq(vehicleWatch.customerId, customerId)),
    );
    const old = watched.find((row) => row.carId === oldId);
    expect(old?.recallsCheckedAt).not.toBeNull();
    expect(old?.recallsMatched).toBe(false);
    expect(old?.recallsListed).toBeNull();
    expect(watched.find((row) => row.carId === newId)?.recallsListed).toBe(1);
    expect(await campaignsOf(h, oldId)).toHaveLength(0);

    // The next pass does not ask about it again until it is due.
    await alerts.pass();
    expect(recalls.calls).toBe(1);
  });

  it("says a do-not-drive or park-outside warning in a first lookup's text", async () => {
    const { h, alerts, recalls } = rig({}, TEXT_ALWAYS);
    const scope = await textingMember(h, "+15555550162");
    const carId = await savedCar(h, scope.customerId, { model: "Insight" });
    recalls.answer = {
      kind: "records",
      records: [record("19V000041", "05/12/2019"), record("21V000042", "01/02/2021", true)],
    };
    const before = h.messaging.sent.length;
    await alerts.pass();
    const sent = h.messaging.sent.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.message.body).toContain(
      "lists 2 safety recalls for 2019 Honda Insight models. At least one has a do-not-drive or park-outside warning, so check your VIN soon. A recall can apply to only some vehicles of a model year, so check your VIN with NHTSA's recall lookup.",
    );
    // Removed, so that this member is not texted by the later tests' passes on the same database.
    await systemRun(h.ambaron.db, (tx) =>
      tx.delete(householdCars).where(eq(householdCars.id, carId)),
    );
  });

  it("sends no alert text once the plan has no texting, after a downgrade between record and send", async () => {
    const h = harness(database, {
      mayTextFor: "wired",
      settings: { BUYER_MAIL: "stand-in", ALERT_MAIL_POSTAL_ADDRESS: POSTAL },
    });
    const scope = await textingMember(h, "+15555550163");
    const carId = await savedCar(h, scope.customerId, { model: "Fit" });
    const recalls = provider();
    recalls.answer = { kind: "records", records: [record("19V000051", "05/12/2019")] };
    const real = h.ambaron.outbox;
    // The plan ends after the text is recorded and before the outbox sends it.
    const outbox = {
      record: real.record.bind(real),
      dispatch: async (...args: Parameters<typeof real.dispatch>) => {
        await systemRun(h.ambaron.db, (tx) =>
          tx.update(customers).set({ plan: "free" }).where(eq(customers.id, scope.customerId)),
        );
        return real.dispatch(...args);
      },
    } as unknown as typeof real;
    const alerts = new OwnerAlerts({
      db: h.ambaron.db,
      clock: h.clock,
      outbox,
      channelOf: TEXT_ALWAYS,
      recalls: new RecallDesk({ provider: recalls, clock: h.clock, dailyMax: 300, log: () => {} }),
      listings: prices() as unknown as ListingDesk,
      settings: SETTINGS,
      timers: { quietStartHour: 20, quietEndHour: 9, unaskedPerDay: 3 },
      pacing: DEFAULT_PACING,
    });
    const before = h.messaging.sent.length;
    await alerts.pass();
    expect(h.messaging.sent.length).toBe(before);
    const texts = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ status: actions.status, payload: actions.payload })
        .from(actions)
        .where(and(eq(actions.customerId, scope.customerId), eq(actions.kind, "message.send"))),
    );
    // The alert's text, by its mark: the welcome's texts are this customer's too.
    const text = texts.find(
      (row) => (row.payload as { needs?: string } | undefined)?.needs === "texting",
    );
    expect(text).toBeDefined();
    expect(text?.status).toBe("failed");
    await systemRun(h.ambaron.db, (tx) =>
      tx.delete(householdCars).where(eq(householdCars.id, carId)),
    );
  });

  it("texts a member, waits through quiet hours, and drops news for one who said STOP", async () => {
    const { h, alerts, recalls } = rig({}, TEXT_ALWAYS);
    const scope = await textingMember(h, "+15555550161");
    const carId = await savedCar(h, scope.customerId, { model: "Civic" });
    recalls.answer = { kind: "records", records: [record("20V000021", "03/03/2020")] };
    const before = h.messaging.sent.length;
    // 01:00 in New York: quiet hours. Looked up, and the news waits.
    h.clock.advanceMinutes(15 * 60);
    await alerts.pass();
    expect(h.messaging.sent.length).toBe(before);
    expect((await campaignsOf(h, carId)).map((row) => row.news)).toEqual(["pending"]);

    h.clock.advanceMinutes(9 * 60);
    await alerts.pass();
    const sent = h.messaging.sent.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.message.body).toContain("lists 1 safety recall for 2019 Honda Civic models.");
    expect(sent[0]?.message.body).toContain("check your VIN with NHTSA's recall lookup");
    const [text] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select({ payload: actions.payload })
        .from(actions)
        .where(and(eq(actions.customerId, scope.customerId), eq(actions.kind, "message.send")))
        .orderBy(actions.createdAt),
    ).then((rows) => rows.slice(-1));
    expect((text?.payload as { unasked?: boolean } | undefined)?.unasked).toBe(true);

    // After STOP, a new campaign is dropped, never texted.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(customers)
        .set({ unaskedOffAt: h.clock.now() })
        .where(eq(customers.id, scope.customerId)),
    );
    h.clock.advanceMinutes(8 * 24 * 60);
    recalls.answer = {
      kind: "records",
      records: [record("20V000021", "03/03/2020"), record("26V000022", "12/01/2026")],
    };
    const later = h.messaging.sent.length;
    await alerts.pass();
    expect(h.messaging.sent.length).toBe(later);
    expect((await campaignsOf(h, carId)).map((row) => row.news)).toEqual(["told", "dropped"]);
  });

  it("drops vehicle news once vehicle emails are stopped, and holds an email recorded before the stop", async () => {
    const { h, alerts, recalls } = rig();
    const { customerId, email } = await webCustomer(h.ambaron.db);
    const carId = await savedCar(h, customerId, { model: "Accord" });
    expect(await stopVehicleMail(h.ambaron.db, customerId, h.clock.now())).toBe(true);
    recalls.answer = { kind: "records", records: [record("18V000031", "02/02/2018")] };
    await alerts.pass();
    expect(mailTo(h, email)).toHaveLength(0);
    expect((await campaignsOf(h, carId)).map((row) => row.news)).toEqual(["dropped"]);

    // Stopping all email holds them too.
    const other = await webCustomer(h.ambaron.db);
    await savedCar(h, other.customerId, { model: "Insight" });
    await stopAllMail(h.ambaron.db, other.customerId, h.clock.now());
    await alerts.pass();
    expect(mailTo(h, other.email)).toHaveLength(0);
  });
});

describe("renewal alerts", () => {
  async function renewal(h: Harness, customerId: string, carId: string, dueOn: string) {
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(vehicleRenewals).values({ customerId, carId, kind: "registration", dueOn }),
    );
  }

  it("reminds once at each step on the owner's clock, and nothing after the date", async () => {
    const { h, alerts } = rig({ VEHICLE_RECALL_LOOKUPS_PER_PASS: 0 });
    const { customerId, email } = await webCustomer(h.ambaron.db);
    const carId = await savedCar(h, customerId, { model: "Fit" });
    // The clock is 2026-11-13 at 10:00 in New York; due 30 days later.
    await renewal(h, customerId, carId, "2026-12-13");
    await alerts.pass();
    let mails = mailTo(h, email);
    expect(mails).toHaveLength(1);
    expect(mails[0]?.subject).toBe(mailSubject("vehicle_renewal", 0));
    expect(mails[0]?.text).toContain(
      "The registration for your 2019 Honda Fit is due for renewal on December 13, 2026 (in 30 days).",
    );
    expect(mails[0]?.text).toContain(OWNER_ALERT_WORDS.renewalNextMail);
    expect(mails[0]?.text).not.toMatch(/\$|fee|cost/i);
    await alerts.pass();
    expect(mailTo(h, email)).toHaveLength(1);

    h.clock.advanceMinutes(23 * 24 * 60);
    await alerts.pass();
    mails = mailTo(h, email);
    expect(mails).toHaveLength(2);
    expect(mails[1]?.text).toContain("in 7 days");

    // Past the date: nothing, until the owner adds the next one.
    h.clock.advanceMinutes(8 * 24 * 60);
    await alerts.pass();
    expect(mailTo(h, email)).toHaveLength(2);
  });

  it("tells the nearest step only, for a date added late", async () => {
    const { h, alerts } = rig({ VEHICLE_RECALL_LOOKUPS_PER_PASS: 0 });
    const { customerId, email } = await webCustomer(h.ambaron.db);
    const carId = await savedCar(h, customerId, { model: "HR-V" });
    await renewal(h, customerId, carId, "2026-11-16");
    await alerts.pass();
    const mails = mailTo(h, email);
    expect(mails).toHaveLength(1);
    expect(mails[0]?.text).toContain("in 3 days");
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(vehicleRenewals).where(eq(vehicleRenewals.carId, carId)),
    );
    expect(row?.toldDays).toBe(7);
  });

  it("sends nothing once the vehicle is removed", async () => {
    const { h, alerts } = rig({ VEHICLE_RECALL_LOOKUPS_PER_PASS: 0 });
    const { customerId, email } = await webCustomer(h.ambaron.db);
    const carId = await savedCar(h, customerId, { model: "Element" });
    await renewal(h, customerId, carId, "2026-12-13");
    await systemRun(h.ambaron.db, (tx) =>
      tx.delete(householdCars).where(eq(householdCars.id, carId)),
    );
    await alerts.pass();
    expect(mailTo(h, email)).toHaveLength(0);
  });
});

describe("value alerts", () => {
  it("shows the first figure on the page alone, and emails a move past both minimums", async () => {
    const { h, alerts, listings } = rig({ VEHICLE_RECALL_LOOKUPS_PER_PASS: 0 });
    const { customerId, email } = await webCustomer(h.ambaron.db);
    await activeSearch(h.ambaron.db, customerId, { postalCode: "33130" });
    const carId = await savedCar(h, customerId, { model: "Passport" });
    listings.answer = { count: 42, median: 20_040 };
    await alerts.pass();
    expect(mailTo(h, email)).toHaveLength(0);
    const watch = async () =>
      (
        await systemRun(h.ambaron.db, (tx) =>
          tx.select().from(vehicleWatch).where(eq(vehicleWatch.carId, carId)),
        )
      )[0];
    expect((await watch())?.valueMedian).toBe(20_040);
    expect((await watch())?.valuePostal).toBe("33130");

    // A small move a month later: looked up, nothing told, the figure told stays.
    h.clock.advanceMinutes(31 * 24 * 60);
    listings.answer = { count: 40, median: 20_300 };
    await alerts.pass();
    expect(mailTo(h, email)).toHaveLength(0);
    expect((await watch())?.valueMedian).toBe(20_040);

    // Past both minimums: told, and kept in place of the one before.
    h.clock.advanceMinutes(31 * 24 * 60);
    listings.answer = { count: 38, median: 21_390 };
    await alerts.pass();
    const [mail] = mailTo(h, email);
    expect(mail?.subject).toBe(mailSubject("vehicle_value", 0));
    expect(mail?.text).toContain(
      "The typical asking price of 2019 Honda Passport models for sale within 75 miles of 33130 is about $21,400, up from about $20,000 on November 13.",
    );
    expect(mail?.text).toContain("not an appraisal of your vehicle or an offer for it");
    expect((await watch())?.valueMedian).toBe(21_390);
    expect(listings.calls).toBe(3);
  });

  it("keeps nothing from too few listings or a failed lookup, and asks nothing with no ZIP code", async () => {
    const { h, alerts, listings } = rig({ VEHICLE_RECALL_LOOKUPS_PER_PASS: 0 });
    const lone = await webCustomer(h.ambaron.db);
    await savedCar(h, lone.customerId, { model: "Ridgeline" });
    const calls = listings.calls;
    await alerts.pass();
    // Other tests' vehicles may be due in the same database; this one has no ZIP code.
    const { customerId } = await webCustomer(h.ambaron.db);
    await activeSearch(h.ambaron.db, customerId, { postalCode: "33101" });
    const carId = await savedCar(h, customerId, { model: "Clarity" });
    listings.answer = { count: 4, median: 30_000 };
    await alerts.pass();
    let [watch] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(vehicleWatch).where(eq(vehicleWatch.carId, carId)),
    );
    expect(watch?.valueMedian ?? null).toBeNull();
    expect(watch?.valueCheckedAt).not.toBeNull();
    expect(listings.calls).toBeGreaterThan(calls);

    const failing = await webCustomer(h.ambaron.db);
    await activeSearch(h.ambaron.db, failing.customerId, { postalCode: "33101" });
    const failed = await savedCar(h, failing.customerId, { model: "Prelude" });
    listings.answer = new Error("down");
    await alerts.pass();
    [watch] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(vehicleWatch).where(eq(vehicleWatch.carId, failed)),
    );
    expect(watch?.valueCheckedAt ?? null).toBeNull();
  });

  it("counts a move only when it reaches both the dollars and the percent", () => {
    expect(movedEnough(20_000, 20_499, SETTINGS)).toBe(false);
    expect(movedEnough(20_000, 20_600, SETTINGS)).toBe(true);
    expect(movedEnough(10_000, 10_500, SETTINGS)).toBe(true);
    expect(movedEnough(40_000, 41_000, SETTINGS)).toBe(false);
    expect(movedEnough(40_000, 38_700, SETTINGS)).toBe(true);
  });
});

describe("the email at send time", () => {
  /** A vehicle email recorded as the pass records one, not yet sent. */
  async function recorded(h: Harness, customerId: string, carId: string): Promise<string> {
    const { allowMessageToCustomer } = await import("../src/agent/policy.js");
    return systemRun(h.ambaron.db, async (tx) => {
      const { action } = await h.ambaron.outbox.record(tx, {
        customerId,
        kind: "mail.send",
        idempotencyKey: `vehicle-test-${carId}`,
        payload: {
          kind: "vehicle_renewal",
          lead: "The registration for your 2019 Honda Fit is due for renewal on December 13, 2026 (in 30 days).",
          unasked: true,
          vehicle: { carId, lines: [OWNER_ALERT_WORDS.renewalNextMail], nhtsa: false },
        },
        status: "approved",
        grant: allowMessageToCustomer("a test"),
      });
      return action.id;
    });
  }

  async function statusOf(h: Harness, actionId: string) {
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx.select({ status: actions.status }).from(actions).where(eq(actions.id, actionId)),
    );
    return row?.status;
  }

  it("fails an email whose vehicle was removed, and holds one whose owner stopped vehicle emails", async () => {
    const { h } = rig();
    const { customerScope } = await import("../src/db/scope.js");
    const gone = await webCustomer(h.ambaron.db);
    const goneCar = await savedCar(h, gone.customerId, { model: "S2000" });
    const first = await recorded(h, gone.customerId, goneCar);
    await systemRun(h.ambaron.db, (tx) =>
      tx.delete(householdCars).where(eq(householdCars.id, goneCar)),
    );
    await h.ambaron.outbox.dispatch(customerScope(h.ambaron.db, gone.customerId), first);
    expect(await statusOf(h, first)).toBe("failed");
    expect(mailTo(h, gone.email)).toHaveLength(0);

    const stopped = await webCustomer(h.ambaron.db);
    const stoppedCar = await savedCar(h, stopped.customerId, { model: "CR-Z" });
    const second = await recorded(h, stopped.customerId, stoppedCar);
    await stopVehicleMail(h.ambaron.db, stopped.customerId, h.clock.now());
    await h.ambaron.outbox.dispatch(customerScope(h.ambaron.db, stopped.customerId), second);
    expect(await statusOf(h, second)).toBe("failed");
    expect(mailTo(h, stopped.email)).toHaveLength(0);

    // The stop of vehicle emails holds nothing else: an email of another kind still goes.
    const kept = await webCustomer(h.ambaron.db);
    const keptCar = await savedCar(h, kept.customerId, { model: "Fit" });
    const third = await recorded(h, kept.customerId, keptCar);
    await h.ambaron.outbox.dispatch(customerScope(h.ambaron.db, kept.customerId), third);
    expect(await statusOf(h, third)).toBe("sent");
    const [mail] = mailTo(h, kept.email);
    expect(mail?.html).toContain("Your vehicles");
    expect(mail?.text).toContain(OWNER_ALERT_WORDS.whyVehicle);
    expect(mail?.html).not.toContain("nhtsa.gov");
  });
});

describe("in housekeeping", () => {
  it("runs the passes with the app's own desks and channels: a saved vehicle's first lookup is told once", async () => {
    const h = harness(database, {
      settings: { BUYER_MAIL: "stand-in", ALERT_MAIL_POSTAL_ADDRESS: POSTAL },
    });
    const { customerId, email } = await webCustomer(h.ambaron.db);
    const carId = await savedCar(h, customerId, { model: "Pilot", modelYear: 2017 });
    h.ambaron.fakeRecalls?.setAnswer({ year: 2017, make: "HONDA", model: "Pilot" }, [
      record("17V123000", "05/12/2019"),
    ]);
    await h.ambaron.housekeeping();
    const [watch] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(vehicleWatch).where(eq(vehicleWatch.carId, carId)),
    );
    expect(watch).toMatchObject({ recallsMatched: true, recallsListed: 1 });
    expect(mailTo(h, email)).toHaveLength(1);
    // A second pass tells nothing again.
    await h.ambaron.housekeeping();
    expect(mailTo(h, email)).toHaveLength(1);
  });
});

describe("the dates", () => {
  it("counts days on the owner's clock", async () => {
    const { todayOn, daysBetween, stepFor } = await import("../src/owner-alerts/days.js");
    expect(todayOn(new Date("2026-12-08T03:00:00Z"), "America/New_York")).toBe("2026-12-07");
    expect(todayOn(new Date("2026-12-08T03:00:00Z"), "not a zone")).toBe("2026-12-07");
    expect(daysBetween("2026-12-07", "2027-01-06")).toBe(30);
    expect(stepFor(31, [30, 7])).toBeUndefined();
    expect(stepFor(30, [30, 7])).toBe(30);
    expect(stepFor(8, [30, 7])).toBe(30);
    expect(stepFor(0, [30, 7])).toBe(7);
    expect(stepFor(-1, [30, 7])).toBeUndefined();
  });
});
