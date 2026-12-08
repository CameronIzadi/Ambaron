// A dealer's stop link (docs/dealers.md, "The stop link"): its token, the link and the one-click
// headers code writes into an email at send time, and the page behind it, through the app's own
// routes. Every dealer and address is invented, on .example and .test names. Nothing reaches the
// network.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DefiniteFailure } from "../src/channels/types.js";
import type { Database } from "../src/db/client.js";
import {
  dealerOptins,
  dealerSuppressionSources,
  dealerSuppressions,
  dealers,
  dealerThreads,
} from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import { deskUrl } from "../src/dealers/desk-link.js";
import {
  DEALER_CONFIRM_PATH,
  DEALER_INVITE_PATH,
  makeInvite,
  STOP_LINK_SOURCE,
  sendDealerConfirmations,
} from "../src/dealers/directory.js";
import type { FakeDealerEmail } from "../src/dealers/fake.js";
import { DEALER_STOP_WORDS } from "../src/dealers/invite-pages.js";
import { dealerEmailFor } from "../src/dealers/outgoing.js";
import { isSuppressed } from "../src/dealers/reach.js";
import { DEALER_DESK_MARKER, DEALER_STOP_MARKER } from "../src/dealers/reply-wording.js";
import { oneClickHeaders } from "../src/dealers/ses.js";
import {
  DEALER_STOP_PATH,
  dealerOfStopToken,
  dealerStopToken,
  dealerStopUrl,
} from "../src/dealers/stop-link.js";
import { Vault } from "../src/secrets/vault.js";
import { PRIVATE_CSP } from "../src/site/policy.js";
import {
  DOMAIN,
  listApp,
  listedDealer,
  newBuyer,
  threadWith,
  unique,
} from "./dealer-list-fixtures.js";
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

function form(headers: Record<string, string> = {}, body = ""): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body,
  };
}

/** A mail program's one-click POST (RFC 8058): from no site, with no cookie, the one field. */
const ONE_CLICK = form({ "sec-fetch-site": "cross-site" }, "List-Unsubscribe=One-Click");

async function ask(path: string, init?: RequestInit) {
  const response = await h.ambaron.http.request(path, init);
  return { status: response.status, html: await response.text(), response };
}

const pathOf = (dealerId: string) =>
  `${DEALER_STOP_PATH}${dealerStopToken(h.ambaron.vault, dealerId)}`;

async function dealerNow(id: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(dealers).where(eq(dealers.id, id)),
  );
  return row;
}

async function suppressionsOf(dealerId: string) {
  return systemRun(database.db, async (tx) => {
    const rows = await tx
      .select()
      .from(dealerSuppressions)
      .where(eq(dealerSuppressions.dealerId, dealerId));
    const sources = await Promise.all(
      rows.map((row) =>
        tx
          .select()
          .from(dealerSuppressionSources)
          .where(eq(dealerSuppressionSources.suppressionId, row.id)),
      ),
    );
    return { rows, sources: sources.flat() };
  });
}

const suppressed = (dealerId: string) =>
  systemRun(database.db, (tx) => isSuppressed(tx, { dealerId }));

async function threadNow(id: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(dealerThreads).where(eq(dealerThreads.id, id)),
  );
  return row;
}

/** A dealer on the list with an open thread for each of two buyers, and a confirmed agreed address. */
async function dealerWithTwoBuyers() {
  const dealer = await listedDealer(h);
  const first = await newBuyer(h);
  const second = await newBuyer(h);
  const address = dealer.publishedAddress ?? "";
  const threads = [
    await threadWith(h, first.scope, dealer, address),
    await threadWith(h, second.scope, dealer, address),
  ];
  // Its own yes, through its invite and the confirmation email, as the dealer would give it.
  const made = await makeInvite(database.db, {
    dealerId: dealer.id,
    invitedAddress: address,
    days: 45,
    baseUrl: BASE,
  });
  if (made.status !== "made" && made.status !== "replaced") {
    throw new Error("the invite should be made");
  }
  const agreed = `${unique("quotes")}@${address.split("@")[1]}`;
  const inviteToken = made.link.slice(
    made.link.indexOf(DEALER_INVITE_PATH) + DEALER_INVITE_PATH.length,
  );
  const accepted = await ask(
    `${DEALER_INVITE_PATH}${inviteToken}`,
    form({}, new URLSearchParams({ address: agreed, name: "Pat Example", role: "BDC" }).toString()),
  );
  expect(accepted.status).toBe(200);
  await sendDealerConfirmations(database.db, {
    adapter: fake,
    baseUrl: BASE,
    domain: DOMAIN,
    localPart: "dealers",
    confirmDays: 14,
    otherDomain: "send",
  });
  const text = fake.sent.filter((sent) => sent.email.to === agreed).at(-1)?.email.text ?? "";
  const link = /https:\/\/\S+/.exec(text)?.[0] ?? "";
  const confirmToken = link.slice(link.indexOf(DEALER_CONFIRM_PATH) + DEALER_CONFIRM_PATH.length);
  expect((await ask(`${DEALER_CONFIRM_PATH}${confirmToken}`, form())).status).toBe(200);
  expect((await dealerNow(dealer.id))?.agreedAddress).toBe(agreed);
  return { dealer, threads };
}

