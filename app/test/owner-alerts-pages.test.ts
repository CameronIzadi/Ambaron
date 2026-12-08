// The vehicle alerts on the website (docs/owner-alerts.md, "The Vehicles view" and "The stop
// link"), served by the whole app to a buyer signed in through the texted link: each saved
// vehicle's recalls, renewal dates and typical price on the Vehicles view, the page that sets or
// clears a renewal date, the ZIP code, and the page behind a vehicle email's stop link. The VIN
// decoder is the stand-in; nothing here reaches NHTSA or the listings provider.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { vehicleAlertPrefs, vehicleWatch } from "../src/db/schema/ownership.js";
import { customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { vehicleStopLink } from "../src/owner-alerts/mail.js";
import {
  priceLine,
  recallsListedLine,
  VEHICLE_STOP_WORDS,
  VEHICLES_ALERT_WORDS,
} from "../src/owner-alerts/wording.js";
import { escapeHtml } from "../src/site/html.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import { freshDatabase, type Harness, harness, replyOnce, type TestDatabase } from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const COOKIE = "__Host-ambaron_session";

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

interface Owner {
  h: Harness;
  cookie: string;
  token: string;
  customerId: string;
  carId: string;
}

/** An owner signed in through the texted link, with one vehicle added by year, make and model. */
async function signedInWithCar(): Promise<Owner> {
  const h = harness(database, { script: replyOnce("Hi!") });
  const phone = newUsPhone();
  await h.text(phone, "hello");
  await h.ambaron.http.request("/signin", form({ phone }));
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
  const first = await (
    await h.ambaron.http.request("/account/vehicles", { headers: { cookie } })
  ).text();
  const token = /name="form" value="([0-9a-f]{64})"/.exec(first)?.[1] ?? "";
  const scope = await h.scopeFor(phone);
  const owner = { h, cookie, token, customerId: scope.customerId, carId: "" };
  const added = await post(owner, "/account/vehicles/add", {
    year: "2019",
    make: "Honda",
    model: "CR-V",
  });
  expect(added.status).toBe(303);
  const html = await view(owner);
  owner.carId = /name="car" value="([0-9a-f-]{36})"/.exec(html)?.[1] ?? "";
  expect(owner.carId).not.toBe("");
  return owner;
}

async function get(owner: Owner, path: string): Promise<Response> {
  return owner.h.ambaron.http.request(path, { headers: { cookie: owner.cookie } });
}

async function post(owner: Owner, path: string, fields: Record<string, string>): Promise<Response> {
  const sent = form({ form: owner.token, ...fields });
  return owner.h.ambaron.http.request(path, {
    ...sent,
    headers: { ...(sent.headers as Record<string, string>), cookie: owner.cookie },
  });
}

async function view(owner: Owner): Promise<string> {
  const response = await get(owner, "/account/vehicles");
  expect(response.status).toBe(200);
  return response.text();
}

describe("the Vehicles view's alerts", () => {
  it("shows each vehicle's recalls, renewal dates and typical price, as a private page with no script", async () => {
    const owner = await signedInWithCar();
    const response = await get(owner, "/account/vehicles");
    expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    const html = await response.text();
    expect(html).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i);
    expect(html).toContain(escapeHtml(VEHICLES_ALERT_WORDS.sectionLead));
    expect(html).toContain(">2019 Honda CR-V</h2>");
    expect(html).toContain(escapeHtml(VEHICLES_ALERT_WORDS.recallsNotYet));
    expect(html.split(VEHICLES_ALERT_WORDS.renewalNotSet)).toHaveLength(3);
    expect(html).toContain(escapeHtml(VEHICLES_ALERT_WORDS.priceNoZip));
    expect(html).toContain('href="https://www.nhtsa.gov/recalls" rel="noreferrer"');
    expect(html).toContain(
      `href="/account/vehicles/renewal?car=${owner.carId}&amp;kind=registration"`,
    );
    expect(html).not.toContain(escapeHtml(VEHICLES_ALERT_WORDS.emailsOff));
    // Every other address on the page is the app's own.
    for (const address of [...html.matchAll(/\s(?:href|src|action)="([^"]*)"/g)]
      .map((m) => String(m[1]))
      .filter((one) => one !== "https://www.nhtsa.gov/recalls")) {
      expect(address).toMatch(/^\/(?!\/)/);
    }
  });

  it("shows what the passes stored: the campaigns NHTSA lists and the figure told last", async () => {
    const owner = await signedInWithCar();
    const at = owner.h.clock.now();
    await systemRun(owner.h.ambaron.db, (tx) =>
      tx.insert(vehicleWatch).values({
        carId: owner.carId,
        customerId: owner.customerId,
        recallsCheckedAt: at,
        recallsMatched: true,
        recallsListed: 2,
        valueCheckedAt: at,
        valueMedian: 21_437,
        valueCount: 42,
        valuePostal: "33130",
        valueRadius: 75,
        valueAt: at,
      }),
    );
    const html = await view(owner);
    expect(html).toContain(escapeHtml(recallsListedLine(2)));
    expect(html).toContain(
      escapeHtml(priceLine({ median: 21_437, count: 42, postal: "33130", radius: 75, at })),
    );
    expect(html).toContain("About $21,400");
  });
});

