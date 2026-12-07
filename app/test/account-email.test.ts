// Signing in by email through its door (src/account/email-door.ts; docs/account.md, "Signing in by
// email"), with the stand-in mail: what an ask stores and mails, the cookie that binds a code to
// the browser that asked, the limits that withhold a mail with the same answer, what a right code
// signs in to or proves, and what housekeeping and a buyer's deletion remove. The routes and pages
// are the next step's: nothing here goes through HTTP.

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { signInCodeMail } from "../src/account/buyer-mail.js";
import { EMAIL_CODE_LIFE_MINUTES, EMAIL_CODES_FROM_ADDRESS } from "../src/account/email-codes.js";
import { EMAIL_COOKIE_LIFE_MS, emailCookieName } from "../src/account/email-door.js";
import type { EmailAsked } from "../src/account/email-types.js";
import { removeAccountRows } from "../src/account/service.js";
import { cleanSignUpEmail } from "../src/account/signups.js";
import type { Database } from "../src/db/client.js";
import { ownerFaults } from "../src/db/schema/live.js";
import {
  customerCards,
  customerIdentities,
  customers,
  emailCodes,
  webAccounts,
  webSessions,
} from "../src/db/schema.js";
import { customerScope, systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce, setCard } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

function site(settings: Record<string, string> = {}, db: Database = database): Harness {
  return harness(db, {
    script: replyOnce("Hi!"),
    signUpRequired: true,
    settings: { BUYER_MAIL: "stand-in", ...settings },
  });
}

let ids = 0;
/** An address no other test uses. */
function fresh(local: string, domain = "example.org"): string {
  ids += 1;
  return `${local}.${ids}@${domain}`;
}

function mailOf(h: Harness) {
  const mail = h.ambaron.fakeBuyerMail;
  if (!mail) {
    throw new Error("the harness has no stand-in mail");
  }
  return mail;
}

function cookieOf(asked: EmailAsked | { kind: string }): string {
  if (asked.kind !== "asked" || !("cookie" in asked)) {
    throw new Error(`not asked: ${asked.kind}`);
  }
  return asked.cookie;
}

async function askSignIn(h: Harness, email: string, address?: string, cookie?: string) {
  return h.ambaron.email.ask({ intent: "signin", email, address, cookie });
}

/** The code in the last mail to an address. */
function codeFor(h: Harness, email: string): string {
  const code = mailOf(h).lastCode(email);
  if (!code) {
    throw new Error(`no code was mailed to ${email}`);
  }
  return code;
}

/** A code that is not this one. */
function otherCode(code: string): string {
  return code === "000000" ? "000001" : "000000";
}

/** A buyer with a phone and a card, made as the owner. */
async function newBuyer(h: Harness, email?: string): Promise<string> {
  const customerId = await systemRun(h.ambaron.db, async (tx) => {
    const [customer] = await tx.insert(customers).values({}).returning({ id: customers.id });
    if (!customer) {
      throw new Error("no customer");
    }
    await tx.insert(customerIdentities).values({
      customerId: customer.id,
      kind: "phone",
      value: newPhone(),
      verifiedAt: new Date(),
    });
    await tx.insert(customerCards).values({ customerId: customer.id, data: {} });
    return customer.id;
  });
  if (email !== undefined) {
    await setCard(customerScope(h.ambaron.db, customerId), {
      email,
      email_verified: "false",
    });
  }
  return customerId;
}

/** A live session a texted link started for a buyer. */
async function linkSession(h: Harness, customerId: string): Promise<string> {
  const now = h.clock.now();
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(webSessions)
      .values({
        customerId,
        via: "link",
        secretHash: `${"ab".repeat(16)}${String(Math.random()).slice(2).padEnd(32, "0")}`.slice(
          0,
          64,
        ),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
        lastUsedAt: now,
        createdAt: now,
      })
      .returning({ id: webSessions.id }),
  );
  if (!row) {
    throw new Error("no session");
  }
  return row.id;
}

async function codeRows(h: Harness, email: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx
      .select()
      .from(emailCodes)
      .where(eq(emailCodes.emailKey, email.toLowerCase()))
      .orderBy(emailCodes.createdAt),
  );
}

async function accountWithProved(h: Harness, email: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(webAccounts).where(eq(webAccounts.provedEmailKey, email.toLowerCase())),
  );
  return row;
}

