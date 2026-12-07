// The sign-up cap and the waitlist (docs/signup-cap.md): the count, the form when every place is
// taken, the state form, the cap at the buyer's first text, moving people from the list, and the
// cap's settings.
// Each test has a database of its own, because the count is of every customer in it.

import { asc, eq, type SQL, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SIGNUPS_PER_ADDRESS } from "../src/account/service.js";
import { claimSignUp, storeSignUp } from "../src/account/signups.js";
import {
  invitationIsLive,
  inviteNext,
  JOIN_PATH,
  placesTaken,
  roomNow,
  STATE_TOKEN_LIFE_MS,
  US_STATES,
  WAITLIST_STATE_PATH,
} from "../src/account/waitlist.js";
import { joinLink } from "../src/account/waitlist-pages.js";
import { loadConfig, SettingsError } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import {
  customerCards,
  customerIdentities,
  customers,
  events,
  messages,
  signups,
  turnedAway,
  waitlist,
} from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { WAITLISTED_TEXT } from "../src/events/router.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

const opened: Database[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(opened.splice(0).map((database) => database.close()));
});

async function newDatabase(): Promise<Database> {
  const database = await freshDatabase();
  opened.push(database);
  return database;
}

/** A harness with sign-up required and the given cap (none when undefined). */
function capped(database: Database, cap: number | undefined, extra: Record<string, string> = {}) {
  return harness(database, {
    script: replyOnce("Hi!"),
    signUpRequired: true,
    settings: { ...(cap === undefined ? {} : { SIGNUP_CAP: String(cap) }), ...extra },
  });
}

/** The settings the count reads, as the app's loader makes them. */
function settingsWith(cap: number | undefined) {
  return loadConfig({
    AMBARON_ENV: "test",
    PUBLIC_BASE_URL: "https://ambaron.test",
    ...(cap === undefined ? {} : { SIGNUP_CAP: String(cap) }),
  } as NodeJS.ProcessEnv);
}

function form(fields: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}

/**
 * A sign-up stored as the form stores one (holding no place), or as taking an invitation stores
 * one (holding a place), at a given moment. Returns its code.
 */
async function storedSignUp(
  h: Harness,
  email: string,
  at = h.clock.now(),
  holdsPlace = false,
): Promise<string> {
  return systemRun(h.ambaron.db, (tx) =>
    storeSignUp(tx, { email, addressHash: undefined, now: at, holdsPlace }),
  );
}

/** A customer as the router makes one, with a phone identity, or none. */
async function customerWith(h: Harness, identity: "phone" | "email" | "none"): Promise<string> {
  return systemRun(h.ambaron.db, async (tx) => {
    const [customer] = await tx.insert(customers).values({}).returning({ id: customers.id });
    if (!customer) {
      throw new Error("no customer");
    }
    if (identity !== "none") {
      await tx.insert(customerIdentities).values({
        customerId: customer.id,
        kind: identity,
        value: identity === "phone" ? newPhone() : `${customer.id}@example.com`,
        verifiedAt: new Date(),
      });
    }
    return customer.id;
  });
}

async function listRows(h: Harness) {
  return systemRun(h.ambaron.db, (tx) =>
    tx.select().from(waitlist).orderBy(asc(waitlist.createdAt), asc(waitlist.id)),
  );
}

async function counts(h: Harness) {
  return systemRun(h.ambaron.db, async (tx) => ({
    customers: await tx.$count(customers),
    events: await tx.$count(events),
    messages: await tx.$count(messages),
  }));
}

/** The state form's token on a waitlist page. */
function stateTokenOf(page: string): string {
  const match = /name="token" value="([A-Za-z0-9_-]{43})"/.exec(page);
  if (!match?.[1]) {
    throw new Error("the page has no state token");
  }
  return match[1];
}

async function fullAnswer(h: Harness, email: string): Promise<{ status: number; page: string }> {
  const response = await h.ambaron.http.request("/signup", form({ email }));
  return { status: response.status, page: await response.text() };
}