describe("the stop link's token", () => {
  it("names the dealer and checks only under the vault that made it", () => {
    const vault = h.ambaron.vault;
    const id = randomUUID();
    const token = dealerStopToken(vault, id);
    expect(token).toMatch(/^[0-9a-f-]{36}\.[0-9a-f]{32}$/);
    expect(dealerOfStopToken(vault, token)).toBe(id);
    // The same dealer, the same link, every time: nothing is stored when an email is sent.
    expect(dealerStopToken(vault, id.toUpperCase())).toBe(token);
    expect(dealerStopUrl(`${BASE}/`, vault, id)).toBe(`${BASE}${DEALER_STOP_PATH}${token}`);
    // Built by the URL parser: a base address's query, fragment or path never takes the page's
    // path in, and an upper-case scheme or host comes out in lower case, so the headers go too.
    for (const base of [
      "https://app.example?tag=test",
      "https://app.example/?tag=test#top",
      "https://app.example/some/path/",
      "HTTPS://App.Example",
    ]) {
      const link = dealerStopUrl(base, vault, id);
      expect(link, base).toBe(`https://app.example${DEALER_STOP_PATH}${token}`);
      expect(new URL(link).pathname, base).toBe(`${DEALER_STOP_PATH}${token}`);
      expect(oneClickHeaders(link), base).toHaveLength(2);
    }

    const other = new Vault(Buffer.alloc(32, 7));
    expect(dealerOfStopToken(other, token)).toBeUndefined();
    const [, mac] = token.split(".") as [string, string];
    const flipped = `${mac.slice(0, -1)}${mac.endsWith("0") ? "1" : "0"}`;
    for (const bad of [
      `${id}.${flipped}`,
      `${randomUUID()}.${mac}`,
      token.toUpperCase(),
      `${token}0`,
      token.slice(0, -1),
      `${id}${mac}`,
      `${id}.`,
      "",
      `../${token}`,
    ]) {
      expect(dealerOfStopToken(vault, bad), bad).toBeUndefined();
    }
  });
});

