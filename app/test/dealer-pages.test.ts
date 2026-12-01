// The pages behind a dealer's invite and confirmation links (docs/dealers.md, "The invite and
// confirmation pages"), through the app's own routes, with invites made and confirmation emails sent
// by the directory's own functions. Every dealer and address is invented, on .example names.

import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database } from "../src/db/client.js";
import { dealerInvites, dealerOptins, dealers } from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import {
  DEALER_CONFIRM_PATH,
  DEALER_INVITE_PATH,
  makeInvite,
  OPT_IN_REFUSED,
  sendDealerConfirmations,
  withdrawDealer,
} from "../src/dealers/directory.js";
import type { FakeDealerEmail } from "../src/dealers/fake.js";
import { escapeHtml } from "../src/site/html.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import { DOMAIN, listApp, listedDealer, unique } from "./dealer-list-fixtures.js";
import { freshDatabase, type Harness } from "./helpers.js";

let database: Database;
let h: Harness;
let fake: FakeDealerEmail;
beforeAll(async () => {
  database = await freshDatabase();
  ({ h, fake } = listApp(database));
});
afterAll(async () => {
  await database.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const BASE = "https://ambaron.test";
const LEVELS = ["log", "info", "warn", "error", "debug"] as const;

function tokenOf(link: string, path: string): string {
  return link.slice(link.indexOf(path) + path.length);
}

/** A dealer on the list and a live invite for it. */
async function invited() {
  const dealer = await listedDealer(h, { address: null });
  const made = await makeInvite(database.db, {
    dealerId: dealer.id,
    invitedAddress: `sales@${new URL(dealer.website ?? "https://none.example/").hostname}`,
    days: 45,
    baseUrl: BASE,
  });
  if (made.status !== "made" && made.status !== "replaced") {
    throw new Error("the invite should be made");
  }
  return { dealer, token: tokenOf(made.link, DEALER_INVITE_PATH), link: made.link };
}

function form(fields: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  };
}

async function ask(path: string, init?: RequestInit) {
  const response = await h.ambaron.http.request(path, init);
  return { status: response.status, html: await response.text(), response };
}

const YES = { address: " Quotes@Bayside.example ", name: "Pat Example", role: "BDC Director" };

async function optinsOf(dealerId: string) {
  return systemRun(database.db, (tx) =>
    tx.select().from(dealerOptins).where(eq(dealerOptins.dealerId, dealerId)),
  );
}

async function dealerNow(id: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(dealers).where(eq(dealers.id, id)),
  );
  return row;
}

/** An invite accepted through the page and its confirmation email sent: the confirmation link's token. */
async function confirmable() {
  const made = await invited();
  const address = `${unique("quotes")}@bayside.example`;
  const accepted = await ask(`${DEALER_INVITE_PATH}${made.token}`, form({ ...YES, address }));
  expect(accepted.status).toBe(200);
  await sendDealerConfirmations(database.db, {
    adapter: fake,
    baseUrl: BASE,
    domain: DOMAIN,
    localPart: "dealers",
    confirmDays: 14,
    otherDomain: "send",
  });
  const text = fake.sent.filter((sent) => sent.email.to === address).at(-1)?.email.text ?? "";
  const link = /https:\/\/\S+/.exec(text)?.[0] ?? "";
  return { ...made, address, confirmToken: tokenOf(link, DEALER_CONFIRM_PATH) };
}