describe("the door when BUYER_MAIL is off", () => {
  it("is off, mails nothing and stores nothing", async () => {
    const h = harness(database, { script: replyOnce("Hi!") });
    const door = h.ambaron.email;
    expect(door.enabled).toBe(false);
    expect(h.ambaron.fakeBuyerMail).toBeUndefined();
    const email = fresh("off");
    expect(await door.ask({ intent: "signin", email, address: undefined })).toEqual({
      kind: "not_an_address",
    });
    const buyer = await newBuyer(h, fresh("off-card"));
    const sessionId = await linkSession(h, buyer);
    expect(
      await door.ask({
        intent: "verify",
        session: { customerId: buyer, sessionId },
        address: undefined,
      }),
    ).toEqual({ kind: "no_address" });
    expect(await door.pending("anything")).toBeUndefined();
    expect(await door.again({ cookie: "anything", address: undefined })).toEqual({
      kind: "over",
    });
    expect(await door.redeem({ cookie: "anything", code: "123456" })).toEqual({ kind: "over" });
    expect(await codeRows(h, email)).toEqual([]);
  });

  it("is on with the stand-in, and the cookie's name follows the site's scheme", () => {
    expect(site().ambaron.email.enabled).toBe(true);
    expect(emailCookieName("https://ambaron.example")).toBe("__Host-ambaron_email");
    expect(emailCookieName("http://localhost:3000")).toBe("ambaron_email");
    expect(EMAIL_COOKIE_LIFE_MS).toBe(15 * 60_000);
  });
});