describe("an email with the stop link's marker", () => {
  const payload = (threadId: string) => ({
    threadId,
    subject: "Out-the-door price request",
    text: `Hello,\n\nTo stop all email, open this link: ${DEALER_STOP_MARKER}\n`,
  });

  it("is written with the dealer's link in its words and as its unsubscribe address", async () => {
    const dealer = await listedDealer(h);
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, dealer.publishedAddress ?? "");
    const link = dealerStopUrl(BASE, h.ambaron.vault, dealer.id);
    const { email } = await buyer.scope.run((tx) =>
      dealerEmailFor(tx, payload(thread.id), { stopLink: () => link }),
    );
    expect(email.text).toBe(`Hello,\n\nTo stop all email, open this link: ${link}\n`);
    expect(email.unsubscribeUrl).toBe(link);
  });

  it("is never written with the marker in it: refused with no way to write the link, or no dealer", async () => {
    const dealer = await listedDealer(h);
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, dealer.publishedAddress ?? "");
    await expect(buyer.scope.run((tx) => dealerEmailFor(tx, payload(thread.id)))).rejects.toThrow(
      DefiniteFailure,
    );
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`update dealer_threads set dealer_id = null, pass_id = null where id = ${thread.id}`,
      ),
    );
    await expect(
      buyer.scope.run((tx) =>
        dealerEmailFor(tx, payload(thread.id), { stopLink: () => `${BASE}/dealer-stop/x` }),
      ),
    ).rejects.toThrow("the email's stop link cannot be written");
  });

  it("writes the thread's Desk link in place of the Desk marker, and never sends the marker", async () => {
    const dealer = await listedDealer(h);
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, dealer.publishedAddress ?? "");
    const desk = deskUrl(BASE, h.ambaron.vault, thread.id);
    const stop = dealerStopUrl(BASE, h.ambaron.vault, dealer.id);
    const both = {
      ...payload(thread.id),
      text: `Hello,\n\nOr use this form: ${DEALER_DESK_MARKER}\n\nTo stop all email, open this link: ${DEALER_STOP_MARKER}\n`,
    };
    const written = await buyer.scope.run((tx) =>
      dealerEmailFor(tx, both, {
        stopLink: () => stop,
        deskLink: (id) => deskUrl(BASE, h.ambaron.vault, id),
      }),
    );
    expect(written.email.text).toBe(
      `Hello,\n\nOr use this form: ${desk}\n\nTo stop all email, open this link: ${stop}\n`,
    );
    expect(written.deskUrl).toBe(desk);
    expect(written.email.unsubscribeUrl).toBe(stop);
    await expect(
      buyer.scope.run((tx) => dealerEmailFor(tx, both, { stopLink: () => stop })),
    ).rejects.toThrow("the email's quote form link cannot be written");
    const plain = await buyer.scope.run((tx) =>
      dealerEmailFor(tx, payload(thread.id), { stopLink: () => stop, deskLink: () => desk }),
    );
    expect(plain.deskUrl).toBeUndefined();
  });

  it("without the marker is written as before, with no unsubscribe address", async () => {
    const dealer = await listedDealer(h);
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, dealer.publishedAddress ?? "");
    const { email } = await buyer.scope.run((tx) =>
      dealerEmailFor(tx, { ...payload(thread.id), text: "Hello.\n" }),
    );
    expect(email.text).toBe("Hello.\n");
    expect(email.unsubscribeUrl).toBeUndefined();
  });
});

