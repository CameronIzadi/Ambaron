// The Cars view of the account (docs/vehicles.md, "The page"), served by the whole app to a buyer
// signed in through the texted link: the list with Remove, adding by VIN (looked up, shown,
// confirmed) and by year, make and model, the limit, and the forms' token. The VIN decoder is the
// stand-in, whose answers are made up (src/vehicles/fake.ts); nothing here reaches vPIC.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  atLimitLine,
  CARS_LEAD,
  CARS_MODEL_NOT_LISTED,
  CARS_NONE,
  countLine,
  problemLine,
} from "../src/account/cars-pages.js";
import { customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { escapeHtml } from "../src/site/html.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import { FAKE_VINS } from "../src/vehicles/fake.js";
import { freshDatabase, type Harness, harness, replyOnce, type TestDatabase } from "./helpers.js";

let database: TestDatabase;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const COOKIE = "__Host-ambaron_session";
/** The harness's clock is in 2026, so the latest model year taken is 2027. */
const LATEST = 2027;

let phones = 0;
function newUsPhone(): string {
  phones += 1;
  return `+1203555${String(phones).padStart(4, "0")}`;
}

function form(fields: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

interface Buyer {
  h: Harness;
  cookie: string;
  token: string;
  phone: string;
}

/** A buyer made by texting, signed in through the texted link, with the form token of the session. */
async function signedIn(settings: Record<string, string> = {}): Promise<Buyer> {
  const h = harness(database, { script: replyOnce("Hi!"), settings });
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
  const html = await (
    await h.ambaron.http.request("/account/vehicles", { headers: { cookie } })
  ).text();
  const token = /name="form" value="([0-9a-f]{64})"/.exec(html)?.[1] ?? "";
  expect(token).not.toBe("");
  return { h, cookie, token, phone };
}

async function get(buyer: Buyer, path: string): Promise<Response> {
  return buyer.h.ambaron.http.request(path, { headers: { cookie: buyer.cookie } });
}

async function post(buyer: Buyer, path: string, fields: Record<string, string>): Promise<Response> {
  const sent = form({ form: buyer.token, ...fields });
  return buyer.h.ambaron.http.request(path, {
    ...sent,
    headers: { ...(sent.headers as Record<string, string>), cookie: buyer.cookie },
  });
}

async function view(buyer: Buyer): Promise<string> {
  const response = await get(buyer, "/account/vehicles");
  expect(response.status).toBe(200);
  return response.text();
}

/** The names of the cars on the view's list, in order. */
function carNames(html: string): string[] {
  return [
    ...html.matchAll(
      /<div class="kt-account__way kt-account__way--plain">\s*<div class="kt-account__text">\s*<p class="kt-account__name">([^<]*)<\/p>/g,
    ),
  ].map((m) => String(m[1]));
}

function carIds(html: string): string[] {
  return [...html.matchAll(/name="car" value="([0-9a-f-]{36})"/g)].map((m) => String(m[1]));
}

describe("the Cars view", () => {
  it("is a private page in the account's frame, with its item marked, no script and the two ways to add", async () => {
    const buyer = await signedIn();
    const response = await get(buyer, "/account/vehicles");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const html = await response.text();
    expect(html).toContain("<title>Your vehicles | Ambaron</title>");
    expect(html).toContain('<h1 class="kt-account__title" id="account-title">Vehicles</h1>');
    expect(html).toContain('<a href="/account/vehicles" aria-current="page">');
    expect(html.match(/aria-current="page"/g)?.length).toBeGreaterThan(0);
    expect(html).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i);
    for (const address of [...html.matchAll(/\s(?:href|src|action)="([^"]*)"/g)].map((m) =>
      String(m[1]),
    )) {
      expect(address).toMatch(/^\/(?!\/)/);
    }
    expect(html).toContain(CARS_LEAD);
    expect(html).toContain(CARS_NONE);
    expect(html).toContain(escapeHtml(countLine(0, 5)));
    expect(html).toContain('action="/account/vehicles/vin#add-vin"');
    expect(html).toContain(
      '<form class="kt-account__carform" method="get" action="/account/vehicles/add">',
    );
    // The stand-in's makes, for cars, multipurpose vehicles and trucks together, as suggestions.
    expect(html).toContain('<datalist id="car-makes">');
    for (const make of ["FORD", "HONDA", "JEEP", "RAM", "TESLA"]) {
      expect(html).toContain(`<option value="${make}"></option>`);
    }
    // Only the household's cars: never a search or a listing.
    const main = html.slice(
      html.indexOf('<div class="kt-account__main">'),
      html.indexOf("</main>"),
    );
    expect(main).not.toMatch(/search|listing/i);
  });

  it("adds a car by its VIN: looked up and shown first, kept only on the buyer's confirm", async () => {
    const buyer = await signedIn();
    const looked = await post(buyer, "/account/vehicles/vin", { vin: "1hgcm82653a004353" });
    expect(looked.status).toBe(200);
    const found = await looked.text();
    expect(found).toContain("<title>Is this your car? | Ambaron</title>");
    expect(found).toContain("2003 Honda Accord EX-V6");
    expect(found).toContain("Coupe");
    expect(found).toContain("Gasoline");
    expect(found).toContain(`<input type="hidden" name="vin" value="${FAKE_VINS.accord}">`);
    expect(found).toContain('<a class="kt-account__back" href="/account/vehicles">');
    expect(carNames(await view(buyer))).toEqual([]);

    const kept = await post(buyer, "/account/vehicles/vin/confirm", { vin: FAKE_VINS.accord });
    expect(kept.status).toBe(303);
    expect(kept.headers.get("location")).toBe("/account/vehicles");
    const html = await view(buyer);
    expect(carNames(html)).toEqual(["2003 Honda Accord EX-V6"]);
    expect(html).toContain(`VIN ${FAKE_VINS.accord}`);
    expect(html).toContain(escapeHtml(countLine(1, 5)));
    // One request: the confirm took the day's answer.
    expect(buyer.h.ambaron.fakeVins?.requests.filter((r) => r.startsWith("decode"))).toEqual([
      `decode ${FAKE_VINS.accord}`,
    ]);

    const again = await post(buyer, "/account/vehicles/vin/confirm", { vin: FAKE_VINS.accord });
    expect(again.status).toBe(409);
    expect(await again.text()).toContain(problemLine("already_kept", LATEST));
  });

  it("says what is wrong with a VIN, keeps the typed words in the field, and keeps nothing", async () => {
    const buyer = await signedIn();
    const cases: [string, Parameters<typeof problemLine>[0], number][] = [
      ["1HGCM82653A00435", "vin_length", 400],
      ["1HGCM82653A0O4353", "vin_letters_ioq", 400],
      ["1HGCM82653A0043#3", "vin_characters", 400],
      ["1HGCM82633A004353", "vin_check_digit", 400],
      [FAKE_VINS.noDetail, "not_decoded", 400],
    ];
    for (const [vin, problem, status] of cases) {
      const response = await post(buyer, "/account/vehicles/vin", { vin });
      expect(response.status, vin).toBe(status);
      const html = await response.text();
      expect(html, vin).toContain(escapeHtml(problemLine(problem, LATEST)));
      expect(html, vin).toContain(`value="${escapeHtml(vin)}"`);
      expect(html, vin).toContain('aria-invalid="true"');
    }
    const marked = await post(buyer, "/account/vehicles/vin", { vin: '"><b>x</b>' });
    const html = await marked.text();
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("&quot;&gt;&lt;b&gt;x&lt;/b&gt;");
    expect(carNames(await view(buyer))).toEqual([]);
  });

  it("says when VINs cannot be looked up, and offers the other way", async () => {
    const buyer = await signedIn();
    buyer.h.ambaron.fakeVins?.failNext();
    const response = await post(buyer, "/account/vehicles/vin", { vin: FAKE_VINS.rav4 });
    expect(response.status).toBe(503);
    expect(await response.text()).toContain(escapeHtml(problemLine("decoder_unavailable", LATEST)));
  });

  it("adds a car by year, make and model, offering the decoder's models and a way to type one", async () => {
    const buyer = await signedIn();
    const step = await get(buyer, "/account/vehicles/add?year=2019&make=honda");
    expect(step.status).toBe(200);
    const html = await step.text();
    expect(html).toContain('<h1 class="kt-account__title" id="account-title">2019 Honda</h1>');
    expect(html).toContain('<select id="car-model" name="model" required>');
    for (const model of ["Accord", "Civic", "CR-V", "Pilot"]) {
      expect(html).toContain(`<option value="${model}">${model}</option>`);
    }
    expect(html).toContain('<input type="hidden" name="make" value="HONDA">');
    expect(html).toContain(
      `href="/account/vehicles/add?year=2019&amp;make=HONDA&amp;typed=1">${CARS_MODEL_NOT_LISTED}</a>`,
    );
    const typed = await (
      await get(buyer, "/account/vehicles/add?year=2019&make=HONDA&typed=1")
    ).text();
    expect(typed).toContain('<input type="text" id="car-model" name="model"');
    expect(typed).not.toContain("<select");

    const kept = await post(buyer, "/account/vehicles/add", {
      year: "2019",
      make: "HONDA",
      model: "CR-V",
    });
    expect(kept.status).toBe(303);
    const list = await view(buyer);
    expect(carNames(list)).toEqual(["2019 Honda CR-V"]);
    expect(list).toContain("Added by year, make, and model");
  });

  it("takes an older car or an unlisted make in the buyer's own words", async () => {
    const buyer = await signedIn();
    const old = await (await get(buyer, "/account/vehicles/add?year=1972&make=Ford")).text();
    expect(old).toContain('<input type="text" id="car-model" name="model"');
    await post(buyer, "/account/vehicles/add", { year: "1972", make: "Ford", model: "Mustang" });
    buyer.h.clock.advanceMinutes(1);
    const lotus = await (await get(buyer, "/account/vehicles/add?year=2018&make=Lotus")).text();
    expect(lotus).toContain('<input type="text" id="car-model" name="model"');
    await post(buyer, "/account/vehicles/add", { year: "2018", make: "Lotus", model: "Evora" });
    expect(carNames(await view(buyer))).toEqual(["1972 Ford Mustang", "2018 Lotus Evora"]);
  });

  it("says what is wrong with a typed year, make or model", async () => {
    const buyer = await signedIn();
    for (const [query, problem] of [
      ["year=19&make=Honda", "year"],
      [`year=${LATEST + 1}&make=Honda`, "year"],
      ["year=2019&make=", "make"],
      [`year=2019&make=${"x".repeat(61)}`, "make"],
    ] as const) {
      const response = await get(buyer, `/account/vehicles/add?${query}`);
      expect(response.status, query).toBe(400);
      const html = await response.text();
      expect(html, query).toContain(escapeHtml(problemLine(problem, LATEST)));
      expect(html, query).toContain("<title>Your vehicles | Ambaron</title>");
    }
    const model = await post(buyer, "/account/vehicles/add", {
      year: "1980",
      make: "Volvo",
      model: "y".repeat(61),
    });
    expect(model.status).toBe(400);
    const html = await model.text();
    expect(html).toContain(escapeHtml(problemLine("model", LATEST)));
    expect(html).toContain('aria-invalid="true" aria-describedby="model-problem"');
    expect(carNames(await view(buyer))).toEqual([]);
  });

  it("removes a car, and only the buyer's own", async () => {
    const mine = await signedIn();
    const theirs = await signedIn();
    await post(theirs, "/account/vehicles/vin/confirm", { vin: FAKE_VINS.rav4 });
    const [theirCar] = carIds(await view(theirs));
    await post(mine, "/account/vehicles/vin/confirm", { vin: FAKE_VINS.cx5 });
    const [myCar] = carIds(await view(mine));
    const wrong = await post(mine, "/account/vehicles/remove", { car: String(theirCar) });
    expect(wrong.status).toBe(303);
    expect(carNames(await view(theirs))).toEqual(["2021 Toyota RAV4 XLE"]);
    const removed = await post(mine, "/account/vehicles/remove", { car: String(myCar) });
    expect(removed.status).toBe(303);
    expect(removed.headers.get("location")).toBe("/account/vehicles");
    expect(carNames(await view(mine))).toEqual([]);
  });

  it("refuses every form without the session's token, back to the Cars view, and changes nothing", async () => {
    const buyer = await signedIn();
    for (const [path, fields] of [
      ["/account/vehicles/vin", { vin: FAKE_VINS.accord }],
      ["/account/vehicles/vin/confirm", { vin: FAKE_VINS.accord }],
      ["/account/vehicles/add", { year: "2019", make: "Honda", model: "Civic" }],
      ["/account/vehicles/remove", { car: "00000000-0000-0000-0000-000000000000" }],
    ] as const) {
      const sent = form({ form: "0".repeat(64), ...fields });
      const response = await buyer.h.ambaron.http.request(path, {
        ...sent,
        headers: { ...(sent.headers as Record<string, string>), cookie: buyer.cookie },
      });
      expect(response.status, path).toBe(403);
      const html = await response.text();
      expect(html, path).toContain("Nothing was changed");
      expect(html, path).toContain('href="/account/vehicles">Go back and try again');
    }
    expect(carNames(await view(buyer))).toEqual([]);
    expect(buyer.h.ambaron.fakeVins?.calls ?? 0).toBeLessThanOrEqual(3);
  });
});