describe("a renewal date on the website", () => {
  it("sets a date on its own page, shows it on the view, and clears it", async () => {
    const owner = await signedInWithCar();
    const page = await get(owner, `/account/vehicles/renewal?car=${owner.carId}&kind=registration`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    const html = await page.text();
    expect(html).toContain('<a class="kt-account__back" href="/account/vehicles">');
    expect(html).toContain('type="date" id="renewal-date" name="date" required min="2026-11-13"');
    expect(html).not.toContain(VEHICLES_ALERT_WORDS.clear);

    const set = await post(owner, "/account/vehicles/renewal", {
      car: owner.carId,
      kind: "registration",
      date: "2027-03-15",
    });
    expect(set.status).toBe(303);
    expect(set.headers.get("location")).toBe("/account/vehicles");
    expect(await view(owner)).toContain("Due March 15, 2027.");

    const again = await (
      await get(owner, `/account/vehicles/renewal?car=${owner.carId}&kind=registration`)
    ).text();
    expect(again).toContain('value="2027-03-15"');
    expect(again).toContain(`>${VEHICLES_ALERT_WORDS.clear}</button>`);

    const cleared = await post(owner, "/account/vehicles/renewal/clear", {
      car: owner.carId,
      kind: "registration",
    });
    expect(cleared.status).toBe(303);
    expect((await view(owner)).split(VEHICLES_ALERT_WORDS.renewalNotSet)).toHaveLength(3);
  });

  it("refuses a passed date with its line, and goes back to the view for a vehicle not the owner's", async () => {
    const owner = await signedInWithCar();
    const refused = await post(owner, "/account/vehicles/renewal", {
      car: owner.carId,
      kind: "insurance",
      date: "2026-01-01",
    });
    expect(refused.status).toBe(400);
    const html = await refused.text();
    expect(html).toContain(escapeHtml(VEHICLES_ALERT_WORDS.dateProblem));
    expect(html).toContain('aria-invalid="true"');

    const other = await signedInWithCar();
    const theirs = await get(owner, `/account/vehicles/renewal?car=${other.carId}&kind=insurance`);
    expect(theirs.status).toBe(303);
    const posted = await post(owner, "/account/vehicles/renewal", {
      car: other.carId,
      kind: "insurance",
      date: "2027-03-15",
    });
    expect(posted.status).toBe(303);
    expect(await view(other)).not.toContain("Due March 15, 2027.");
  });

  it("refuses a form without the session's token", async () => {
    const owner = await signedInWithCar();
    const refused = await post(owner, "/account/vehicles/renewal", {
      form: "0".repeat(64),
      car: owner.carId,
      kind: "insurance",
      date: "2027-03-15",
    });
    expect(refused.status).toBe(403);
  });
});

describe("the ZIP code", () => {
  it("sets five digits, refuses anything else with its line, and clears with an empty field", async () => {
    const owner = await signedInWithCar();
    const refused = await post(owner, "/account/vehicles/zip", { zip: "3310" });
    expect(refused.status).toBe(400);
    const html = await refused.text();
    expect(html).toContain(escapeHtml(VEHICLES_ALERT_WORDS.zipProblem));
    expect(html).toContain('value="3310"');

    expect((await post(owner, "/account/vehicles/zip", { zip: " 33101 " })).status).toBe(303);
    expect(await view(owner)).toContain(
      'name="zip" inputmode="numeric" maxlength="10" autocomplete="postal-code" value="33101"',
    );
    expect((await post(owner, "/account/vehicles/zip", { zip: "" })).status).toBe(303);
    const [prefs] = await systemRun(owner.h.ambaron.db, (tx) =>
      tx.select().from(vehicleAlertPrefs).where(eq(vehicleAlertPrefs.customerId, owner.customerId)),
    );
    expect(prefs?.postalCode).toBeNull();
  });
});

describe("a vehicle email's stop link", () => {
  it("changes nothing when opened, stops vehicle emails on its button, and the owner turns them back on", async () => {
    const owner = await signedInWithCar();
    const link = vehicleStopLink("https://ambaron.test", owner.h.ambaron.vault, owner.customerId);
    const path = new URL(link).pathname;
    const opened = await owner.h.ambaron.http.request(path);
    expect(opened.status).toBe(200);
    expect(opened.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    const page = await opened.text();
    expect(page).toContain(escapeHtml(VEHICLE_STOP_WORDS.button));
    expect(page).toContain(escapeHtml(VEHICLE_STOP_WORDS.allButton));
    expect(page).not.toContain(owner.customerId);
    expect(await view(owner)).not.toContain(escapeHtml(VEHICLES_ALERT_WORDS.emailsOff));

    // A mail program's one-click POST: from no site, with no cookie, and "what" left out.
    const pressed = await owner.h.ambaron.http.request(
      path,
      form({ "List-Unsubscribe": "One-Click" }),
    );
    expect(pressed.status).toBe(200);
    expect(await pressed.text()).toContain(escapeHtml(VEHICLE_STOP_WORDS.stopped));
    expect(await view(owner)).toContain(escapeHtml(VEHICLES_ALERT_WORDS.emailsOff));
    const [customer] = await systemRun(owner.h.ambaron.db, (tx) =>
      tx
        .select({ mailOffAt: customers.mailOffAt })
        .from(customers)
        .where(eq(customers.id, owner.customerId)),
    );
    expect(customer?.mailOffAt).toBeNull();

    expect((await post(owner, "/account/vehicles/emails", {})).status).toBe(303);
    expect(await view(owner)).not.toContain(escapeHtml(VEHICLES_ALERT_WORDS.emailsOff));
  });

  it("stops all email on the second button, and finds nothing for a token that does not check", async () => {
    const owner = await signedInWithCar();
    const path = new URL(
      vehicleStopLink("https://ambaron.test", owner.h.ambaron.vault, owner.customerId),
    ).pathname;
    const pressed = await owner.h.ambaron.http.request(path, form({ what: "all" }));
    expect(pressed.status).toBe(200);
    const [customer] = await systemRun(owner.h.ambaron.db, (tx) =>
      tx
        .select({ mailOffAt: customers.mailOffAt })
        .from(customers)
        .where(eq(customers.id, owner.customerId)),
    );
    expect(customer?.mailOffAt).not.toBeNull();

    const forged = `${path.slice(0, -4)}0000`;
    expect((await owner.h.ambaron.http.request(forged)).status).toBe(404);
    expect((await owner.h.ambaron.http.request(forged, form({ what: "all" }))).status).toBe(404);
    expect((await owner.h.ambaron.http.request("/vehicle-mail-stop/nothing")).status).toBe(404);
  });
});
