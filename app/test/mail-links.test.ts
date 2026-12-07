// The links in an email to a customer (docs/alerts.md, "Alerts by email"): their tokens, and the
// pages behind them through the app's own routes. A car's link goes only to the stored listing's own
// page and counts a person's press, never a scanner's; the stop link's GET changes nothing and its
// POST, from a mail program on another site, stops one search's alert email or all email. Every
// customer, address and car is made up. Nothing reaches the network.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  carLink,
  isScanner,
  MAIL_STOP_PATH,
  readCarToken,
  readResumeToken,
  readStopToken,
  resumeLink,
  stopLink,
} from "../src/alerts/mail-links.js";
import { MAIL_PAGE_WORDS } from "../src/alerts/mail-pages.js";
import type { Database } from "../src/db/client.js";
import { listings } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { Vault } from "../src/secrets/vault.js";
import { escapeHtml } from "../src/site/html.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import { freshDatabase, type Harness, harness } from "./helpers.js";
import {
  activeSearch,
  cleanCar,
  customerRow,
  mailAction,
  searchRow,
  storedCars,
  webCustomer,
} from "./watch-mail-fixtures.js";

const BASE = "https://ambaron.test";
const BROWSER =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const LEVELS = ["log", "info", "warn", "error", "debug"] as const;

let database: Database;
let h: Harness;
beforeAll(async () => {
  database = await freshDatabase();
  h = harness(database);
});
afterAll(async () => {
  await database.close();
});

function path(link: string): string {
  return link.slice(BASE.length);
}

async function ask(target: string, init?: RequestInit) {
  const response = await h.ambaron.http.request(target, init);
  return { status: response.status, html: await response.text(), response };
}

function form(headers: Record<string, string> = {}, body = ""): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body,
  };
}

/** A mail program's one-click POST (RFC 8058): from no site of ours, with no cookie. */
const ONE_CLICK = form({ "sec-fetch-site": "cross-site" }, "List-Unsubscribe=One-Click");

/** A customer with a search, two stored cars and the email that showed them. */
async function emailedCustomer() {
  const db = h.ambaron.db;
  const now = h.clock.now();
  const { customerId } = await webCustomer(db);
  const searchId = await activeSearch(db, customerId);
  const cars = await storedCars(db, customerId, searchId, [cleanCar(), cleanCar()], now);
  const ids = cars.map((car) => car.id);
  const actionId = await mailAction(db, customerId, {
    kind: "alert",
    searchId,
    lead: "Two new matches.",
    cars: ids,
    unasked: true,
  });
  return { customerId, searchId, cars, actionId };
}

describe("the tokens", () => {
  it("name what they were made for and check only under the vault and the kind that made them", () => {
    const vault = Vault.ephemeral();
    const other = Vault.ephemeral();
    const [a, b] = [randomUUID(), randomUUID()];
    const car = path(carLink(BASE, vault, a, b)).slice("/go/".length);
    expect(readCarToken(vault, car)).toEqual({ actionId: a, listingId: b });
    expect(readCarToken(other, car)).toBeUndefined();
    // A car's token is never a resume link's, though both name two ids.
    expect(readResumeToken(vault, car)).toBeUndefined();
    const stop = path(stopLink(BASE, vault, a, b)).slice(MAIL_STOP_PATH.length);
    expect(readStopToken(vault, stop)).toEqual({ customerId: a, searchId: b });
    const all = path(stopLink(BASE, vault, a, null)).slice(MAIL_STOP_PATH.length);
    expect(all).toMatch(/\.all\./);
    expect(readStopToken(vault, all)).toEqual({ customerId: a, searchId: null });
    const pausedAt = new Date("2026-12-01T09:30:00.123Z");
    const resume = path(resumeLink(BASE, vault, a, b, pausedAt)).slice("/mail-resume/".length);
    expect(readResumeToken(vault, resume)).toEqual({ customerId: a, searchId: b, pausedAt });
    // The pause's moment is under the mac: another moment does not check.
    const [, , at, mac] = resume.split(".");
    expect(readResumeToken(vault, `${a}.${b}.${Number(at) + 1}.${mac}`)).toBeUndefined();
    expect(readResumeToken(other, resume)).toBeUndefined();
    for (const bad of [`${car}0`, car.toUpperCase(), car.replace(/.$/, "0"), "", "x.y.z"]) {
      if (bad !== car) {
        expect(readCarToken(vault, bad), bad).toBeUndefined();
      }
    }
    // A token's parts cannot be swapped: the mac is of both, in order.
    const swapped = `${b}.${a}.${car.split(".")[2]}`;
    expect(readCarToken(vault, swapped)).toBeUndefined();
  });

  it("takes a link's address from the site's base, whatever path or query the base has", () => {
    const vault = Vault.ephemeral();
    const link = stopLink("https://Ambaron.TEST/some/path?q=1", vault, randomUUID(), null);
    expect(link.startsWith("https://ambaron.test/mail-stop/")).toBe(true);
  });

  it("tells the known mail scanners and link previewers from a browser", () => {
    expect(isScanner(BROWSER)).toBe(false);
    for (const agent of [
      undefined,
      "",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/534+ (KHTML, like Gecko) BingPreview/1.0b",
      "Microsoft Office/16.0 (Windows NT 10.0; Microsoft Outlook 16.0.4266; Pro)",
      "Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)",
      "Barracuda Sentinel (EE)",
      "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
      "curl/8.4.0",
      "python-requests/2.31",
    ]) {
      expect(isScanner(agent), String(agent)).toBe(true);
    }
  });
});