async function rowsOf<Row>(database: Database, query: SQL): Promise<Row[]> {
  const result: unknown = await systemRun(database.db, (tx) => tx.execute(query));
  return (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Row[];
}

describe("the count", () => {
  it("counts customers who have a phone identity, and no other", async () => {
    const h = capped(await newDatabase(), 10);
    await customerWith(h, "phone");
    await customerWith(h, "phone");
    await customerWith(h, "email");
    await customerWith(h, "none");
    const room = await roomNow(h.ambaron.db, settingsWith(10), h.clock.now());
    expect(room).toEqual({ cap: 10, customers: 2, held: 0, room: 8 });
  });

  it("holds no place for an ordinary sign-up, and one for a sign-up from an invitation until it is used or its day is over", async () => {
    const h = capped(await newDatabase(), 10);
    const taken = () => systemRun(h.ambaron.db, (tx) => placesTaken(tx, h.clock.now()));
    for (let i = 0; i < 5; i += 1) {
      await storedSignUp(h, `ordinary${i}@example.com`);
    }
    expect(await taken()).toEqual({ customers: 0, held: 0 });
    const used = await storedSignUp(h, "invited@example.com", h.clock.now(), true);
    await storedSignUp(h, "invited2@example.com", h.clock.now(), true);
    expect(await taken()).toEqual({ customers: 0, held: 2 });
    await systemRun(h.ambaron.db, (tx) => claimSignUp(tx, used, h.clock.now()));
    expect(await taken()).toEqual({ customers: 0, held: 1 });
    h.clock.advanceMinutes(24 * 60 + 1);
    expect(await taken()).toEqual({ customers: 0, held: 0 });
  });

  it("holds a place for a live invitation, and none for a used or a stale one", async () => {
    const database = await newDatabase();
    const h = capped(database, 1);
    const settings = settingsWith(10);
    // One customer fills the cap of 1, so the form puts three addresses on the list.
    await customerWith(h, "phone");
    for (const email of ["a@example.com", "b@example.com", "c@example.com"]) {
      expect((await h.ambaron.account.signUp(email, undefined)).ok).toBe(false);
    }
    const [first, second] = await inviteNext(database.db, settings, {
      count: 2,
      now: h.clock.now(),
    });
    const room = () => roomNow(database.db, settings, h.clock.now());
    expect(await room()).toMatchObject({ customers: 1, held: 2 });
    // Used: the address's rows are gone, and the sign-up it made holds the place in its stead.
    const used = await h.ambaron.http.request(`${JOIN_PATH}/${first?.token}`, { method: "POST" });
    expect(used.status).toBe(200);
    expect(await room()).toMatchObject({ held: 2 });
    // The sign-up's hold ends with its day; the invitation goes on for its three days.
    h.clock.advanceMinutes(24 * 60 + 1);
    expect(await room()).toMatchObject({ held: 1 });
    expect(await invitationIsLive(database.db, second?.token ?? "", h.clock.now())).toBe(true);
    h.clock.advanceMinutes(2 * 24 * 60);
    expect(await room()).toMatchObject({ held: 0 });
  });

  it("says when no cap is set", async () => {
    const h = capped(await newDatabase(), undefined);
    await customerWith(h, "phone");
    expect(await roomNow(h.ambaron.db, settingsWith(undefined), h.clock.now())).toEqual({
      cap: undefined,
      customers: 1,
      held: 0,
      room: undefined,
    });
  });
});

describe("with no cap set, the owner's decision of 2026-12-01", () => {
  it("gives every sign-up from the form a code, many times over, and lists nobody", async () => {
    const h = capped(await newDatabase(), undefined);
    // Customers who can text, far past any cap the pilot ever had.
    for (let i = 0; i < 25; i += 1) {
      await customerWith(h, "phone");
    }
    for (let i = 0; i < 60; i += 1) {
      const response = await h.ambaron.http.request(
        "/signup",
        form({ email: `many${i}@example.com` }),
      );
      expect(response.status, `sign-up ${i}`).toBe(200);
      expect(await response.text()).toContain('<h1 class="kt-signin__h1">One step left.</h1>');
    }
    expect(await listRows(h)).toEqual([]);
    expect(await systemRun(h.ambaron.db, (tx) => tx.$count(signups))).toBe(60);
  });

  it("keeps the form's own limits: the limit by network address still answers", async () => {
    const h = capped(await newDatabase(), undefined);
    const results = [];
    for (let i = 0; i <= SIGNUPS_PER_ADDRESS; i += 1) {
      results.push(await h.ambaron.account.signUp(`p${i}@example.com`, "203.0.113.7"));
    }
    expect(results.map((result) => (result.ok ? "ok" : result.reason))).toEqual([
      ...Array(SIGNUPS_PER_ADDRESS).fill("ok"),
      "limit",
    ]);
    expect(await listRows(h)).toEqual([]);
  });

  it("makes a customer of every first text with a live code, however many there are", async () => {
    const h = capped(await newDatabase(), undefined);
    for (let i = 0; i < 25; i += 1) {
      await customerWith(h, "phone");
    }
    for (let i = 0; i < 5; i += 1) {
      const code = await storedSignUp(h, `texter${i}@example.com`);
      expect((await h.text(newPhone(), `Hi Ambaron! My sign-up code is ${code}`)).status).toBe(
        "accepted",
      );
    }
    expect(await listRows(h)).toEqual([]);
    expect(h.messaging.bodies()).not.toContain(WAITLISTED_TEXT);
  });

  it("answers the state form's path and an invitation's path as a link that does not work", async () => {
    const h = capped(await newDatabase(), undefined);
    const token = "A".repeat(43);
    // The state form: nothing to save, so its one refusal; it has no page of its own to open.
    const posted = await h.ambaron.http.request(WAITLIST_STATE_PATH, form({ token, state: "FL" }));
    expect(posted.status).toBe(400);
    expect(await posted.text()).toContain('<h1 class="kt-signin__cardh1">Nothing was saved</h1>');
    const opened = await h.ambaron.http.request(WAITLIST_STATE_PATH);
    expect(opened.status).toBe(404);
    // An invitation: the one page for a link that does not work, opened or tapped.
    for (const init of [undefined, { method: "POST" }]) {
      const answer = await h.ambaron.http.request(`${JOIN_PATH}/${token}`, init);
      expect(answer.status).toBe(404);
      expect(await answer.text()).toContain(
        '<h1 class="kt-signin__cardh1">This link does not work.</h1>',
      );
    }
    expect(await listRows(h)).toEqual([]);
    expect(await systemRun(h.ambaron.db, (tx) => tx.$count(signups))).toBe(0);
  });

  it("answers both paths the same with rows and a live invitation left from a time a cap was set", async () => {
    // A cap of one, one customer, and two addresses listed by the form; one is invited.
    const database = await newDatabase();
    const before = capped(database, 1);
    await customerWith(before, "phone");
    const kept = await fullAnswer(before, "kept@example.com");
    const stateToken = stateTokenOf(kept.page);
    // A minute apart, so the earlier is placed first whatever order the rows are read in.
    before.clock.advanceMinutes(1);
    await fullAnswer(before, "invited@example.com");
    const [invite] = await inviteNext(database.db, settingsWith(2), {
      count: 1,
      now: before.clock.now(),
    });
    expect(invite?.email).toBe("kept@example.com");
    const live = invite?.token ?? "";
    expect(await invitationIsLive(database.db, live, before.clock.now())).toBe(true);
    const rowsBefore = await listRows(before);
    const signUpsBefore = await systemRun(database.db, (tx) => tx.$count(signups));

    // The same database, after SIGNUP_CAP was deleted on the host.
    const h = capped(database, undefined);
    const posted = await h.ambaron.http.request(
      WAITLIST_STATE_PATH,
      form({ token: stateToken, state: "FL" }),
    );
    expect(posted.status).toBe(400);
    expect(await posted.text()).toContain('<h1 class="kt-signin__cardh1">Nothing was saved</h1>');
    for (const init of [undefined, { method: "POST" }]) {
      const answer = await h.ambaron.http.request(`${JOIN_PATH}/${live}`, init);
      expect(answer.status).toBe(404);
      expect(await answer.text()).toContain(
        '<h1 class="kt-signin__cardh1">This link does not work.</h1>',
      );
    }
    // Nothing was saved, nothing was used, and no sign-up was made.
    expect(await listRows(h)).toEqual(rowsBefore);
    expect(await systemRun(database.db, (tx) => tx.$count(signups))).toBe(signUpsBefore);
  });
});

describe("the form when every place is taken", () => {
  it("saves the address and answers that the pilot is full, on a page that never shows it", async () => {
    const h = capped(await newDatabase(), 1);
    await customerWith(h, "phone");
    const email = "Maya.Lee@Example.COM";
    const { status, page } = await fullAnswer(h, email);
    expect(status).toBe(200);
    expect(page).toContain("<title>The pilot is full | Ambaron</title>");
    expect(page).toContain(`<h1 class="kt-signin__cardh1">The pilot is full</h1>`);
    expect(page).toContain(
      "Every place in the pilot is taken right now. Your email address is saved, and when a place opens, an invitation may come to it by email.",
    );
    expect(page).toContain('<form method="post" action="/pilot/state">');
    // The waitlist is the Buying Pass's list by state (the owner, 2026-12-01): never this.
    expect(page.toLowerCase()).not.toMatch(/wait(ing )?list|the list/);
    expect(page).toContain('<label for="state">Which state do you live in?</label>');
    expect(page).toContain('<option value=""></option>');
    expect(page).toContain('<option value="DC">District of Columbia</option>');
    expect(page).toContain('<button class="btn btn--lg btn--block" type="submit">Save</button>');
    expect(page).toContain('<select id="state" name="state" required>');
    expect(page).toContain(
      "Searches are not limited to one state. Your state tells us where people are waiting.",
    );
    expect(page).not.toContain("<script");
    // A private page: its styles come from the site's own files, which its policy allows.
    expect(page).not.toContain("<style");
    expect(page).not.toMatch(/\sstyle=/);
    expect(page).toMatch(/<link rel="stylesheet" href="\/assets\/signin\.[0-9a-f]+\.css">/);
    const headers = (await h.ambaron.http.request("/signup", form({ email: "x@example.org" })))
      .headers;
    expect(headers.get("content-security-policy")).toBe(PRIVATE_CSP);
    expect(headers.get("cache-control")).toBe("no-store");
    expect(page.toLowerCase()).not.toContain("maya");
    expect(page.toLowerCase()).not.toContain("example.com");
    expect([...page.matchAll(/<option value="[A-Z]{2}">/g)]).toHaveLength(51);
    expect(US_STATES).toHaveLength(51);
    const rows = (await listRows(h)).filter((row) => row.emailKey !== "x@example.org");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      email: "Maya.Lee@example.com",
      emailKey: "maya.lee@example.com",
      state: null,
      invitedAt: null,
    });
    expect(await systemRun(h.ambaron.db, (tx) => tx.$count(signups))).toBe(0);
  });

  it("gives an address typed twice a row and a working form each, neither changing the other's, and the same bytes but the token", async () => {
    const h = capped(await newDatabase(), 0);
    const first = await fullAnswer(h, "sam@example.com");
    h.clock.advanceMinutes(5);
    const second = await fullAnswer(h, "SAM@example.com");
    const rows = await listRows(h);
    expect(rows.map((row) => [row.email, row.emailKey])).toEqual([
      ["sam@example.com", "sam@example.com"],
      ["SAM@example.com", "sam@example.com"],
    ]);
    expect(second.status).toBe(first.status);
    const withoutToken = (page: string) => page.replace(stateTokenOf(page), "TOKEN");
    expect(stateTokenOf(second.page)).not.toBe(stateTokenOf(first.page));
    expect(withoutToken(second.page)).toBe(withoutToken(first.page));
    // Each form works, on its own row alone, in either order and more than once.
    const saved = async (page: string, state: string) =>
      (
        await h.ambaron.http.request(
          WAITLIST_STATE_PATH,
          form({ token: stateTokenOf(page), state }),
        )
      ).status;
    expect(await saved(second.page, "FL")).toBe(200);
    expect(await saved(first.page, "TX")).toBe(200);
    expect((await listRows(h)).map((row) => row.state)).toEqual(["TX", "FL"]);
    expect(await saved(first.page, "GA")).toBe(200);
    expect((await listRows(h)).map((row) => row.state)).toEqual(["GA", "FL"]);
  });

  it("counts a repeated address against the limit by network address exactly as a new one", async () => {
    // Sol's fixture: nine recent submissions from one network address, then an address already on
    // the list (first typed from another), then one more, which is refused. A new address in the
    // tenth place gives the same answers, so the limit cannot tell a known address from a new one.
    const answers = async (tenth: string) => {
      const h = capped(await newDatabase(), 0);
      const here = "203.0.113.7";
      expect(await h.ambaron.account.signUp("known@example.com", "198.51.100.9")).toMatchObject({
        reason: "full",
      });
      const results = [];
      for (let i = 0; i < SIGNUPS_PER_ADDRESS - 1; i += 1) {
        results.push(await h.ambaron.account.signUp(`person${i}@example.com`, here));
      }
      results.push(await h.ambaron.account.signUp(tenth, here));
      results.push(await h.ambaron.account.signUp("one-more@example.com", here));
      return results.map((result) => (result.ok ? "ok" : result.reason));
    };
    const expected = [...Array(SIGNUPS_PER_ADDRESS).fill("full"), "limit"];
    expect(await answers("known@example.com")).toEqual(expected);
    expect(await answers("new@example.com")).toEqual(expected);
  });

  it("asks again for a badly formed address, and stores nothing", async () => {
    const h = capped(await newDatabase(), 0);
    const response = await h.ambaron.http.request("/signup", form({ email: "not an address" }));
    expect(response.status).toBe(400);
    expect(await listRows(h)).toEqual([]);
  });

  it("changes nothing when no cap is set", async () => {
    const h = capped(await newDatabase(), undefined);
    for (let i = 0; i < 5; i += 1) {
      const response = await h.ambaron.http.request(
        "/signup",
        form({ email: `p${i}@example.com` }),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('<h1 class="kt-signin__h1">One step left.</h1>');
    }
    expect(await listRows(h)).toEqual([]);
    expect(await systemRun(h.ambaron.db, (tx) => tx.$count(signups))).toBe(5);
  });

  it("fills only with customers and invitations: any number of sign-ups go through while a place is free", async () => {
    const database = await newDatabase();
    const h = capped(database, 2);
    // Sol's finding: twenty form posts with no phone could fill the pilot. They hold nothing now.
    for (let i = 0; i < 25; i += 1) {
      expect((await h.ambaron.account.signUp(`p${i}@example.com`, undefined)).ok).toBe(true);
    }
    await customerWith(h, "phone");
    // An address listed while the cap was 1, then invited into the one place left: the form is full.
    await fullAnswer(capped(database, 1), "listed@example.com");
    await inviteNext(database.db, settingsWith(2), { count: 1, now: h.clock.now() });
    expect(await h.ambaron.account.signUp("late@example.com", undefined)).toMatchObject({
      ok: false,
      reason: "full",
    });
  });
});