describe("asking for a code and signing in with it", () => {
  it("mails exactly the fixed words with the code once, and the first right code makes the account and signs in", async () => {
    const h = site();
    const email = fresh("first");
    const asked = await askSignIn(h, `  ${email.toUpperCase()}  `);
    // Kept as cleanSignUpEmail keeps it: trimmed, the domain in lower case.
    const clean = cleanSignUpEmail(email.toUpperCase()) as string;
    const cookie = cookieOf(asked);
    const mail = mailOf(h);
    expect(mail.sent).toHaveLength(1);
    const [sent] = mail.sent;
    // Mailed to the address folded to lower case, the key the account is found by.
    const code = codeFor(h, clean.toLowerCase());
    expect(sent).toEqual({ to: clean.toLowerCase(), ...signInCodeMail(code) });
    expect(sent?.text.split(code)).toHaveLength(2);
    expect(await h.ambaron.email.pending(cookie)).toEqual({
      email: clean,
      intent: "signin",
    });
    const [row] = await codeRows(h, email);
    expect(row).toMatchObject({ mailStatus: "sent", mailRef: "stand-in-1", intent: "signin" });
    expect(await accountWithProved(h, email)).toBeUndefined();

    const answer = await h.ambaron.email.redeem({ cookie, code });
    expect(answer.kind).toBe("session");
    const secret = answer.kind === "session" ? answer.secret : "";
    const visitor = await h.ambaron.account.visitor(secret);
    expect(visitor).toMatchObject({ kind: "buyer", session: { via: "email" } });
    const account = await accountWithProved(h, email);
    // The account's own customer, made with it, is the buyer the session opens; no phone yet.
    expect(account).toMatchObject({
      customerId: visitor?.session.customerId,
      connectedAt: null,
      provedEmail: clean,
    });

    // Once: the same code again opens nothing, and the page has no request to show.
    expect(await h.ambaron.email.redeem({ cookie, code })).toEqual({ kind: "over" });
    expect(await h.ambaron.email.pending(cookie)).toBeUndefined();
  });

  it("signs a second time in to the same account", async () => {
    const h = site();
    const email = fresh("again");
    const first = cookieOf(await askSignIn(h, email));
    await h.ambaron.email.redeem({ cookie: first, code: codeFor(h, email) });
    const made = await accountWithProved(h, email);
    h.clock.advanceMinutes(2);
    const second = cookieOf(await askSignIn(h, email));
    const answer = await h.ambaron.email.redeem({ cookie: second, code: codeFor(h, email) });
    expect(answer.kind).toBe("session");
    const visitor = await h.ambaron.account.visitor(answer.kind === "session" ? answer.secret : "");
    expect(visitor?.accountId ?? undefined).toBe(made?.id);
  });

  it("mails a code asked for with capitals to the folded address, and it opens that address's account", async () => {
    const h = site();
    const folded = fresh("smith");
    // The lower-case address's own account, made by its own code.
    const first = cookieOf(await askSignIn(h, folded));
    await h.ambaron.email.redeem({ cookie: first, code: codeFor(h, folded) });
    const made = await accountWithProved(h, folded);
    expect(made).toBeDefined();
    h.clock.advanceMinutes(2);

    // Asked with the local part in capitals: the mail goes to the folded address and nowhere else.
    const typed = `${folded.slice(0, folded.indexOf("@")).toUpperCase()}${folded.slice(folded.indexOf("@"))}`;
    const before = mailOf(h).sent.length;
    const cookie = cookieOf(await askSignIn(h, typed));
    const sent = mailOf(h).sent.slice(before);
    expect(sent.map((mail) => mail.to)).toEqual([folded]);
    expect(mailOf(h).sent.some((mail) => mail.to === typed)).toBe(false);
    // The page may show what was typed.
    expect(await h.ambaron.email.pending(cookie)).toEqual({ email: typed, intent: "signin" });

    const answer = await h.ambaron.email.redeem({ cookie, code: codeFor(h, folded) });
    expect(answer.kind).toBe("session");
    const visitor = await h.ambaron.account.visitor(answer.kind === "session" ? answer.secret : "");
    expect(visitor?.accountId ?? undefined).toBe(made?.id);
  });

  it("answers an address that is not one with not_an_address, mailing and storing nothing", async () => {
    const h = site();
    for (const typed of [
      "",
      "no-at-sign",
      "a@b",
      42,
      undefined,
      `${"a".repeat(300)}@example.org`,
    ]) {
      expect(
        await h.ambaron.email.ask({ intent: "signin", email: typed, address: undefined }),
      ).toEqual({ kind: "not_an_address" });
    }
    expect(mailOf(h).asked).toEqual([]);
  });

  it("ends a code ten minutes after it was asked for", async () => {
    const h = site();
    const email = fresh("late");
    const cookie = cookieOf(await askSignIn(h, email));
    const code = codeFor(h, email);
    h.clock.advanceMinutes(EMAIL_CODE_LIFE_MINUTES);
    expect(await h.ambaron.email.pending(cookie)).toBeUndefined();
    expect(await h.ambaron.email.redeem({ cookie, code })).toEqual({ kind: "over" });
  });

  it("takes four wrong tries, ends the code at the fifth, and refuses a right sixth", async () => {
    const h = site();
    const email = fresh("tries");
    const cookie = cookieOf(await askSignIn(h, email));
    const code = codeFor(h, email);
    for (let i = 0; i < 4; i += 1) {
      expect(await h.ambaron.email.redeem({ cookie, code: otherCode(code) })).toEqual({
        kind: "wrong",
      });
    }
    expect(await h.ambaron.email.redeem({ cookie, code: "not a code" })).toEqual({ kind: "over" });
    expect(await h.ambaron.email.redeem({ cookie, code })).toEqual({ kind: "over" });
    expect(await accountWithProved(h, email)).toBeUndefined();
  });

  it("ends the older code when a newer one is asked for: only the latest works", async () => {
    const h = site();
    const email = fresh("newer");
    const older = cookieOf(await askSignIn(h, email));
    const olderCode = codeFor(h, email);
    h.clock.advanceMinutes(2);
    const newer = cookieOf(await h.ambaron.email.again({ cookie: older, address: undefined }));
    const newerCode = codeFor(h, email);
    expect(mailOf(h).sent).toHaveLength(2);
    expect(await h.ambaron.email.redeem({ cookie: older, code: olderCode })).toEqual({
      kind: "over",
    });
    expect((await h.ambaron.email.redeem({ cookie: newer, code: newerCode })).kind).toBe("session");
  });

  it("opens nothing with another browser's cookie, a made-up one or none", async () => {
    const h = site();
    const email = fresh("binding");
    cookieOf(await askSignIn(h, email));
    const code = codeFor(h, email);
    // Another browser asked for its own address: its cookie names its own request.
    const other = cookieOf(await askSignIn(h, fresh("binding-other")));
    expect(await h.ambaron.email.redeem({ cookie: other, code })).toEqual({ kind: "wrong" });
    for (const cookie of [undefined, "", "made-up", "x".repeat(3000)]) {
      expect(await h.ambaron.email.redeem({ cookie, code }), String(cookie)).toEqual({
        kind: "over",
      });
      expect(await h.ambaron.email.pending(cookie)).toBeUndefined();
      expect(await h.ambaron.email.again({ cookie, address: undefined })).toEqual({ kind: "over" });
    }
    expect(await accountWithProved(h, email)).toBeUndefined();
  });

  it("opens nothing once the cookie's fifteen minutes are past", async () => {
    const h = site();
    const email = fresh("cookie-life");
    const cookie = cookieOf(await askSignIn(h, email));
    h.clock.advanceMinutes(9);
    const again = cookieOf(await h.ambaron.email.again({ cookie, address: undefined }));
    const code = codeFor(h, email);
    // The code asked for again still has its own minutes; the cookie it came with is new.
    h.clock.advanceMinutes(7);
    expect(await h.ambaron.email.redeem({ cookie, code })).toEqual({ kind: "over" });
    expect((await h.ambaron.email.redeem({ cookie: again, code })).kind).toBe("session");
  });

  it("answers a known and an unknown address the same way, one mail each", async () => {
    const h = site();
    const known = fresh("known");
    const cookie = cookieOf(await askSignIn(h, known));
    await h.ambaron.email.redeem({ cookie, code: codeFor(h, known) });
    h.clock.advanceMinutes(2);
    const unknown = fresh("unknown");
    const before = mailOf(h).sent.length;
    const a = await askSignIn(h, known);
    const b = await askSignIn(h, unknown);
    expect(a.kind).toBe("asked");
    expect(b.kind).toBe("asked");
    expect(Object.keys(a)).toEqual(Object.keys(b));
    expect(mailOf(h).sent.length - before).toBe(2);
    expect(
      mailOf(h)
        .sent.slice(-2)
        .map((m) => m.subject),
    ).toEqual(["Your Ambaron sign-in code", "Your Ambaron sign-in code"]);
  });
});