describe("the invite page", () => {
  it("names the dealership and shows the one form, and opening it twice uses nothing up", async () => {
    const { dealer, token } = await invited();
    for (let i = 0; i < 2; i += 1) {
      const { status, html } = await ask(`${DEALER_INVITE_PATH}${token}`);
      expect(status).toBe(200);
      expect(html).toContain(`<strong>${escapeHtml(dealer.name)}</strong>`);
      expect(html.match(/<form\b/g)).toHaveLength(1);
      // Posts back to the address it was opened at: no action, and no field carries the token.
      expect(html).toContain('<form class="kt-dealer__form" method="post">');
      expect(html).toContain('name="address"');
      expect(html).toContain('name="name"');
      expect(html).toContain('name="role"');
      expect(html).toContain("an AI assistant writes to dealers for a buyer");
      expect(html).toContain('"stop" alone on the first line');
    }
    expect(await optinsOf(dealer.id)).toEqual([]);
    const [invite] = await systemRun(database.db, (tx) =>
      tx.select().from(dealerInvites).where(eq(dealerInvites.dealerId, dealer.id)),
    );
    expect(invite?.usedAt).toBe(null);
  });

  it("shows the nav's brand alone: no buyer's links and no Get started", async () => {
    const { token } = await invited();
    const { html } = await ask(`${DEALER_INVITE_PATH}${token}`);
    const nav = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    expect(nav).toContain(
      '<a class="kt-nav__brand" href="/" aria-label="Ambaron home">Ambaron</a>',
    );
    expect(nav).not.toMatch(/Get started|Log in|Pricing|kt-nav__links/);
    expect(html).not.toContain('action="/signup"');
  });

  it("stores what the directory stores on a yes, and says no request goes before the address is confirmed", async () => {
    const { dealer, token } = await invited();
    const { status, html } = await ask(`${DEALER_INVITE_PATH}${token}`, form(YES));
    expect(status).toBe(200);
    expect(html).toContain(
      "Ambaron does not use <strong>quotes@bayside.example</strong> as your dealership's address for price requests until that address is confirmed.",
    );
    expect(html).not.toContain("an email is on its way");
    // The directory's answer cannot tell whether a confirmation email will go, so the page never
    // says that one is on its way.
    expect(html).not.toMatch(/on its way|Check your email/);
    const [optin] = await optinsOf(dealer.id);
    expect(optin).toMatchObject({
      door: "invite",
      designatedAddress: "quotes@bayside.example",
      agreedByName: "Pat Example",
      agreedByRole: "BDC Director",
      status: "unconfirmed",
      confirmation: "pending",
    });
    // The fields as the page received them, one to a line.
    expect(optin?.evidence).toBe(
      "address= Quotes@Bayside.example \nname=Pat Example\nrole=BDC Director",
    );
    // Used up: the link is now dead.
    expect((await ask(`${DEALER_INVITE_PATH}${token}`)).status).toBe(404);
  });

  it("shows a refusal in the directory's own words, keeps what was typed, and leaves the invite usable", async () => {
    const { dealer, token } = await invited();
    const missing = await ask(`${DEALER_INVITE_PATH}${token}`, form({ ...YES, role: "  " }));
    expect(missing.status).toBe(400);
    expect(missing.html).toContain(escapeHtml(OPT_IN_REFUSED.missing));
    expect(missing.html).toContain(`<strong>${escapeHtml(dealer.name)}</strong>`);
    expect(missing.html).toContain(`value="${escapeHtml(YES.address)}"`);
    const bad = await ask(
      `${DEALER_INVITE_PATH}${token}`,
      form({ ...YES, address: "not an address" }),
    );
    expect(bad.status).toBe(400);
    expect(bad.html).toContain(escapeHtml(OPT_IN_REFUSED.address));
    // An address longer than an address may be is refused whole, never cut into another.
    const long = await ask(
      `${DEALER_INVITE_PATH}${token}`,
      form({ ...YES, address: `${"a".repeat(250)}@bayside.example` }),
    );
    expect(long.status).toBe(400);
    expect(long.html).toContain(escapeHtml(OPT_IN_REFUSED.address));
    expect(await optinsOf(dealer.id)).toEqual([]);
    expect((await ask(`${DEALER_INVITE_PATH}${token}`)).status).toBe(200);
    expect((await ask(`${DEALER_INVITE_PATH}${token}`, form(YES))).status).toBe(200);
  });

  it("holds a name and a role to 100 characters before they reach the directory", async () => {
    const { dealer, token } = await invited();
    await ask(
      `${DEALER_INVITE_PATH}${token}`,
      form({ ...YES, name: `  ${"N".repeat(150)}`, role: "R".repeat(150) }),
    );
    const [optin] = await optinsOf(dealer.id);
    expect(optin?.agreedByName).toBe("N".repeat(100));
    expect(optin?.agreedByRole).toBe("R".repeat(100));
  });

  it("escapes a hostile dealership name", async () => {
    const { dealer, token } = await invited();
    const hostile = `<img src=x onerror=alert(1)> "Bay" & 'Side'`;
    await systemRun(database.db, (tx) =>
      tx.update(dealers).set({ name: hostile }).where(eq(dealers.id, dealer.id)),
    );
    const { html } = await ask(`${DEALER_INVITE_PATH}${token}`);
    expect(html).not.toContain("<img");
    expect(html).toContain(escapeHtml(hostile));
    const refused = await ask(`${DEALER_INVITE_PATH}${token}`, form({ ...YES, name: "" }));
    expect(refused.html).not.toContain("<img");
    expect(refused.html).toContain(escapeHtml(hostile));
  });
});