describe("the state form", () => {
  async function onTheList(h: Harness, email = "lee@example.com"): Promise<string> {
    return stateTokenOf((await fullAnswer(h, email)).page);
  }

  async function post(h: Harness, fields: Record<string, string>) {
    const response = await h.ambaron.http.request(WAITLIST_STATE_PATH, form(fields));
    return { status: response.status, page: await response.text(), response };
  }

  it("stores a listed state for a good token, and a second answer inside the hour overwrites it", async () => {
    const h = capped(await newDatabase(), 0);
    const token = await onTheList(h);
    const saved = await post(h, { token, state: "TX" });
    expect(saved.status).toBe(200);
    expect(saved.page).toContain(`<h1 class="kt-signin__cardh1">Thanks, that's saved</h1>`);
    expect(saved.page).toContain(
      `<p class="kt-signin__lead">When a place opens, an invitation may come to your email address.</p>`,
    );
    expect(saved.response.headers.get("cache-control")).toBe("no-store");
    expect(saved.page.toLowerCase()).not.toMatch(/wait(ing )?list|the list/);
    expect((await listRows(h))[0]?.state).toBe("TX");
    h.clock.advanceMinutes(59);
    expect((await post(h, { token, state: "FL" })).status).toBe(200);
    expect((await listRows(h))[0]?.state).toBe("FL");
  });

  it("changes nothing for a stale, wrong or missing token or an unlisted state, with one page", async () => {
    const h = capped(await newDatabase(), 0);
    const token = await onTheList(h);
    const other = await onTheList(h, "other@example.com");
    const tries: Record<string, string>[] = [
      { state: "FL" },
      { token: "", state: "FL" },
      { token: `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`, state: "FL" },
      { token: "short", state: "FL" },
      { token, state: "XX" },
      { token, state: "fl" },
      { token, state: "" },
      { token },
    ];
    const pages = new Set<string>();
    for (const fields of tries) {
      const answer = await post(h, fields);
      expect(answer.status, JSON.stringify(fields)).toBe(400);
      pages.add(answer.page);
    }
    h.clock.advanceMinutes(STATE_TOKEN_LIFE_MS / 60_000);
    const stale = await post(h, { token, state: "FL" });
    expect(stale.status).toBe(400);
    pages.add(stale.page);
    expect(pages.size).toBe(1);
    const refusal = [...pages][0] ?? "";
    expect(refusal).toContain('<h1 class="kt-signin__cardh1">Nothing was saved</h1>');
    expect(refusal).toContain(
      '<p class="kt-signin__lead">That form could not be used, so nothing was changed. Anything saved before is as it was.</p>',
    );
    expect(refusal.toLowerCase()).not.toMatch(/wait(ing )?list|the list/);
    expect((await listRows(h)).map((row) => row.state)).toEqual([null, null]);
    expect(other).not.toBe(token);
  });

  it("clears tokens and invitations that have run out in housekeeping, and keeps the rows", async () => {
    const database = await newDatabase();
    const h = capped(database, 1);
    await customerWith(h, "phone");
    await onTheList(h, "a@example.com");
    await onTheList(h, "b@example.com");
    h.clock.advanceMinutes(61);
    expect(
      await inviteNext(database.db, settingsWith(2), { count: 1, now: h.clock.now() }),
    ).toHaveLength(1);
    h.clock.advanceMinutes(3 * 24 * 60 + 1);
    await h.ambaron.account.sweep();
    const rows = await listRows(h);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        stateTokenHash: null,
        stateTokenExpiresAt: null,
        invitedAt: null,
        inviteTokenHash: null,
        inviteExpiresAt: null,
      });
    }
  });
});

