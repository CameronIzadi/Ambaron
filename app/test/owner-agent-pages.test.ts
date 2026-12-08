// Step 4: owner agent (docs/owner-agent.md, "The Vehicles view"). The covered vehicles on the
// Vehicles view, served by the whole app to an owner signed in through the texted link: the marks,
// the form that chooses, its answers, and the year's savings line. Nothing reaches a provider.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { householdCars } from "../src/db/schema/vehicles.js";
import type { Plan } from "../src/db/schema.js";
import { customers } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { savingsSection } from "../src/owner-agent/pages.js";
import { COVERAGE_WORDS, SAVINGS_VIEW_WORDS } from "../src/owner-agent/wording.js";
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
  return `+1203557${String(phones).padStart(4, "0")}`;
}

function form(fields: [string, string][]): RequestInit {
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
  carIds: string[];
}

const CARS = [
  { modelYear: 2019, make: "Honda", model: "CR-V" },
  { modelYear: 2018, make: "Toyota", model: "Camry" },
  { modelYear: 2016, make: "Ford", model: "F-150" },
];

/** An owner on `plan`, signed in through the texted link, with `count` vehicles saved in order. */
async function signedIn(plan: Plan, count: number): Promise<Owner> {
  const h = harness(database, { script: replyOnce("Hi!") });
  const phone = newUsPhone();
  await h.text(phone, "hello");
  await h.ambaron.http.request("/signin", form([["phone", phone]]));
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
  const scope = await h.scopeFor(phone);
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(customers).set({ plan }).where(eq(customers.id, scope.customerId)),
  );
  const carIds: string[] = [];
  for (const [index, car] of CARS.slice(0, count).entries()) {
    const [row] = await scope.run((tx) =>
      tx
        .insert(householdCars)
        .values({
          customerId: scope.customerId,
          ...car,
          entered: "typed",
          createdAt: new Date(h.clock.now().getTime() + index * 60_000),
        })
        .returning({ id: householdCars.id }),
    );
    carIds.push(row?.id ?? "");
  }
  const owner = { h, cookie, token: "", customerId: scope.customerId, carIds };
  owner.token = /name="form" value="([0-9a-f]{64})"/.exec(await view(owner))?.[1] ?? "";
  return owner;
}

async function view(owner: Owner, path = "/account/vehicles"): Promise<string> {
  const response = await owner.h.ambaron.http.request(path, {
    headers: { cookie: owner.cookie },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
  return response.text();
}

async function choose(owner: Owner, carIds: string[], token = owner.token): Promise<Response> {
  const sent = form([["form", token], ...carIds.map((id): [string, string] => ["car", id])]);
  return owner.h.ambaron.http.request("/account/vehicles/coverage", {
    ...sent,
    headers: { ...(sent.headers as Record<string, string>), cookie: owner.cookie },
  });
}

/** Whether the view's checkbox for a vehicle is checked. */
function checked(html: string, carId: string): boolean {
  return new RegExp(`name="car" value="${carId}" checked`).test(html);
}

describe("the covered vehicles on the Vehicles view", () => {
  it("shows nothing of coverage on the free plan", async () => {
    const owner = await signedIn("free", 2);
    const html = await view(owner);
    expect(html).not.toContain(COVERAGE_WORDS.sectionName);
  });

  it("marks every saved vehicle covered when the plan covers them all, with no form", async () => {
    const owner = await signedIn("owner_small", 2);
    const html = await view(owner);
    expect(html).toContain(escapeHtml(COVERAGE_WORDS.leadAll("Plus", 2)));
    expect(html.split(COVERAGE_WORDS.covered("Plus"))).toHaveLength(3);
    expect(html).not.toContain('action="/account/vehicles/coverage');
    expect(html).not.toMatch(/<script|<style|\sstyle=|\son[a-z]+=/i);
  });

  it("lets the owner choose when more are saved than the plan covers, and keeps the choice", async () => {
    const owner = await signedIn("owner_small", 3);
    const [a, b, c] = owner.carIds as [string, string, string];
    let html = await view(owner);
    expect(html).toContain(escapeHtml(COVERAGE_WORDS.lead("Plus", 2, 3)));
    expect(html).toContain(escapeHtml(COVERAGE_WORDS.changeRule(30)));
    // By default, the vehicles saved first.
    expect([checked(html, a), checked(html, b), checked(html, c)]).toEqual([true, true, false]);
    expect(html).toContain(COVERAGE_WORDS.notCovered);

    const saved = await choose(owner, [c, a]);
    expect(saved.status).toBe(303);
    expect(saved.headers.get("location")).toBe("/account/vehicles?coverage=saved#coverage");
    html = await view(owner, "/account/vehicles?coverage=saved");
    expect(html).toContain(COVERAGE_WORDS.saved);
    expect([checked(html, a), checked(html, b), checked(html, c)]).toEqual([true, false, true]);
    // The next change is a while off, and the line says when.
    expect(html).toContain("You can change it again on");

    const soon = await choose(owner, [a, b]);
    expect(soon.status).toBe(409);
    expect(await soon.text()).toContain("You changed this recently.");
  });

  it("refuses too many, none, a vehicle not saved and a wrong form token, changing nothing", async () => {
    const owner = await signedIn("owner_small", 3);
    const [a, b, c] = owner.carIds as [string, string, string];
    const tooMany = await choose(owner, [a, b, c]);
    expect(tooMany.status).toBe(400);
    expect(await tooMany.text()).toContain(escapeHtml(COVERAGE_WORDS.tooMany(2)));
    const none = await choose(owner, []);
    expect(none.status).toBe(400);
    expect(await none.text()).toContain(COVERAGE_WORDS.none);
    const other = await choose(owner, [a, "00000000-0000-4000-8000-000000000009"]);
    expect(other.status).toBe(409);
    expect(await other.text()).toContain(escapeHtml(COVERAGE_WORDS.notSaved));
    const forged = await choose(owner, [c], "0".repeat(64));
    expect(forged.status).toBe(403);
    const html = await view(owner);
    expect([checked(html, a), checked(html, b), checked(html, c)]).toEqual([true, true, false]);
  });

  it("names Family as the way to cover more only while it is on sale", async () => {
    const owner = await signedIn("owner_small", 3);
    expect(await view(owner)).not.toContain(COVERAGE_WORDS.moveUp);
    const family = await signedIn("owner_household", 3);
    const html = await view(family);
    expect(html).toContain(escapeHtml(COVERAGE_WORDS.leadAll("Family", 3)));
  });
});

describe("the year's savings on the Vehicles view", () => {
  // The saving itself is counted through the app in test/owner-agent-tools.test.ts; here, the view.
  it("shows nothing until a saving is counted", async () => {
    const owner = await signedIn("owner_small", 1);
    expect(await view(owner)).not.toContain(SAVINGS_VIEW_WORDS.name);
  });

  it("shows the year's total and count in one line once there is one", () => {
    const base = {
      plan: "owner_small" as const,
      covered: 2,
      carIds: [],
      nextAt: null,
      changeDays: 30,
    };
    expect(savingsSection({ ...base, savings: null })).toBe("");
    const html = savingsSection({
      ...base,
      savings: { year: 2026, totalCents: 15_050, count: 1 },
    });
    expect(html).toContain(SAVINGS_VIEW_WORDS.name);
    expect(html).toContain(escapeHtml(SAVINGS_VIEW_WORDS.line(15_050, 1)));
    expect(SAVINGS_VIEW_WORDS.line(15_050, 1)).toBe(
      "$150.50 saved on 1 repair booked through Ambaron, compared with the prices you were first quoted.",
    );
  });
});