describe("the limit on the Cars view", () => {
  it("says the plan holds no more, hides the ways to add, and refuses an add", async () => {
    const buyer = await signedIn({ CARS_MAX_FREE: "1" });
    await post(buyer, "/account/vehicles/vin/confirm", { vin: FAKE_VINS.model3 });
    const html = await view(buyer);
    expect(carNames(html)).toEqual(["2020 Tesla Model 3"]);
    expect(html).toContain(escapeHtml(atLimitLine(1, false)));
    expect(html).toContain("You can add up to 1 vehicle. Remove one to add another.");
    // No bigger plan is named while none is on sale.
    expect(html).not.toContain("See plans");
    expect(html).not.toContain('id="car-vin"');
    expect(html).not.toContain('id="car-year"');
    const refused = await post(buyer, "/account/vehicles/add", {
      year: "1990",
      make: "Volvo",
      model: "240",
    });
    expect(refused.status).toBe(409);
    expect(carNames(await view(buyer))).toEqual(["2020 Tesla Model 3"]);
  });

  it("names the plans that hold more only when they are on sale", () => {
    expect(atLimitLine(5, false)).toBe("You can add up to 5 vehicles. Remove one to add another.");
    expect(atLimitLine(5, true)).toBe(
      "You can add up to 5 vehicles. Remove one to add another, or see the plans that let you add more.",
    );
  });
});