describe("the buyer's first text at the cap", () => {
  it("makes no customer, event or message, uses the code up, lists the address and answers once a day", async () => {
    const h = capped(await newDatabase(), 1);
    await customerWith(h, "phone");
    const signedUpAt = new Date(h.clock.now().getTime() - 10 * 60_000);
    const code = await storedSignUp(h, "late@example.com", signedUpAt);
    const before = await counts(h);
    const phone = newPhone();
    // The answer is on record before it is sent: the row is read from inside the send.
    let atSend: { answerKey: string; answerStatus: string } | undefined;
    const send = h.messaging.send.bind(h.messaging);
    vi.spyOn(h.messaging, "send").mockImplementation(async (message, key) => {
      const [row] = await systemRun(h.ambaron.db, (tx) =>
        tx.select().from(turnedAway).where(eq(turnedAway.phone, phone)),
      );
      atSend = row;
      return send(message, key);
    });

    const result = await h.text(phone, `Hi Ambaron! My sign-up code is ${code}`);
    expect(result).toEqual({ status: "turned_away", answered: "sent", waitlisted: true });
    expect(await counts(h)).toEqual(before);
    expect(h.messaging.bodies()).toEqual([WAITLISTED_TEXT]);
    expect(WAITLISTED_TEXT).toBe(
      "Hi, this is Ambaron. The pilot is full right now, so I've saved your email address. When a place opens, an invitation may come to it by email.",
    );
    // No web address (the provider refuses one in a first message), and never the waitlist.
    expect(WAITLISTED_TEXT).not.toMatch(/\/|https?|\.ai|\.com|list/i);
    expect(atSend?.answerStatus).toBe("sending");
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(turnedAway).where(eq(turnedAway.phone, phone)),
    );
    expect(row?.answerKey).toBe(atSend?.answerKey);
    expect(row?.answerStatus).toBe("sent");
    // The code is used up, and nothing of the text is kept anywhere.
    expect(await systemRun(h.ambaron.db, (tx) => claimSignUp(tx, code, h.clock.now()))).toBe(
      undefined,
    );
    const lists = await listRows(h);
    expect(lists).toHaveLength(1);
    expect(lists[0]).toMatchObject({ email: "late@example.com", addressHash: null });
    expect(lists[0]?.createdAt).toEqual(signedUpAt);

    // A second text the same day is not answered again, and changes nothing more.
    const again = await h.text(phone, "hello?");
    expect(again).toEqual({ status: "turned_away", answered: "not_again" });
    expect(h.messaging.bodies()).toEqual([WAITLISTED_TEXT]);
    expect(await counts(h)).toEqual(before);
  });

  it("lists a bumped address as a row of its own at its sign-up's time, which places the address by its earliest row", async () => {
    const database = await newDatabase();
    const h = capped(database, 1);
    await customerWith(h, "phone");
    const signedUpAt = new Date(h.clock.now().getTime() - 60 * 60_000);
    const code = await storedSignUp(h, "early@example.com", signedUpAt);
    await fullAnswer(h, "middle@example.com");
    h.clock.advanceMinutes(1);
    await fullAnswer(h, "EARLY@example.com");
    await h.text(newPhone(), code);
    const rows = await listRows(h);
    expect(rows.map((row) => [row.email, row.createdAt])).toEqual([
      ["early@example.com", signedUpAt],
      ["middle@example.com", new Date(h.clock.now().getTime() - 60_000)],
      ["EARLY@example.com", h.clock.now()],
    ]);
    const invited = await inviteNext(database.db, settingsWith(3), {
      count: 2,
      now: h.clock.now(),
    });
    expect(invited.map((invite) => invite.email)).toEqual([
      "early@example.com",
      "middle@example.com",
    ]);
  });

  it("gives the place to the first to text: ordinary sign-ups hold nothing, and the next is listed", async () => {
    const h = capped(await newDatabase(), 2);
    await customerWith(h, "phone");
    const first = await storedSignUp(h, "in@example.com");
    const second = await storedSignUp(h, "also@example.com");
    const phone = newPhone();
    expect((await h.text(phone, `Hi Ambaron! My sign-up code is ${first}`)).status).toBe(
      "accepted",
    );
    const scope = await h.scopeFor(phone);
    const [card] = await scope.run((tx) => tx.select().from(customerCards));
    expect(card?.data).toEqual({ email: "in@example.com", email_verified: false });
    expect(await h.text(newPhone(), second)).toMatchObject({
      status: "turned_away",
      waitlisted: true,
    });
    expect((await listRows(h)).map((row) => row.email)).toEqual(["also@example.com"]);
  });

  it("never lets an ordinary first text take a place an invitation holds, and lets the invited person in even last", async () => {
    const database = await newDatabase();
    const h = capped(database, 2);
    await customerWith(h, "phone");
    // An ordinary sign-up made while there was room, before anyone was invited.
    const ordinary = await storedSignUp(h, "ordinary@example.com");
    await fullAnswer(capped(database, 1), "invited@example.com");
    const [invite] = await inviteNext(database.db, settingsWith(2), {
      count: 1,
      now: h.clock.now(),
    });
    // While the invitation is untaken, and again once it is a sign-up that holds the place.
    expect(await h.text(newPhone(), ordinary)).toMatchObject({ waitlisted: true });
    const tapped = await h.ambaron.http.request(`${JOIN_PATH}/${invite?.token}`, {
      method: "POST",
    });
    const code = /[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}/.exec(await tapped.text())?.[0] ?? "";
    const another = await storedSignUp(h, "another@example.com");
    expect(await h.text(newPhone(), another)).toMatchObject({ waitlisted: true });
    expect((await h.text(newPhone(), `Hi Ambaron! My sign-up code is ${code}`)).status).toBe(
      "accepted",
    );
    expect(await roomNow(database.db, settingsWith(2), h.clock.now())).toEqual({
      cap: 2,
      customers: 2,
      held: 0,
      room: 0,
    });
  });

  it("never touches a customer who already exists", async () => {
    const database = await newDatabase();
    const open = capped(database, undefined);
    const phone = newPhone();
    const code = await storedSignUp(open, "first@example.com");
    expect((await open.text(phone, code)).status).toBe("accepted");
    await customerWith(open, "phone");
    // The cap is now below the customers who can text.
    const full = capped(database, 1);
    expect((await full.text(phone, "a second text")).status).toBe("accepted");
  });

  it("does not hold a first text with no code to the cap while sign-up is not required", async () => {
    const database = await newDatabase();
    const h = harness(database, {
      script: replyOnce("Hi!"),
      signUpRequired: false,
      settings: { SIGNUP_CAP: "0" },
    });
    expect((await h.text(newPhone(), "hello")).status).toBe("accepted");
    // A code is held to it, sign-up required or not.
    const code = await storedSignUp(h, "coded@example.com");
    expect(await h.text(newPhone(), code)).toMatchObject({
      status: "turned_away",
      waitlisted: true,
    });
  });
});