describe("the limits on asking", () => {
  it("withholds a second mail within a minute with the same answer, and keeps this browser's cookie so its code still works", async () => {
    const h = site();
    const email = fresh("minute");
    const first = cookieOf(await askSignIn(h, email));
    const code = codeFor(h, email);
    const again = await askSignIn(h, email, undefined, first);
    expect(again).toEqual({ kind: "asked", cookie: first });
    // Another browser asking for the same address within the minute gets a cookie of its own,
    // which opens nothing, and no mail goes.
    const elsewhere = cookieOf(await askSignIn(h, email));
    expect(elsewhere).not.toBe(first);
    expect(await h.ambaron.email.pending(elsewhere)).toEqual({ email, intent: "signin" });
    expect(await h.ambaron.email.redeem({ cookie: elsewhere, code })).toEqual({ kind: "over" });
    expect(mailOf(h).sent).toHaveLength(1);
    const rows = await codeRows(h, email);
    expect(rows.map((row) => row.mailStatus)).toEqual(["sent", "withheld", "withheld"]);
    expect((await h.ambaron.email.redeem({ cookie: first, code })).kind).toBe("session");
  });

  it("withholds the sixth mail in an hour for one address", async () => {
    const h = site();
    const email = fresh("hour");
    let cookie = cookieOf(await askSignIn(h, email));
    for (let i = 0; i < 4; i += 1) {
      h.clock.advanceMinutes(2);
      cookie = cookieOf(await h.ambaron.email.again({ cookie, address: undefined }));
    }
    expect(mailOf(h).sent).toHaveLength(5);
    h.clock.advanceMinutes(2);
    const sixth = await h.ambaron.email.again({ cookie, address: undefined });
    // The same cookie: its request is still open, and its code still works.
    expect(sixth).toEqual({ kind: "asked", cookie });
    expect(mailOf(h).sent).toHaveLength(5);
    expect((await h.ambaron.email.redeem({ cookie, code: codeFor(h, email) })).kind).toBe(
      "session",
    );
  });

  it("withholds past thirty requests in five minutes from one network address", async () => {
    const h = site();
    const address = "203.0.113.77";
    for (let i = 0; i < EMAIL_CODES_FROM_ADDRESS; i += 1) {
      await askSignIn(h, fresh("network"), address);
    }
    expect(mailOf(h).sent).toHaveLength(EMAIL_CODES_FROM_ADDRESS);
    const email = fresh("network-last");
    const answer = await askSignIn(h, email, address);
    expect(answer.kind).toBe("asked");
    expect(mailOf(h).sent).toHaveLength(EMAIL_CODES_FROM_ADDRESS);
    // Another network address is not held by it.
    await askSignIn(h, fresh("network-other"), "203.0.113.78");
    expect(mailOf(h).sent).toHaveLength(EMAIL_CODES_FROM_ADDRESS + 1);
    const [row] = await codeRows(h, email);
    expect(row?.mailStatus).toBe("withheld");
    expect(row?.addressHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(address);
  });

  it("withholds every mail past the day's ceiling, for everyone", async () => {
    const own = await freshDatabase();
    try {
      const h = site({ BUYER_MAIL_DAILY_MAX: "3" }, own);
      for (let i = 0; i < 3; i += 1) {
        await askSignIn(h, fresh("day"));
      }
      expect(mailOf(h).sent).toHaveLength(3);
      const answer = await askSignIn(h, fresh("day-past"));
      expect(answer.kind).toBe("asked");
      expect(mailOf(h).sent).toHaveLength(3);
      h.clock.advanceMinutes(24 * 60 + 1);
      await askSignIn(h, fresh("day-next"));
      expect(mailOf(h).sent).toHaveLength(4);
    } finally {
      await own.close();
    }
  });
});

describe("a mail the provider refused or whose outcome is not known", () => {
  it("is recorded and never sent again, and its request answers as any other", async () => {
    const h = site();
    const mail = mailOf(h);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mail.answer = "failed";
      const refused = fresh("refused");
      const a = await askSignIn(h, refused, "198.51.100.9");
      mail.answer = "unknown";
      const unknown = fresh("unknown-outcome");
      const b = await askSignIn(h, unknown, "198.51.100.9");
      expect(a.kind).toBe("asked");
      expect(b.kind).toBe("asked");
      expect(mail.asked).toHaveLength(2);
      expect((await codeRows(h, refused)).map((row) => [row.mailStatus, row.mailRef])).toEqual([
        ["failed", null],
      ]);
      expect((await codeRows(h, unknown)).map((row) => [row.mailStatus, row.mailRef])).toEqual([
        ["unknown", null],
      ]);
      // Housekeeping sends nothing again.
      await h.ambaron.housekeeping();
      expect(mail.asked).toHaveLength(2);
      // What was logged: fixed words, with nothing a visitor typed or was sent.
      const lines = warn.mock.calls.map((call) => call.map(String).join(" "));
      expect(lines).toContain(
        "email sign-in: the mail provider refused a code's mail: HTTP 400, code 0",
      );
      expect(lines).toContain(
        "email sign-in: a code's mail has an outcome that is not known, and is not sent again",
      );
      for (const line of lines) {
        expect(line).not.toContain(refused);
        expect(line).not.toContain(unknown);
        expect(line).not.toContain("198.51.100.9");
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("tells the owner once a UTC day when the whole account was refused, never for one mail's refusal", async () => {
    const own = await freshDatabase();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = site({}, own);
      const mail = mailOf(h);
      const faults = () =>
        systemRun(own.db, (tx) =>
          tx
            .select({ fault: ownerFaults.fault, about: ownerFaults.about })
            .from(ownerFaults)
            .where(eq(ownerFaults.fault, "sign_in_mail_refused")),
        );
      // One mail's refusal is that mail's: no fault.
      mail.answer = "failed";
      await askSignIn(h, fresh("one-mail"), "198.51.100.20");
      expect(await faults()).toEqual([]);
      // Refused for the whole account (sending paused, say): once for the day, however many.
      mail.answer = "account_refused";
      const day = h.clock.now().toISOString().slice(0, 10);
      await askSignIn(h, fresh("paused-a"), "198.51.100.21");
      await askSignIn(h, fresh("paused-b"), "198.51.100.22");
      expect(await faults()).toEqual([{ fault: "sign_in_mail_refused", about: day }]);
      expect(JSON.stringify(await faults())).not.toContain("example.org");
      // The next UTC day is a new one.
      h.clock.advanceMinutes(24 * 60 + 1);
      await askSignIn(h, fresh("paused-c"), "198.51.100.23");
      expect((await faults()).map((row) => row.about)).toEqual([
        day,
        h.clock.now().toISOString().slice(0, 10),
      ]);
    } finally {
      warn.mockRestore();
      await own.close();
    }
  });

  it("logs nothing typed when a limit withholds a request", async () => {
    const h = site();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const email = fresh("logged");
      await askSignIn(h, email, "198.51.100.10");
      await askSignIn(h, email, "198.51.100.10");
      const lines = warn.mock.calls.map((call) => call.map(String).join(" "));
      expect(lines).toEqual([
        "email sign-in: a request for a code was withheld by a limit: minute",
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("one account for both ways in", () => {
  it("signs a code for an address Google is authoritative for into that Google account", async () => {
    const h = site();
    const email = fresh("gmail", "gmail.com");
    ids += 1;
    const google = await h.ambaron.account.googleSignIn({
      sub: `30${String(ids).padStart(19, "0")}`,
      email,
      authoritative: true,
    });
    const googleVisitor = await h.ambaron.account.visitor(
      google.kind === "session" ? google.secret : "",
    );
    const cookie = cookieOf(await askSignIn(h, email));
    const answer = await h.ambaron.email.redeem({ cookie, code: codeFor(h, email) });
    const visitor = await h.ambaron.account.visitor(answer.kind === "session" ? answer.secret : "");
    expect(visitor?.accountId ?? "none").toBe(googleVisitor?.accountId ?? "other");
  });

  it("makes a second account for an address Google is not authoritative for", async () => {
    const h = site();
    const email = fresh("work", "example.com");
    ids += 1;
    const google = await h.ambaron.account.googleSignIn({
      sub: `31${String(ids).padStart(19, "0")}`,
      email,
      authoritative: false,
    });
    const googleVisitor = await h.ambaron.account.visitor(
      google.kind === "session" ? google.secret : "",
    );
    const cookie = cookieOf(await askSignIn(h, email));
    const answer = await h.ambaron.email.redeem({ cookie, code: codeFor(h, email) });
    const visitor = await h.ambaron.account.visitor(answer.kind === "session" ? answer.secret : "");
    expect(visitor?.kind).toBe("buyer");
    expect(visitor?.accountId).toBeDefined();
    expect(visitor?.accountId).not.toBe(googleVisitor?.accountId);
    expect(visitor?.session.customerId).not.toBe(googleVisitor?.session.customerId);
  });

  it("answers closed for an account whose buyer's deletion has closed the door", async () => {
    const h = site();
    const email = fresh("closing");
    const buyer = await newBuyer(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(webAccounts).values({
        provedEmail: email,
        provedEmailKey: email,
        emailProvedAt: h.clock.now(),
        customerId: buyer,
        connectedAt: h.clock.now(),
        createdAt: h.clock.now(),
      }),
    );
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(customers).set({ closingAt: h.clock.now() }).where(eq(customers.id, buyer)),
    );
    const cookie = cookieOf(await askSignIn(h, email));
    expect(await h.ambaron.email.redeem({ cookie, code: codeFor(h, email) })).toEqual({
      kind: "closed",
    });
  });
});

describe("Verify: proving the address on a signed-in buyer's card", () => {
  it("mails the card's address, never a typed one, and proves it for the buyer's account", async () => {
    const h = site();
    const email = fresh("verify");
    const buyer = await newBuyer(h, email.toUpperCase());
    const clean = cleanSignUpEmail(email.toUpperCase()) as string;
    const sessionId = await linkSession(h, buyer);
    const session = { customerId: buyer, sessionId };
    const cookie = cookieOf(
      await h.ambaron.email.ask({ intent: "verify", session, address: undefined }),
    );
    // The card's address, folded to lower case: the key it is proved under.
    expect(mailOf(h).sent.at(-1)?.to).toBe(clean.toLowerCase());
    expect(await h.ambaron.email.pending(cookie)).toEqual({
      email: clean,
      intent: "verify",
    });
    const code = codeFor(h, clean.toLowerCase());
    // Without the session, or with another, nothing is tried.
    expect(await h.ambaron.email.redeem({ cookie, code })).toEqual({ kind: "over" });
    const otherSession = await linkSession(h, buyer);
    expect(
      await h.ambaron.email.redeem({
        cookie,
        code,
        session: { customerId: buyer, sessionId: otherSession },
      }),
    ).toEqual({ kind: "over" });
    expect(await h.ambaron.email.redeem({ cookie, code, session })).toEqual({ kind: "verified" });
    expect(await h.ambaron.account.provedAddressOf(buyer)).toBe(clean);
  });

  it("answers no_address for a card with no address", async () => {
    const h = site();
    const buyer = await newBuyer(h);
    const sessionId = await linkSession(h, buyer);
    expect(
      await h.ambaron.email.ask({
        intent: "verify",
        session: { customerId: buyer, sessionId },
        address: undefined,
      }),
    ).toEqual({ kind: "no_address" });
    expect(mailOf(h).asked).toEqual([]);
  });

  it("answers taken when the address opens another buyer's account, and has_other when theirs proves another", async () => {
    const h = site();
    const email = fresh("taken");
    // Another buyer's account has this address proved.
    const other = await newBuyer(h);
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(webAccounts).values({
        provedEmail: email,
        provedEmailKey: email,
        emailProvedAt: h.clock.now(),
        customerId: other,
        connectedAt: h.clock.now(),
        createdAt: h.clock.now(),
      }),
    );
    const buyer = await newBuyer(h, email);
    const session = { customerId: buyer, sessionId: await linkSession(h, buyer) };
    const cookie = cookieOf(
      await h.ambaron.email.ask({ intent: "verify", session, address: undefined }),
    );
    expect(await h.ambaron.email.redeem({ cookie, code: codeFor(h, email), session })).toEqual({
      kind: "taken",
    });

    const mine = fresh("mine");
    const card = fresh("card");
    const third = await newBuyer(h, card);
    await systemRun(h.ambaron.db, (tx) =>
      tx.insert(webAccounts).values({
        provedEmail: mine,
        provedEmailKey: mine,
        emailProvedAt: h.clock.now(),
        customerId: third,
        connectedAt: h.clock.now(),
        createdAt: h.clock.now(),
      }),
    );
    const thirdSession = { customerId: third, sessionId: await linkSession(h, third) };
    const thirdCookie = cookieOf(
      await h.ambaron.email.ask({ intent: "verify", session: thirdSession, address: undefined }),
    );
    expect(
      await h.ambaron.email.redeem({
        cookie: thirdCookie,
        code: codeFor(h, card),
        session: thirdSession,
      }),
    ).toEqual({ kind: "has_other" });
  });

  it("will not redeem a sign-in code as a verify one, nor a verify code without its session", async () => {
    const h = site();
    const email = fresh("cross");
    const buyer = await newBuyer(h, email);
    const session = { customerId: buyer, sessionId: await linkSession(h, buyer) };
    const verifyCookie = cookieOf(
      await h.ambaron.email.ask({ intent: "verify", session, address: undefined }),
    );
    const code = codeFor(h, email);
    expect(await h.ambaron.email.again({ cookie: verifyCookie, address: undefined })).toEqual({
      kind: "over",
    });
    expect(await h.ambaron.email.redeem({ cookie: verifyCookie, code })).toEqual({ kind: "over" });
    // An ended session opens nothing either, and counts no try.
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(webSessions)
        .set({ endedAt: h.clock.now() })
        .where(eq(webSessions.id, session.sessionId)),
    );
    expect(await h.ambaron.email.redeem({ cookie: verifyCookie, code, session })).toEqual({
      kind: "over",
    });
    const [row] = await codeRows(h, email);
    expect(row?.attempts).toBe(0);
  });
});

describe("what housekeeping and a deletion remove", () => {
  it("sweeps codes a day after they were asked for", async () => {
    const h = site();
    const email = fresh("swept");
    await askSignIn(h, email);
    await h.ambaron.account.sweep();
    expect(await codeRows(h, email)).toHaveLength(1);
    h.clock.advanceMinutes(24 * 60 + 1);
    await h.ambaron.account.sweep();
    expect(await codeRows(h, email)).toEqual([]);
  });

  it("removes the codes of a deleted buyer's account and card addresses, and no one else's", async () => {
    const h = site();
    const proved = fresh("deleted-proved");
    const card = fresh("deleted-card");
    const someone = fresh("someone-else");
    const cookie = cookieOf(await askSignIn(h, proved));
    await h.ambaron.email.redeem({ cookie, code: codeFor(h, proved) });
    const buyer = await newBuyer(h, card);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(webAccounts)
        .set({ customerId: buyer, connectedAt: h.clock.now() })
        .where(eq(webAccounts.provedEmailKey, proved)),
    );
    await askSignIn(h, card);
    await askSignIn(h, someone);
    await systemRun(h.ambaron.db, (tx) =>
      removeAccountRows(tx, { customerId: buyer, email: card }),
    );
    expect(await codeRows(h, proved)).toEqual([]);
    expect(await codeRows(h, card)).toEqual([]);
    expect(await codeRows(h, someone)).toHaveLength(1);
  });
});