describe("a car's link", () => {
  it("sends a person on to the stored listing's own page and counts the press", async () => {
    const { customerId, cars, actionId } = await emailedCustomer();
    const [first] = cars;
    const link = carLink(BASE, h.ambaron.vault, actionId, first?.id ?? "");
    const { status, response } = await ask(path(link), { headers: { "user-agent": BROWSER } });
    expect(status).toBe(302);
    expect(response.headers.get("location")).toBe(first?.pageUrl);
    expect((await customerRow(h.ambaron.db, customerId))?.mailActiveAt).toEqual(h.clock.now());
  });

  it("records nothing for a HEAD or a scanner, and still answers them alike", async () => {
    const { customerId, cars, actionId } = await emailedCustomer();
    const link = path(carLink(BASE, h.ambaron.vault, actionId, cars[1]?.id ?? ""));
    const head = await ask(link, { method: "HEAD", headers: { "user-agent": BROWSER } });
    expect(head.status).toBe(302);
    const scanned = await ask(link, { headers: { "user-agent": "BingPreview/1.0b" } });
    expect(scanned.status).toBe(302);
    expect((await customerRow(h.ambaron.db, customerId))?.mailActiveAt).toBeNull();
  });

  it("shows the car as no longer listed when it is gone or past its time, and goes nowhere", async () => {
    const { cars, actionId } = await emailedCustomer();
    const [first, second] = cars;
    await systemRun(h.ambaron.db, async (tx) => {
      await tx
        .update(listings)
        .set({ status: "gone" })
        .where(eq(listings.id, first?.id ?? ""));
      await tx
        .update(listings)
        .set({ expiresAt: new Date(h.clock.now().getTime() - 1) })
        .where(eq(listings.id, second?.id ?? ""));
    });
    for (const car of [first, second]) {
      const link = path(carLink(BASE, h.ambaron.vault, actionId, car?.id ?? ""));
      const { status, html, response } = await ask(link, { headers: { "user-agent": BROWSER } });
      expect(status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expect(html).toContain(escapeHtml(MAIL_PAGE_WORDS.goneHeading));
    }
  });

  it("is a dead link for a bad mac, a car the email did not show, or another kind of email", async () => {
    const { cars, actionId, customerId, searchId } = await emailedCustomer();
    const other = await storedCars(h.ambaron.db, customerId, searchId, [cleanCar()], h.clock.now());
    const vault = h.ambaron.vault;
    const notThisEmail = path(carLink(BASE, vault, actionId, other[0]?.id ?? ""));
    const badMac = path(carLink(BASE, Vault.ephemeral(), actionId, cars[0]?.id ?? ""));
    const noEmail = path(carLink(BASE, vault, randomUUID(), cars[0]?.id ?? ""));
    for (const link of [notThisEmail, badMac, noEmail, "/go/", "/go/x", "/go/a/b"]) {
      const { status, html } = await ask(link, { headers: { "user-agent": BROWSER } });
      expect(status, link).toBe(404);
      expect(html).toContain(escapeHtml(MAIL_PAGE_WORDS.deadHeading));
    }
    expect((await customerRow(h.ambaron.db, customerId))?.mailActiveAt).toBeNull();
  });
});

describe("the stop link", () => {
  it("shows its buttons and changes nothing when opened", async () => {
    const { customerId, searchId } = await emailedCustomer();
    const link = path(stopLink(BASE, h.ambaron.vault, customerId, searchId));
    const { status, html } = await ask(link);
    expect(status).toBe(200);
    expect(html).toContain(escapeHtml(MAIL_PAGE_WORDS.stopSearchButton));
    expect(html).toContain(escapeHtml(MAIL_PAGE_WORDS.stopAllButton));
    expect((await searchRow(h.ambaron.db, searchId))?.mailOffAt).toBeNull();
    expect((await customerRow(h.ambaron.db, customerId))?.mailOffAt).toBeNull();
    const all = path(stopLink(BASE, h.ambaron.vault, customerId, null));
    const onlyAll = await ask(all);
    expect(onlyAll.html).toContain(escapeHtml(MAIL_PAGE_WORDS.stopAllButton));
    expect(onlyAll.html).not.toContain(escapeHtml(MAIL_PAGE_WORDS.stopSearchButton));
  });

  it("stops that search's alert email on a mail program's one-click POST, with a 200 page", async () => {
    const { customerId, searchId } = await emailedCustomer();
    const link = path(stopLink(BASE, h.ambaron.vault, customerId, searchId));
    const { status, html, response } = await ask(link, ONE_CLICK);
    expect(status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(html).toContain(escapeHtml(MAIL_PAGE_WORDS.searchStoppedHeading));
    const stopped = (await searchRow(h.ambaron.db, searchId))?.mailOffAt;
    expect(stopped).toEqual(h.clock.now());
    expect((await customerRow(h.ambaron.db, customerId))?.mailOffAt).toBeNull();
    // A second press keeps the first moment.
    h.clock.advanceMinutes(1);
    await ask(link, ONE_CLICK);
    expect((await searchRow(h.ambaron.db, searchId))?.mailOffAt).toEqual(stopped);
  });

  it("stops all email from the page's second button, and from an all-email link's one click", async () => {
    const first = await emailedCustomer();
    const link = path(stopLink(BASE, h.ambaron.vault, first.customerId, first.searchId));
    const { html } = await ask(link, form({ "sec-fetch-site": "same-origin" }, "what=all"));
    expect(html).toContain(escapeHtml(MAIL_PAGE_WORDS.allStoppedHeading));
    expect((await customerRow(h.ambaron.db, first.customerId))?.mailOffAt).toEqual(h.clock.now());
    expect((await searchRow(h.ambaron.db, first.searchId))?.mailOffAt).toBeNull();
    const second = await emailedCustomer();
    const all = path(stopLink(BASE, h.ambaron.vault, second.customerId, null));
    expect((await ask(all, ONE_CLICK)).html).toContain(
      escapeHtml(MAIL_PAGE_WORDS.allStoppedHeading),
    );
    expect((await customerRow(h.ambaron.db, second.customerId))?.mailOffAt).toEqual(h.clock.now());
  });

  it("stops nothing for another customer's search named under one's own token", async () => {
    const mine = await emailedCustomer();
    const theirs = await emailedCustomer();
    const link = path(stopLink(BASE, h.ambaron.vault, mine.customerId, theirs.searchId));
    expect((await ask(link, ONE_CLICK)).status).toBe(200);
    expect((await searchRow(h.ambaron.db, theirs.searchId))?.mailOffAt).toBeNull();
  });

  it("answers a bad mac or anything else under the path with the dead link, and records nothing", async () => {
    const { customerId, searchId } = await emailedCustomer();
    const bad = path(stopLink(BASE, Vault.ephemeral(), customerId, searchId));
    for (const target of [bad, "/mail-stop/", "/mail-stop/x/y"]) {
      expect((await ask(target, ONE_CLICK)).status, target).toBe(404);
      expect((await ask(target)).status, target).toBe(404);
    }
    expect((await searchRow(h.ambaron.db, searchId))?.mailOffAt).toBeNull();
  });
});

describe("the pages behind the links", () => {
  it("hold the private class: its headers, no script, no inline style, nothing from another site", async () => {
    const { customerId, searchId, actionId, cars } = await emailedCustomer();
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(listings)
        .set({ status: "gone" })
        .where(eq(listings.id, cars[0]?.id ?? "")),
    );
    const vault = h.ambaron.vault;
    const stop = path(stopLink(BASE, vault, customerId, searchId));
    const pages = [
      await ask(path(carLink(BASE, vault, actionId, cars[0]?.id ?? "")), {
        headers: { "user-agent": BROWSER },
      }),
      await ask("/go/nothing"),
      await ask(stop),
      await ask(stop, ONE_CLICK),
      await ask(path(resumeLink(BASE, vault, customerId, searchId, new Date()))),
    ];
    for (const { response, html } of pages) {
      expect(response.headers.get("content-security-policy")).toBe(PRIVATE_CSP);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/<style|\sstyle=|\son[a-z]+=/i);
      expect(html).not.toMatch(/(?:https?:)?\/\/[a-z0-9]/i);
    }
  });

  it("never write a token into a page or a log line", async () => {
    const spies = LEVELS.map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    try {
      const { customerId, searchId } = await emailedCustomer();
      const link = path(stopLink(BASE, h.ambaron.vault, customerId, searchId));
      const token = link.slice(MAIL_STOP_PATH.length);
      for (const body of [(await ask(link)).html, (await ask(link, ONE_CLICK)).html]) {
        expect(body).not.toContain(token);
        expect(body).not.toContain(customerId);
      }
      for (const spy of spies) {
        for (const call of spy.mock.calls) {
          expect(call.map(String).join(" ")).not.toContain(token);
        }
      }
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  });
});