describe("the confirmation page", () => {
  it("confirms nothing when its link is opened, ten times", async () => {
    const { dealer, confirmToken } = await confirmable();
    for (let i = 0; i < 10; i += 1) {
      const { status, html } = await ask(`${DEALER_CONFIRM_PATH}${confirmToken}`);
      expect(status).toBe(200);
      expect(html).toContain('<form class="kt-dealer__form" method="post">');
      expect(html).toContain(
        '<button class="btn btn--lg btn--block" type="submit">Confirm</button>',
      );
    }
    expect((await optinsOf(dealer.id))[0]?.status).toBe("unconfirmed");
    expect((await dealerNow(dealer.id))?.agreedAddress).toBe(null);
  });

  it("confirms once on the button's POST, naming the dealership, and a second POST gets the dead page", async () => {
    const { dealer, address, confirmToken } = await confirmable();
    const first = await ask(`${DEALER_CONFIRM_PATH}${confirmToken}`, form({}));
    expect(first.status).toBe(200);
    expect(first.html).toContain("Address confirmed");
    expect(first.html).toContain(`<strong>${escapeHtml(dealer.name)}</strong>`);
    expect(first.html).toContain('"stop" alone on the first line');
    expect(first.html).toContain("Ambaron is an AI assistant writing for car buyers.");
    expect((await dealerNow(dealer.id))?.agreedAddress).toBe(address);
    const second = await ask(`${DEALER_CONFIRM_PATH}${confirmToken}`, form({}));
    expect(second.status).toBe(404);
    expect(second.html).toBe((await ask(`${DEALER_INVITE_PATH}${"x".repeat(43)}`)).html);
  });
});

describe("a link that does not work", () => {
  it("gives the same bytes for an unknown, used, expired and withdrawn link, on both paths", async () => {
    const unknown = "q".repeat(43);
    const used = await invited();
    await ask(`${DEALER_INVITE_PATH}${used.token}`, form(YES));
    const expired = await invited();
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerInvites)
        .set({
          expiresAt: sql`now() - interval '1 minute'`,
          createdAt: sql`now() - interval '46 days'`,
        })
        .where(eq(dealerInvites.dealerId, expired.dealer.id)),
    );
    const withdrawn = await invited();
    await withdrawDealer(database.db, withdrawn.dealer.id);
    const replaced = await invited();
    await makeInvite(database.db, {
      dealerId: replaced.dealer.id,
      invitedAddress: "sales@bayside.example",
      days: 45,
      baseUrl: BASE,
    });
    const usedConfirm = await confirmable();
    await ask(`${DEALER_CONFIRM_PATH}${usedConfirm.confirmToken}`, form({}));
    const expiredConfirm = await confirmable();
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerOptins)
        .set({ confirmExpiresAt: sql`now() - interval '1 minute'` })
        .where(eq(dealerOptins.dealerId, expiredConfirm.dealer.id)),
    );
    const withdrawnConfirm = await confirmable();
    await withdrawDealer(database.db, withdrawnConfirm.dealer.id);
    const liveConfirm = await confirmable();

    // A confirmation link's GET reads nothing, so it is the same page, byte for byte, whatever
    // state its token is in: live, used, expired, withdrawn or unknown.
    const confirmGets = await Promise.all(
      [
        liveConfirm.confirmToken,
        usedConfirm.confirmToken,
        expiredConfirm.confirmToken,
        withdrawnConfirm.confirmToken,
        unknown,
      ].map((token) => ask(`${DEALER_CONFIRM_PATH}${token}`)),
    );
    for (const [index, answer] of confirmGets.entries()) {
      expect(answer.status, `GET ${index}`).toBe(200);
      expect(answer.html, `GET ${index}`).toBe(confirmGets[0]?.html);
    }
    expect(confirmGets[0]?.html).toContain("Confirm this address");

    const answers = [
      await ask(`${DEALER_INVITE_PATH}${unknown}`),
      await ask(`${DEALER_INVITE_PATH}${unknown}`, form(YES)),
      await ask(`${DEALER_INVITE_PATH}not-a-token`),
      await ask(`${DEALER_INVITE_PATH}`),
      await ask(`${DEALER_INVITE_PATH}${unknown}/more`),
      await ask(`${DEALER_INVITE_PATH}${used.token}`),
      await ask(`${DEALER_INVITE_PATH}${used.token}`, form(YES)),
      await ask(`${DEALER_INVITE_PATH}${expired.token}`),
      await ask(`${DEALER_INVITE_PATH}${expired.token}`, form(YES)),
      await ask(`${DEALER_INVITE_PATH}${withdrawn.token}`),
      await ask(`${DEALER_INVITE_PATH}${withdrawn.token}`, form(YES)),
      await ask(`${DEALER_INVITE_PATH}${replaced.token}`),
      await ask(`${DEALER_CONFIRM_PATH}${unknown}`, form({})),
      await ask(`${DEALER_CONFIRM_PATH}${usedConfirm.confirmToken}`, form({})),
      await ask(`${DEALER_CONFIRM_PATH}${expiredConfirm.confirmToken}`, form({})),
      await ask(`${DEALER_CONFIRM_PATH}${withdrawnConfirm.confirmToken}`, form({})),
      await ask(`${DEALER_CONFIRM_PATH}`, form({})),
    ];
    const [first] = answers;
    expect(first?.html).toContain("This link does not work");
    for (const [index, answer] of answers.entries()) {
      expect(answer.status, String(index)).toBe(404);
      expect(answer.html, String(index)).toBe(first?.html);
      expect(answer.response.headers.get("content-security-policy"), String(index)).toBe(
        PRIVATE_CSP,
      );
    }
    // Nothing was used up or confirmed by any of it.
    expect(await optinsOf(expired.dealer.id)).toEqual([]);
    expect(await optinsOf(withdrawn.dealer.id)).toEqual([]);
    for (const made of [expiredConfirm, withdrawnConfirm, liveConfirm]) {
      expect((await dealerNow(made.dealer.id))?.agreedAddress).toBe(null);
    }
    // The live one still confirms on its button: the GETs above used nothing up.
    expect((await ask(`${DEALER_CONFIRM_PATH}${liveConfirm.confirmToken}`, form({}))).status).toBe(
      200,
    );
  });
});