describe("the limit follows the plan the buyer has (Entitlements.carsMax)", () => {
  /** Puts the buyer on a plan, as the payment provider's word would. */
  async function onPlan(buyer: Buyer, plan: "owner_small" | "owner_household"): Promise<void> {
    const scope = await buyer.h.scopeFor(buyer.phone);
    await systemRun(buyer.h.ambaron.db, (tx) =>
      tx.update(customers).set({ plan }).where(eq(customers.id, scope.customerId)),
    );
  }

  /** Adds `count` typed cars, a minute apart; two alike are two cars. */
  async function addTyped(buyer: Buyer, count: number): Promise<number[]> {
    const statuses: number[] = [];
    for (let i = 0; i < count; i += 1) {
      buyer.h.clock.advanceMinutes(1);
      const response = await post(buyer, "/account/vehicles/add", {
        year: "2019",
        make: "HONDA",
        model: "CR-V",
      });
      statuses.push(response.status);
    }
    return statuses;
  }

  it("keeps five cars on the free plan and five on the plan for more cars, by default", async () => {
    const free = await signedIn();
    const household = await signedIn();
    await onPlan(household, "owner_household");
    for (const buyer of [free, household]) {
      expect(await addTyped(buyer, 6)).toEqual([303, 303, 303, 303, 303, 409]);
      const html = await view(buyer);
      expect(carNames(html)).toHaveLength(5);
      expect(html).toContain(escapeHtml(atLimitLine(5, false)));
    }
  });

  it("holds a free buyer to the free limit and a paying one to the plan's", async () => {
    const settings = { CARS_MAX_FREE: "1", CARS_MAX_OWNER_HOUSEHOLD: "3" };
    const free = await signedIn(settings);
    const household = await signedIn(settings);
    await onPlan(household, "owner_household");
    expect(await addTyped(free, 2)).toEqual([303, 409]);
    expect(await view(free)).toContain(escapeHtml(atLimitLine(1, false)));
    expect(await addTyped(household, 4)).toEqual([303, 303, 303, 409]);
    const full = await view(household);
    expect(carNames(full)).toHaveLength(3);
    expect(full).toContain(escapeHtml(atLimitLine(3, false)));
  });

  it("points to the plans at the limit only when the owner plan is on sale and holds more", async () => {
    const free = await signedIn({ CARS_MAX_FREE: "1", OWNER_SALES: "on" });
    await addTyped(free, 1);
    const html = await view(free);
    expect(html).toContain(escapeHtml(atLimitLine(1, true)));
    expect(html).toContain('<a class="kt-link" href="/pricing">See plans</a>');
    // At the most any plan holds, no plan holds more, so the line names none.
    const most = await signedIn({ OWNER_SALES: "on" });
    await onPlan(most, "owner_household");
    await addTyped(most, 5);
    const top = await view(most);
    expect(top).toContain(escapeHtml(atLimitLine(5, false)));
    expect(top).not.toContain("See plans");
  });
});