describe("moving from the list", () => {
  /** A database with one customer, a cap, and these addresses on the list in this order. */
  async function listed(cap: number, emails: string[]) {
    const database = await newDatabase();
    const h = capped(database, cap);
    for (let i = 0; i < cap; i += 1) {
      await customerWith(h, "phone");
    }
    for (const email of emails) {
      await fullAnswer(h, email);
      h.clock.advanceMinutes(1);
    }
    return { database, h };
  }

  it("invites the oldest first, never more than the room, and each invitation holds a place", async () => {
    const { database, h } = await listed(1, ["a@example.com", "b@example.com", "c@example.com"]);
    // Two places open up: a cap raised by two.
    const settings = settingsWith(3);
    const invited = await inviteNext(database.db, settings, { count: 5, now: h.clock.now() });
    expect(invited.map((invite) => invite.email)).toEqual(["a@example.com", "b@example.com"]);
    expect(invited.map((invite) => invite.state)).toEqual([null, null]);
    for (const invite of invited) {
      expect(invite.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
    expect(await roomNow(database.db, settings, h.clock.now())).toEqual({
      cap: 3,
      customers: 1,
      held: 2,
      room: 0,
    });
    expect(await inviteNext(database.db, settings, { count: 5, now: h.clock.now() })).toEqual([]);
    // Only the hash is stored.
    const rows = await listRows(h);
    expect(rows.map((row) => row.inviteTokenHash)).not.toContain(invited[0]?.token);
    expect(joinLink("https://ambaron.test/", "T")).toBe("https://ambaron.test/join/T");
  });

  it("opens the link without using it, and the button makes a sign-up, removes the row and shows One step left", async () => {
    const { database, h } = await listed(1, ["joiner@example.com"]);
    const [invite] = await inviteNext(database.db, settingsWith(2), {
      count: 1,
      now: h.clock.now(),
    });
    const path = `${JOIN_PATH}/${invite?.token}`;
    for (let i = 0; i < 2; i += 1) {
      const opened = await h.ambaron.http.request(path);
      expect(opened.status).toBe(200);
      expect(opened.headers.get("cache-control")).toBe("no-store");
      expect(opened.headers.get("referrer-policy")).toBe("no-referrer");
      const page = await opened.text();
      expect(page).toContain(`<h1 class="kt-signin__cardh1">There's room for you</h1>`);
      expect(page).toContain(
        "Tap the button to get your sign-up code and the first text to send Ambaron.",
      );
      expect(page).toContain(
        '<form method="post"><button class="btn btn--lg btn--block" type="submit">Continue</button></form>',
      );
      expect(page).not.toContain("joiner");
    }
    const tapped = await h.ambaron.http.request(path, { method: "POST" });
    expect(tapped.status).toBe(200);
    const page = await tapped.text();
    expect(page).toContain('<h1 class="kt-signin__h1">One step left.</h1>');
    expect(await listRows(h)).toEqual([]);
    const [made] = await systemRun(h.ambaron.db, (tx) => tx.select().from(signups));
    expect(made).toMatchObject({
      email: "joiner@example.com",
      addressHash: null,
      usedAt: null,
      holdsPlace: true,
    });
    // The code on the page holds the place the invitation held: the first text with it makes the
    // customer, since the cap was raised to two.
    const code = /[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}/.exec(page)?.[0] ?? "";
    const raised = capped(database, 2);
    expect((await raised.text(newPhone(), `Hi Ambaron! My sign-up code is ${code}`)).status).toBe(
      "accepted",
    );
  });

  it("gives one page for a used, stale or unknown link, and the place back when one runs out", async () => {
    const { database, h } = await listed(1, ["a@example.com", "b@example.com"]);
    const settings = settingsWith(2);
    const [used] = await inviteNext(database.db, settings, { count: 1, now: h.clock.now() });
    await h.ambaron.http.request(`${JOIN_PATH}/${used?.token}`, { method: "POST" });
    // The sign-up it made holds the place until its day is over.
    expect(await inviteNext(database.db, settings, { count: 1, now: h.clock.now() })).toEqual([]);
    h.clock.advanceMinutes(24 * 60 + 1);
    const [stale] = await inviteNext(database.db, settings, { count: 1, now: h.clock.now() });
    expect(stale?.email).toBe("b@example.com");
    expect((await roomNow(database.db, settings, h.clock.now())).room).toBe(0);
    h.clock.advanceMinutes(3 * 24 * 60);
    // The invitation has run out, so its place is free again and the row can be invited anew.
    expect((await roomNow(database.db, settings, h.clock.now())).room).toBe(1);

    const pages = new Set<string>();
    const unknown = "A".repeat(43);
    for (const token of [used?.token, stale?.token, unknown, "not-a-token"]) {
      for (const init of [undefined, { method: "POST" }]) {
        const answer = await h.ambaron.http.request(`${JOIN_PATH}/${token}`, init);
        expect(answer.status).toBe(404);
        pages.add(await answer.text());
      }
    }
    expect(pages.size).toBe(1);
    const page = [...pages][0] ?? "";
    expect(page).toContain('<h1 class="kt-signin__cardh1">This link does not work.</h1>');
    expect(page).toContain(
      'An invitation works once and for a limited time. You can put your email address in again on the <a class="kt-link" href="/">home page</a>.',
    );
    expect((await listRows(h)).map((row) => row.email)).toEqual(["b@example.com"]);
    const [again] = await inviteNext(database.db, settings, { count: 1, now: h.clock.now() });
    expect(again?.email).toBe("b@example.com");
  });

  it("invites an address listed three times once, with its earliest row's state, and removes all three when it is taken", async () => {
    const { database, h } = await listed(1, []);
    const tokens: string[] = [];
    for (const email of [
      "Ada@example.com",
      "bo@example.com",
      "ADA@example.com",
      "ada@example.com",
    ]) {
      tokens.push(stateTokenOf((await fullAnswer(h, email)).page));
      h.clock.advanceMinutes(1);
    }
    // The earliest row's state is the one carried; a later row's is not.
    const save = (token: string | undefined, state: string) =>
      h.ambaron.http.request(WAITLIST_STATE_PATH, form({ token: token ?? "", state }));
    expect((await save(tokens[0], "NY")).status).toBe(200);
    expect((await save(tokens[2], "CA")).status).toBe(200);
    const invited = await inviteNext(database.db, settingsWith(10), {
      count: 5,
      now: h.clock.now(),
    });
    expect(invited.map((invite) => [invite.email, invite.state])).toEqual([
      ["Ada@example.com", "NY"],
      ["bo@example.com", null],
    ]);
    // One invitation an address, on its earliest row, and none more while it is live.
    const rows = await listRows(h);
    expect(rows.filter((row) => row.inviteTokenHash !== null).map((row) => row.email)).toEqual([
      "Ada@example.com",
      "bo@example.com",
    ]);
    expect(
      await inviteNext(database.db, settingsWith(10), { count: 5, now: h.clock.now() }),
    ).toEqual([]);
    const tapped = await h.ambaron.http.request(`${JOIN_PATH}/${invited[0]?.token}`, {
      method: "POST",
    });
    expect(tapped.status).toBe(200);
    expect((await listRows(h)).map((row) => row.email)).toEqual(["bo@example.com"]);
  });

  it("refuses a tap posted from another site", async () => {
    const { database, h } = await listed(1, ["a@example.com"]);
    const [invite] = await inviteNext(database.db, settingsWith(2), {
      count: 1,
      now: h.clock.now(),
    });
    const refused = await h.ambaron.http.request(`${JOIN_PATH}/${invite?.token}`, {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(refused.status).toBe(403);
    expect(await listRows(h)).toHaveLength(1);
  });
});

describe("the cap's settings", () => {
  const production = {
    AMBARON_ENV: "production",
    BUYER_MAIL: "ses",
    SES_REGION: "us-east-1",
    SES_ACCESS_KEY_ID: "AKIAUNUSEDUNUSED0000",
    SES_SECRET_ACCESS_KEY: "unused-secret",
    BUYER_MAIL_FROM: "signin@example.org",
    ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street, Miami, FL 33101",
    DATABASE_URL: "postgres://unused",
    AMBARON_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
    OPENAI_API_KEY: "unused",
    CLIENT_ADDRESS_HEADER: "true-client-ip",
    PUBLIC_BASE_URL: "https://ambaron.example",
  };
  const load = (values: Record<string, string>) => loadConfig(values as NodeJS.ProcessEnv);

  it("starts production without SIGNUP_CAP, which means no limit on sign-ups, and takes one when set", () => {
    // The owner's decision of 2026-12-01: no limit unless one is set on purpose.
    expect(load(production).SIGNUP_CAP).toBeUndefined();
    expect(load({ ...production, SIGNUP_CAP: "20" }).SIGNUP_CAP).toBe(20);
    expect(load({ ...production, SIGNUP_CAP: "1000000" }).SIGNUP_CAP).toBe(1_000_000);
    // A blank is still refused in production, never read as a cap of 0.
    expect(() => load({ ...production, SIGNUP_CAP: "" })).toThrow(
      new SettingsError("these settings are not valid: SIGNUP_CAP"),
    );
  });

  it("means no cap when unset outside production, and refuses a blank, a sign or too large a number", () => {
    const test = { AMBARON_ENV: "test", PUBLIC_BASE_URL: "https://ambaron.test" };
    expect(load(test).SIGNUP_CAP).toBeUndefined();
    expect(load({ ...test, SIGNUP_CAP: "0" }).SIGNUP_CAP).toBe(0);
    for (const bad of ["", " 20", "-1", "20.5", "020", "1e3"]) {
      expect(() => load({ ...test, SIGNUP_CAP: bad }), bad).toThrow(
        new SettingsError("these settings are not valid: SIGNUP_CAP"),
      );
    }
    expect(() => load({ ...test, SIGNUP_CAP: "1000001" })).toThrow(
      new SettingsError("SIGNUP_CAP must be a whole number from 0 to 1,000,000, or unset"),
    );
    // The hold of an ordinary sign-up is gone: the setting is not read.
    expect("SIGNUP_HOLD_MINUTES" in load({ ...test, SIGNUP_HOLD_MINUTES: "60" })).toBe(false);
  });
});

describe("the run role and the waitlist", () => {
  it("has no right of any kind on it, and row security is on with no policy", async () => {
    const database = await newDatabase();
    const rights = await rowsOf<{ right: string; has: boolean }>(
      database,
      sql.raw(`
        select r.right_name as right, has_table_privilege('ambaron_app', 'waitlist', r.right_name) as has
          from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) as r(right_name)`),
    );
    expect(rights).toHaveLength(7);
    expect(rights.filter((row) => row.has)).toEqual([]);
    const [table] = await rowsOf<{ rls: boolean; policies: number }>(
      database,
      sql.raw(`
        select c.relrowsecurity as rls,
               (select count(*)::int from pg_policies p where p.tablename = 'waitlist') as policies
          from pg_class c where c.relname = 'waitlist'`),
    );
    expect(table).toEqual({ rls: true, policies: 0 });
  });
});