describe("both paths", () => {
  it("hold the private class: its headers, no script, no inline style, nothing from another site", async () => {
    const { token } = await invited();
    const { confirmToken } = await confirmable();
    const pages = [
      await ask(`${DEALER_INVITE_PATH}${token}`),
      await ask(`${DEALER_INVITE_PATH}${token}`, form({ ...YES, name: "" })),
      await ask(`${DEALER_CONFIRM_PATH}${confirmToken}`),
      await ask(`${DEALER_CONFIRM_PATH}${"z".repeat(43)}`, form({})),
    ];
    for (const { response, html } of pages) {
      expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/<style|\sstyle=|\son[a-z]+=/i);
      expect(html).not.toMatch(/(?:https?:)?\/\/[a-z0-9]/i);
      expect(html).toContain('<meta name="robots" content="noindex">');
    }
  });

  it("never write the token into a page or a log line", async () => {
    const spies = LEVELS.map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const { token } = await invited();
    const { confirmToken } = await confirmable();
    const bodies = [
      (await ask(`${DEALER_INVITE_PATH}${token}`)).html,
      (await ask(`${DEALER_INVITE_PATH}${token}`, form({ ...YES, role: "" }))).html,
      (await ask(`${DEALER_INVITE_PATH}${token}`, form(YES))).html,
      (await ask(`${DEALER_INVITE_PATH}${token}`)).html,
      (await ask(`${DEALER_CONFIRM_PATH}${confirmToken}`)).html,
      (await ask(`${DEALER_CONFIRM_PATH}${confirmToken}`, form({}))).html,
      (await ask(`${DEALER_CONFIRM_PATH}${confirmToken}`, form({}))).html,
    ];
    for (const secret of [token, confirmToken]) {
      expect(secret.length).toBeGreaterThan(20);
      for (const body of bodies) {
        expect(body).not.toContain(secret);
      }
      for (const spy of spies) {
        for (const call of spy.mock.calls) {
          expect(call.map(String).join(" ")).not.toContain(secret);
        }
      }
    }
  });

  it("refuse a form posted from another site, and use nothing up", async () => {
    const { dealer, token } = await invited();
    const { dealer: confirming, confirmToken } = await confirmable();
    for (const path of [`${DEALER_INVITE_PATH}${token}`, `${DEALER_CONFIRM_PATH}${confirmToken}`]) {
      const refused = await ask(path, form(YES, { "sec-fetch-site": "cross-site" }));
      expect(refused.status, path).toBe(403);
      expect(refused.html).toContain("Nothing was changed");
      expect(refused.response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
      expect(refused.response.headers.get("cache-control")).toBe("no-store");
    }
    expect(await optinsOf(dealer.id)).toEqual([]);
    expect((await optinsOf(confirming.id))[0]?.status).toBe("unconfirmed");
    expect((await ask(`${DEALER_INVITE_PATH}${token}`)).status).toBe(200);
  });

  it("are linked from no page of the site", async () => {
    for (const path of ["/", "/pricing", "/calculator", "/signin", "/signup"]) {
      const { html } = await ask(path);
      expect(html, path).not.toContain("dealer-invite");
      expect(html, path).not.toContain("dealer-confirm");
    }
  });
});