describe("the stop page", () => {
  it("shows the same button for every token, and opening it changes nothing", async () => {
    const { dealer } = await dealerWithTwoBuyers();
    const paths = [
      pathOf(dealer.id),
      pathOf(randomUUID()),
      `${DEALER_STOP_PATH}${"x".repeat(43)}`,
      `${DEALER_STOP_PATH}${dealer.id}.${"0".repeat(32)}`,
    ];
    const answers = [];
    for (const path of paths) {
      answers.push(await ask(path));
      // A prefetch or a HEAD, as a mail scanner makes one.
      answers.push(await ask(path, { headers: { "sec-purpose": "prefetch" } }));
      const head = await h.ambaron.http.request(path, { method: "HEAD" });
      expect(head.status, path).toBe(200);
    }
    for (const answer of answers) {
      expect(answer.status).toBe(200);
      expect(answer.html).toBe(answers[0]?.html);
    }
    const html = answers[0]?.html ?? "";
    expect(html).toContain(DEALER_STOP_WORDS.heading);
    expect(html).toContain(DEALER_STOP_WORDS.button);
    expect(html.match(/<form\b/g)).toHaveLength(1);
    // Posts back to the address it was opened at: no action, and nothing carries the token.
    expect(html).toMatch(/<form [^>]*method="post"/);
    expect(html).not.toMatch(/\saction=/);
    expect(await suppressed(dealer.id)).toBe(false);
    expect((await suppressionsOf(dealer.id)).rows).toEqual([]);
    expect((await dealerNow(dealer.id))?.agreedAddress).not.toBe(null);
  });

  it("records the dealer's no on one press, from a mail program on another site, for every buyer", async () => {
    const { dealer, threads } = await dealerWithTwoBuyers();
    const pressed = await ask(pathOf(dealer.id), ONE_CLICK);
    expect(pressed.status).toBe(200);
    expect(pressed.response.headers.get("location")).toBe(null);
    expect(pressed.html).toContain(DEALER_STOP_WORDS.doneHeading);
    expect(pressed.html).toContain(DEALER_STOP_WORDS.done);
    expect(pressed.html).not.toMatch(/<form\b/);

    // Suppressed for every buyer, from a source that names no buyer and no email.
    expect(await suppressed(dealer.id)).toBe(true);
    const { rows, sources } = await suppressionsOf(dealer.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ scope: "dealer", reason: "opt_out" });
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({
      note: STOP_LINK_SOURCE,
      customerId: null,
      emailId: null,
      reportRef: null,
    });
    // Its yes withdrawn and its agreed address cleared.
    const optins = await systemRun(database.db, (tx) =>
      tx.select().from(dealerOptins).where(eq(dealerOptins.dealerId, dealer.id)),
    );
    expect(optins.map((one) => [one.status, one.withdrawnReason])).toEqual([
      ["withdrawn", "opt_out"],
    ]);
    expect((await dealerNow(dealer.id))?.agreedAddress).toBe(null);
    // Both buyers' open threads closed, with the reason, and neither buyer texted.
    for (const thread of threads) {
      expect(await threadNow(thread.id)).toMatchObject({
        status: "closed",
        closeReason: "opt_out",
      });
    }

    // A second press shows the same page and adds nothing.
    const again = await ask(pathOf(dealer.id), form());
    expect(again.status).toBe(200);
    expect(again.html).toBe(pressed.html);
    const after = await suppressionsOf(dealer.id);
    expect(after.rows).toHaveLength(1);
    expect(after.sources).toHaveLength(1);
  });

  it("takes the page's own button, from this site, with no field at all", async () => {
    const { dealer } = await dealerWithTwoBuyers();
    const pressed = await ask(pathOf(dealer.id), form({ "sec-fetch-site": "same-origin" }));
    expect(pressed.status).toBe(200);
    expect(await suppressed(dealer.id)).toBe(true);
  });

  it("answers a bad mac, a dealer not on the list and anything else with the dead link, and records nothing", async () => {
    const { dealer, threads } = await dealerWithTwoBuyers();
    const token = dealerStopToken(h.ambaron.vault, dealer.id);
    const [, mac] = token.split(".") as [string, string];
    const answers = [
      await ask(`${DEALER_STOP_PATH}${dealer.id}.${mac.split("").reverse().join("")}`, ONE_CLICK),
      await ask(`${DEALER_STOP_PATH}${token.toUpperCase()}`, ONE_CLICK),
      await ask(pathOf(randomUUID()), ONE_CLICK),
      await ask(`${DEALER_STOP_PATH}${"x".repeat(43)}`, ONE_CLICK),
      await ask(DEALER_STOP_PATH, ONE_CLICK),
      await ask(`${pathOf(dealer.id)}/more`, ONE_CLICK),
      await ask(`${pathOf(dealer.id)}/more`),
    ];
    for (const [index, answer] of answers.entries()) {
      expect(answer.status, String(index)).toBe(404);
      expect(answer.html, String(index)).toBe(answers[0]?.html);
      expect(answer.html).toContain("This link does not work");
    }
    expect(await suppressed(dealer.id)).toBe(false);
    for (const thread of threads) {
      expect((await threadNow(thread.id))?.status).toBe("open");
    }
  });

  it("holds the private class: its headers, no script, no inline style, nothing from another site", async () => {
    const { dealer } = await dealerWithTwoBuyers();
    const pages = [
      await ask(pathOf(dealer.id)),
      await ask(pathOf(randomUUID()), ONE_CLICK),
      await ask(pathOf(dealer.id), ONE_CLICK),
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

  it("never writes the token into a page or a log line", async () => {
    const spies = LEVELS.map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const { dealer } = await dealerWithTwoBuyers();
    const token = dealerStopToken(h.ambaron.vault, dealer.id);
    const bodies = [
      (await ask(pathOf(dealer.id))).html,
      (await ask(pathOf(dealer.id), ONE_CLICK)).html,
      (await ask(pathOf(dealer.id), ONE_CLICK)).html,
    ];
    for (const body of bodies) {
      expect(body).not.toContain(token);
      expect(body).not.toContain(dealer.id);
    }
    for (const spy of spies) {
      for (const call of spy.mock.calls) {
        expect(call.map(String).join(" ")).not.toContain(token);
      }
    }
  });

  it("is linked from no page of the site", async () => {
    for (const path of ["/", "/pricing", "/calculator", "/signin", "/signup"]) {
      expect((await ask(path)).html, path).not.toContain("dealer-stop");
    }
  });
});
