// One account for Google and for an address a mailed code proves (docs/account.md, "One account,
// two ways to prove it"): the rows the database takes and refuses (drizzle/0044_web_accounts_rights.sql),
// the rows the server of the version before this one writes, and the account's side of the email
// sign-in that its next step calls: an address proved by a code signs in, joins the one account
// Google is authoritative for that address on, or makes one; a Google press joins an account a code
// proved its address on; Disconnect keeps an account that has a proved address; and the account
// page's Verify proves the card's address for a signed-in buyer. Nothing here sends a mail or reaches
// a route: the code, its mail and its pages are the next step's.

import { randomBytes } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountAddress } from "../src/account/account-types.js";
import type { GoogleProof } from "../src/account/google-types.js";
import { accountForProvedAddress, removeAccountRows, sessionVia } from "../src/account/service.js";
import { signUpText } from "../src/account/signups.js";
import { sha256Hex } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import {
  customerCards,
  customerIdentities,
  customers,
  signups,
  webAccounts,
  webSessions,
} from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness, newPhone, refusal, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const GOOGLE_SETTINGS = {
  GOOGLE_CLIENT_ID: "123456789012-madeuptestclient.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "GOCSPX-made-up-test-secret",
};

function siteWith(): Harness {
  return harness(database, {
    script: replyOnce("Hi!"),
    signUpRequired: true,
    settings: GOOGLE_SETTINGS,
  });
}

let ids = 0;
/** A Google account's id and an address no other test uses. */
function fresh(local: string, domain = "gmail.com"): { sub: string; email: string } {
  ids += 1;
  return { sub: `20${String(ids).padStart(19, "0")}`, email: `${local}.${ids}@${domain}` };
}

function proofOf(sub: string, email: string, authoritative: boolean): GoogleProof {
  return { sub, email, authoritative };
}

/** A buyer with a phone and an empty card, made as the owner. */
async function newBuyer(h: Harness): Promise<string> {
  return systemRun(h.ambaron.db, async (tx) => {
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
}

/** A live session row, as the texted link's tap makes one or as an account's sign-in does. */
async function sessionRow(
  h: Harness,
  owner: { customerId: string } | { accountId: string; via: "google" | "email" | null },
): Promise<string> {
  const now = h.clock.now();
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(webSessions)
      .values({
        customerId: "customerId" in owner ? owner.customerId : null,
        accountId: "accountId" in owner ? owner.accountId : null,
        via: "accountId" in owner ? owner.via : "link",
        secretHash: randomBytes(32).toString("hex"),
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

async function accountById(h: Harness, id: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(webAccounts).where(eq(webAccounts.id, id)),
  );
  return row;
}

async function accountOfBuyer(h: Harness, customerId: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(webAccounts).where(eq(webAccounts.customerId, customerId)),
  );
  return row;
}

async function sessionsOf(h: Harness, accountId: string) {
  return systemRun(h.ambaron.db, (tx) =>
    tx.select().from(webSessions).where(eq(webSessions.accountId, accountId)),
  );
}

/** Makes an account the way a mailed code does, and gives its id. */
async function provedAccount(h: Harness, email: string): Promise<string> {
  const found = await systemRun(h.ambaron.db, (tx) =>
    accountForProvedAddress(tx, { email, now: h.clock.now() }),
  );
  if (found.kind !== "account") {
    throw new Error("expected an account");
  }
  return found.accountId;
}

/** Signs a Google proof in and gives the account it opened. */
async function googleAccountFor(h: Harness, proof: GoogleProof): Promise<string> {
  const answer = await h.ambaron.account.googleSignIn(proof);
  if (answer.kind !== "session") {
    throw new Error("expected a session");
  }
  const visitor = await h.ambaron.account.visitor(answer.secret);
  if (!visitor?.accountId) {
    throw new Error("expected an account with no phone yet");
  }
  return visitor.accountId;
}

async function tie(h: Harness, accountId: string, customerId: string): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx
      .update(webAccounts)
      .set({ customerId, connectedAt: h.clock.now() })
      .where(eq(webAccounts.id, accountId)),
  );
}

async function close(h: Harness, customerId: string): Promise<void> {
  await systemRun(h.ambaron.db, (tx) =>
    tx.update(customers).set({ closingAt: h.clock.now() }).where(eq(customers.id, customerId)),
  );
}

describe("the rows the database takes and refuses", () => {
  const insertAccount = (h: Harness, value: typeof webAccounts.$inferInsert) =>
    systemRun(h.ambaron.db, (tx) => tx.insert(webAccounts).values(value));

  it("takes the server of the version before this one's rows: a Google account, and a session with no via", async () => {
    const h = siteWith();
    const { sub, email } = fresh("old.server");
    // Exactly the columns the version before writes, and no other.
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .insert(webAccounts)
        .values({ googleSub: sub, googleEmail: email, googleAuthoritative: true })
        .returning({ id: webAccounts.id }),
    );
    expect(row).toBeDefined();
    const accountId = String(row?.id);
    const buyer = await newBuyer(h);
    expect(await refusal(sessionRow(h, { accountId, via: null }))).toBe("nothing was refused");
    const now = h.clock.now();
    expect(
      await refusal(
        systemRun(h.ambaron.db, (tx) =>
          tx.insert(webSessions).values({
            customerId: buyer,
            secretHash: randomBytes(32).toString("hex"),
            expiresAt: now,
            lastUsedAt: now,
          }),
        ),
      ),
    ).toBe("nothing was refused");
    // Its sign-in brings the address up to date, and its tie sets the customer and the time.
    expect(
      await refusal(
        systemRun(h.ambaron.db, (tx) =>
          tx
            .update(webAccounts)
            .set({ googleEmail: `new.${email}`, googleAuthoritative: false })
            .where(eq(webAccounts.id, accountId)),
        ),
      ),
    ).toBe("nothing was refused");
    expect(await refusal(tie(h, accountId, buyer))).toBe("nothing was refused");
  });

  it("refuses an account with neither a Google account nor a proved address", async () => {
    const h = siteWith();
    expect(await refusal(insertAccount(h, {}))).toMatch(/google_accounts_identity_check/);
  });

  it("refuses a Google side or a proved address that is only partly set", async () => {
    const h = siteWith();
    const { sub, email } = fresh("partly");
    const now = h.clock.now();
    expect(await refusal(insertAccount(h, { googleSub: sub, googleEmail: email }))).toMatch(
      /google_accounts_google_together_check/,
    );
    expect(await refusal(insertAccount(h, { googleSub: sub, googleAuthoritative: true }))).toMatch(
      /google_accounts_google_together_check/,
    );
    expect(await refusal(insertAccount(h, { provedEmail: email, provedEmailKey: email }))).toMatch(
      /google_accounts_proved_together_check/,
    );
    expect(
      await refusal(
        insertAccount(h, {
          provedEmailKey: email,
          emailProvedAt: now,
          googleSub: sub,
          googleEmail: email,
          googleAuthoritative: true,
        }),
      ),
    ).toMatch(/google_accounts_proved_together_check/);
  });

  it("holds a proved address's key to the address in lower case, and one address to one account", async () => {
    const h = siteWith();
    const email = fresh("Key.Case", "example.com").email;
    const now = h.clock.now();
    expect(
      await refusal(
        insertAccount(h, { provedEmail: email, provedEmailKey: email, emailProvedAt: now }),
      ),
    ).toMatch(/google_accounts_proved_values_check/);
    const good = { provedEmail: email, provedEmailKey: email.toLowerCase(), emailProvedAt: now };
    expect(await refusal(insertAccount(h, good))).toBe("nothing was refused");
    expect(await refusal(insertAccount(h, good))).toMatch(/google_accounts_proved_email_key/);
  });

  it("refuses a session whose way in is not what it names", async () => {
    const h = siteWith();
    const buyer = await newBuyer(h);
    const accountId = await provedAccount(h, fresh("via", "example.com").email);
    const now = h.clock.now();
    const session = (value: Partial<typeof webSessions.$inferInsert>) =>
      systemRun(h.ambaron.db, (tx) =>
        tx.insert(webSessions).values({
          secretHash: randomBytes(32).toString("hex"),
          expiresAt: now,
          lastUsedAt: now,
          ...value,
        }),
      );
    // A texted link's session names a customer; an account's names an account.
    expect(await refusal(session({ accountId, via: "link" }))).toMatch(/web_sessions_via_check/);
    expect(await refusal(session({ customerId: buyer, via: "email" }))).toMatch(
      /web_sessions_via_check/,
    );
    expect(await refusal(session({ customerId: buyer, via: "google" }))).toMatch(
      /web_sessions_via_check/,
    );
    expect(await refusal(session({ accountId, via: "password" as unknown as "email" }))).toMatch(
      /web_sessions_via_check/,
    );
    // Still exactly one owner (0040's web_sessions_owner_check).
    expect(await refusal(session({ via: "email" }))).toMatch(/web_sessions_owner_check/);
    expect(await refusal(session({ customerId: buyer, accountId, via: "link" }))).toMatch(
      /web_sessions_owner_check/,
    );
    expect(await refusal(session({ customerId: buyer, via: "link" }))).toBe("nothing was refused");
    expect(await refusal(session({ accountId, via: "email" }))).toBe("nothing was refused");
  });
});

describe("an account's address and a session's way in", () => {
  it("names an account by its proved address before Google's", () => {
    expect(accountAddress({ provedEmail: "pat@example.com", googleEmail: "pat@gmail.com" })).toBe(
      "pat@example.com",
    );
    expect(accountAddress({ provedEmail: null, googleEmail: "pat@gmail.com" })).toBe(
      "pat@gmail.com",
    );
    expect(accountAddress({ provedEmail: null, googleEmail: null })).toBeUndefined();
  });

  it("reads a session with no via as the version before wrote it", () => {
    expect(sessionVia({ via: null, customerId: "c" })).toBe("link");
    expect(sessionVia({ via: null, customerId: null })).toBe("google");
    expect(sessionVia({ via: "email", customerId: null })).toBe("email");
  });

  it("reads a session the version before started for a Google account as Google's", async () => {
    const h = siteWith();
    const { sub, email } = fresh("old.session");
    const accountId = await googleAccountFor(h, proofOf(sub, email, true));
    const secret = randomBytes(32).toString("base64url").slice(0, 43);
    const now = h.clock.now();
    await systemRun(h.ambaron.db, async (tx) => {
      await tx.insert(webSessions).values({
        accountId,
        secretHash: sha256Hex(secret),
        expiresAt: new Date(now.getTime() + 60 * 60_000),
        lastUsedAt: now,
        createdAt: now,
      });
    });
    expect(await h.ambaron.account.visitor(secret)).toMatchObject({
      kind: "buyer",
      accountId,
      session: { via: "google" },
    });
  });
});

describe("signing in by an address a mailed code proved", () => {
  it("makes the account the first time and finds it every later time, by the address in any case", async () => {
    const h = siteWith();
    const email = fresh("Maya.Code", "example.com").email;
    const first = await h.ambaron.account.emailSignIn(email);
    expect(first.kind).toBe("session");
    const visitor =
      first.kind === "session" ? await h.ambaron.account.visitor(first.secret) : undefined;
    expect(visitor).toMatchObject({ kind: "buyer", session: { via: "email" } });
    const accountId = visitor?.accountId ?? "";
    // The account has its own customer from the moment it is made, with no phone.
    const customerId = visitor?.session.customerId ?? "";
    expect(await accountById(h, accountId)).toMatchObject({
      provedEmail: email,
      provedEmailKey: email.toLowerCase(),
      emailProvedAt: h.clock.now(),
      googleSub: null,
      googleEmail: null,
      googleAuthoritative: null,
      customerId,
      connectedAt: null,
    });
    // The local part is kept as typed, and the key finds the account whatever its case.
    const again = await systemRun(h.ambaron.db, (tx) =>
      accountForProvedAddress(tx, { email: email.toLowerCase(), now: h.clock.now() }),
    );
    expect(again).toEqual({ kind: "account", accountId, customerId, how: "proved" });
    const sessions = await sessionsOf(h, accountId);
    expect(sessions.map((row) => row.via)).toEqual(["email"]);
  });

  it("makes one account when two proofs of a new address come together", async () => {
    const h = siteWith();
    const email = fresh("twice", "example.com").email;
    const answers = await Promise.all([
      h.ambaron.account.emailSignIn(email),
      h.ambaron.account.emailSignIn(email),
    ]);
    expect(answers.map((answer) => answer.kind)).toEqual(["session", "session"]);
    const rows = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(webAccounts).where(eq(webAccounts.provedEmailKey, email.toLowerCase())),
    );
    expect(rows).toHaveLength(1);
  });

  it("joins the one account Google is authoritative for that address on, and proves the address there", async () => {
    const h = siteWith();
    const { sub, email } = fresh("joined");
    const accountId = await googleAccountFor(h, proofOf(sub, email, true));
    const found = await systemRun(h.ambaron.db, (tx) =>
      accountForProvedAddress(tx, { email, now: h.clock.now() }),
    );
    const customerId = (await accountById(h, accountId))?.customerId;
    expect(found).toEqual({ kind: "account", accountId, customerId, how: "joined" });
    expect(await accountById(h, accountId)).toMatchObject({
      googleSub: sub,
      provedEmail: email,
      provedEmailKey: email.toLowerCase(),
    });
    // A Google press for it still finds the same account, by Google's id.
    expect(await googleAccountFor(h, proofOf(sub, email, true))).toBe(accountId);
  });

  it("joins a tied account and opens its buyer, without ending its earlier sessions", async () => {
    const h = siteWith();
    const buyer = await newBuyer(h);
    const { sub, email } = fresh("tied");
    const accountId = await googleAccountFor(h, proofOf(sub, email, true));
    await tie(h, accountId, buyer);
    const before = await sessionsOf(h, accountId);
    const answer = await h.ambaron.account.emailSignIn(email);
    expect(answer.kind).toBe("session");
    const session =
      answer.kind === "session" ? await h.ambaron.account.session(answer.secret) : undefined;
    expect(session).toMatchObject({ customerId: buyer, via: "email", byTextedLink: false });
    expect((await sessionsOf(h, accountId)).length).toBe(before.length + 1);
  });

  it("joins nothing by an address Google is not authoritative for, nor by two Google accounts of one address", async () => {
    const h = siteWith();
    const notAuthoritative = fresh("other", "dealer.example");
    const google = await googleAccountFor(
      h,
      proofOf(notAuthoritative.sub, notAuthoritative.email, false),
    );
    const made = await systemRun(h.ambaron.db, (tx) =>
      accountForProvedAddress(tx, { email: notAuthoritative.email, now: h.clock.now() }),
    );
    expect(made).toMatchObject({ kind: "account", how: "made" });
    expect(made.kind === "account" && made.accountId).not.toBe(google);
    expect(await accountById(h, google)).toMatchObject({ provedEmail: null });

    const twice = fresh("twice.google");
    const one = await googleAccountFor(h, proofOf(twice.sub, twice.email, true));
    const two = await googleAccountFor(h, proofOf(`${twice.sub}9`, twice.email, true));
    const third = await systemRun(h.ambaron.db, (tx) =>
      accountForProvedAddress(tx, { email: twice.email, now: h.clock.now() }),
    );
    expect(third).toMatchObject({ kind: "account", how: "made" });
    expect([one, two]).not.toContain(third.kind === "account" ? third.accountId : "");
  });

  it("never matches an address on a card or a sign-up", async () => {
    const h = siteWith();
    const email = fresh("card", "example.com").email;
    const signedUp = await h.ambaron.account.signUp(email, undefined);
    expect(signedUp.ok).toBe(true);
    const phone = newPhone();
    if (signedUp.ok) {
      await h.text(phone, signUpText(signedUp.code));
    }
    const buyer = (await h.scopeFor(phone)).customerId;
    const found = await systemRun(h.ambaron.db, (tx) =>
      accountForProvedAddress(tx, { email, now: h.clock.now() }),
    );
    expect(found).toMatchObject({ kind: "account", how: "made" });
    expect(found.kind === "account" && found.customerId).not.toBe(buyer);
    expect(await accountOfBuyer(h, buyer)).toBeUndefined();
  });

  it("signs nobody in to a buyer whose deletion has closed the door, and writes nothing", async () => {
    const h = siteWith();
    const buyer = await newBuyer(h);
    const accountId = await provedAccount(h, fresh("closing", "example.com").email);
    await tie(h, accountId, buyer);
    await close(h, buyer);
    const account = await accountById(h, accountId);
    expect(await h.ambaron.account.emailSignIn(String(account?.provedEmail))).toEqual({
      kind: "closed",
    });
    const { sub, email } = fresh("closing.google");
    const google = await googleAccountFor(h, proofOf(sub, email, true));
    const other = await newBuyer(h);
    await tie(h, google, other);
    await close(h, other);
    expect(await h.ambaron.account.emailSignIn(email)).toEqual({ kind: "closed" });
    expect(await accountById(h, google)).toMatchObject({ provedEmail: null });
    expect(await sessionsOf(h, accountId)).toHaveLength(0);
  });

  it("refuses an address that is not one a typed address is cleaned to", async () => {
    const h = siteWith();
    expect(await refusal(h.ambaron.account.emailSignIn("  Pat@Example.COM "))).toMatch(
      /cleanSignUpEmail/,
    );
    expect(await refusal(h.ambaron.account.emailSignIn("not an address"))).toMatch(
      /cleanSignUpEmail/,
    );
  });

  it("shows an account a code opened its proved address on One step left, and makes its code", async () => {
    const h = siteWith();
    const email = fresh("step", "example.com").email;
    const answer = await h.ambaron.account.emailSignIn(email);
    const visitor =
      answer.kind === "session" ? await h.ambaron.account.visitor(answer.secret) : undefined;
    if (!visitor?.accountId) {
      throw new Error("expected an account with no phone yet");
    }
    const step = await h.ambaron.account.phoneStep(visitor.session.customerId, visitor.session.id);
    expect(step).toMatchObject({ email, code: expect.any(String) });
    const codes = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(signups)
        .where(eq(signups.accountId, visitor.accountId ?? "")),
    );
    expect(codes).toMatchObject([{ email, webSessionId: visitor.session.id }]);
  });
});

describe("Google beside a proved address", () => {
  it("adds a new Google account Google is authoritative for to the account a code proved its address on", async () => {
    const h = siteWith();
    const { sub, email } = fresh("google.joins");
    const accountId = await provedAccount(h, email);
    expect(await googleAccountFor(h, proofOf(sub, email, true))).toBe(accountId);
    expect(await accountById(h, accountId)).toMatchObject({
      googleSub: sub,
      googleEmail: email,
      googleAuthoritative: true,
      provedEmail: email,
    });
    expect((await sessionsOf(h, accountId)).map((row) => row.via)).toEqual(["google"]);
  });

  it("joins nothing for an address Google is not authoritative for", async () => {
    const h = siteWith();
    const { sub, email } = fresh("google.alone", "dealer.example");
    const accountId = await provedAccount(h, email);
    const google = await googleAccountFor(h, proofOf(sub, email, false));
    expect(google).not.toBe(accountId);
    expect(await accountById(h, accountId)).toMatchObject({ googleSub: null });
  });

  it("disconnects Google from an account that keeps a proved address, and ends Google's sessions alone", async () => {
    const h = siteWith();
    const buyer = await newBuyer(h);
    const { sub, email } = fresh("disconnect.keeps");
    const accountId = await provedAccount(h, email);
    await googleAccountFor(h, proofOf(sub, email, true));
    await tie(h, accountId, buyer);
    const byCode = await sessionRow(h, { accountId, via: "email" });
    // One the version before started, with no via, is Google's.
    await sessionRow(h, { accountId, via: null });
    expect(await h.ambaron.account.googleDisconnect({ customerId: buyer, accountId })).toBe(true);
    expect(await accountById(h, accountId)).toMatchObject({
      customerId: buyer,
      googleSub: null,
      googleEmail: null,
      googleAuthoritative: null,
      provedEmail: email,
    });
    expect((await sessionsOf(h, accountId)).map((row) => row.id)).toEqual([byCode]);
    expect(await h.ambaron.account.googleAccountOf(buyer)).toEqual({ state: "none" });
    expect(await h.ambaron.account.provedAddressOf(buyer)).toBe(email);
    // There is no Google account left to disconnect.
    expect(await h.ambaron.account.googleDisconnect({ customerId: buyer, accountId })).toBe(false);
  });

  it("connects Google to a buyer whose account has only a proved address", async () => {
    const h = siteWith();
    const buyer = await newBuyer(h);
    const email = fresh("connect.adds", "example.com").email;
    const accountId = await provedAccount(h, email);
    await tie(h, accountId, buyer);
    const { sub } = fresh("connect.adds");
    const answer = await h.ambaron.account.googleConnect(
      { customerId: buyer, sessionId: await sessionRow(h, { customerId: buyer }) },
      proofOf(sub, "connect.adds@gmail.com", true),
    );
    expect(answer).toBe("connected");
    expect(await accountOfBuyer(h, buyer)).toMatchObject({
      id: accountId,
      googleSub: sub,
      provedEmail: email,
    });
    expect(await h.ambaron.account.googleAccountOf(buyer)).toMatchObject({ state: "connected" });
  });

  it("connects a Google account with no buyer yet into a buyer's proved account, ending its sessions, and refuses one with a proved address of its own", async () => {
    const h = siteWith();
    const buyer = await newBuyer(h);
    const accountId = await provedAccount(h, fresh("merge", "example.com").email);
    await tie(h, accountId, buyer);
    const loose = fresh("loose");
    const holder = await googleAccountFor(h, proofOf(loose.sub, loose.email, true));
    const connect = (proof: GoogleProof) =>
      sessionRow(h, { customerId: buyer }).then((sessionId) =>
        h.ambaron.account.googleConnect({ customerId: buyer, sessionId }, proof),
      );
    expect(await connect(proofOf(loose.sub, loose.email, true))).toBe("connected");
    expect(await accountById(h, holder)).toBeUndefined();
    expect(await accountOfBuyer(h, buyer)).toMatchObject({ id: accountId, googleSub: loose.sub });

    const other = await newBuyer(h);
    const otherAccount = await provedAccount(h, fresh("merge.other", "example.com").email);
    await tie(h, otherAccount, other);
    const both = fresh("both");
    const proved = await provedAccount(h, both.email);
    expect(await googleAccountFor(h, proofOf(both.sub, both.email, true))).toBe(proved);
    const answer = await h.ambaron.account.googleConnect(
      { customerId: other, sessionId: await sessionRow(h, { customerId: other }) },
      proofOf(both.sub, both.email, true),
    );
    expect(answer).toBe("taken");
    const kept = await accountById(h, proved);
    expect(kept).toMatchObject({ googleSub: both.sub, connectedAt: null });
    expect(kept?.customerId).not.toBe(other);
  });
});

describe("Verify: proving the card's address for a signed-in buyer", () => {
  const prove = async (h: Harness, customerId: string, email: string) =>
    h.ambaron.account.proveForBuyer(
      { customerId, sessionId: await sessionRow(h, { customerId }) },
      email,
    );

  it("makes an account tied to a buyer who has none, and says so once", async () => {
    const h = siteWith();
    const buyer = await newBuyer(h);
    const email = fresh("verify.new", "example.com").email;
    expect(await prove(h, buyer, email)).toBe("proved");
    expect(await accountOfBuyer(h, buyer)).toMatchObject({
      provedEmail: email,
      customerId: buyer,
      connectedAt: h.clock.now(),
      googleSub: null,
    });
    expect(await prove(h, buyer, email)).toBe("already");
    expect(await prove(h, buyer, fresh("verify.other", "example.com").email)).toBe("has_other");
    // A code for the address now signs in to this buyer.
    const answer = await h.ambaron.account.emailSignIn(email);
    const session =
      answer.kind === "session" ? await h.ambaron.account.session(answer.secret) : undefined;
    expect(session).toMatchObject({ customerId: buyer, via: "email" });
  });

  it("proves the address on the buyer's own Google account", async () => {
    const h = siteWith();
    const buyer = await newBuyer(h);
    const { sub, email } = fresh("verify.google");
    const accountId = await googleAccountFor(h, proofOf(sub, email, true));
    await tie(h, accountId, buyer);
    expect(await prove(h, buyer, email)).toBe("proved");
    expect(await accountById(h, accountId)).toMatchObject({ googleSub: sub, provedEmail: email });
  });

  it("adopts an account with no buyer yet, ending its earlier sessions and its waiting codes", async () => {
    const h = siteWith();
    const buyer = await newBuyer(h);
    const email = fresh("verify.adopt", "example.com").email;
    const answer = await h.ambaron.account.emailSignIn(email);
    const visitor =
      answer.kind === "session" ? await h.ambaron.account.visitor(answer.secret) : undefined;
    if (!visitor?.accountId) {
      throw new Error("expected an account with no phone yet");
    }
    await h.ambaron.account.phoneStep(visitor.session.customerId, visitor.session.id);
    expect(await prove(h, buyer, email)).toBe("proved");
    expect(await accountById(h, visitor.accountId)).toMatchObject({ customerId: buyer });
    expect(await sessionsOf(h, visitor.accountId)).toHaveLength(0);
    const waiting = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(signups)
        .where(and(eq(signups.accountId, visitor.accountId ?? ""), isNull(signups.usedAt))),
    );
    expect(waiting.every((row) => row.expiresAt <= h.clock.now())).toBe(true);
  });

  it("adopts the one account Google is authoritative for the address on, when it has no buyer yet", async () => {
    const h = siteWith();
    const buyer = await newBuyer(h);
    const { sub, email } = fresh("verify.adopt.google");
    const accountId = await googleAccountFor(h, proofOf(sub, email, true));
    expect(await prove(h, buyer, email)).toBe("proved");
    expect(await accountById(h, accountId)).toMatchObject({
      customerId: buyer,
      googleSub: sub,
      provedEmail: email,
    });
    expect(await sessionsOf(h, accountId)).toHaveLength(0);
  });

  it("refuses an address that is another buyer's, by a code or by Google", async () => {
    const h = siteWith();
    const owner = await newBuyer(h);
    const buyer = await newBuyer(h);
    const email = fresh("verify.taken", "example.com").email;
    expect(await prove(h, owner, email)).toBe("proved");
    expect(await prove(h, buyer, email)).toBe("taken");
    const google = fresh("verify.taken.google");
    const accountId = await googleAccountFor(h, proofOf(google.sub, google.email, true));
    await tie(h, accountId, await newBuyer(h));
    expect(await prove(h, buyer, google.email)).toBe("taken");
    expect(await accountOfBuyer(h, buyer)).toBeUndefined();
  });

  it("refuses a session that is not live or a buyer whose door has closed", async () => {
    const h = siteWith();
    const buyer = await newBuyer(h);
    const email = fresh("verify.closed", "example.com").email;
    const other = await newBuyer(h);
    expect(
      await h.ambaron.account.proveForBuyer(
        { customerId: buyer, sessionId: await sessionRow(h, { customerId: other }) },
        email,
      ),
    ).toBe("no_session");
    await close(h, buyer);
    expect(await prove(h, buyer, email)).toBe("no_session");
    expect(await accountOfBuyer(h, buyer)).toBeUndefined();
  });
});

describe("a buyer's deletion", () => {
  it("removes the buyer's account with its proved address, and leaves another's", async () => {
    const h = siteWith();
    const buyer = await newBuyer(h);
    const kept = await newBuyer(h);
    const gone = fresh("deleted", "example.com").email;
    const stays = fresh("kept", "example.com").email;
    expect(
      await h.ambaron.account.proveForBuyer(
        { customerId: buyer, sessionId: await sessionRow(h, { customerId: buyer }) },
        gone,
      ),
    ).toBe("proved");
    expect(
      await h.ambaron.account.proveForBuyer(
        { customerId: kept, sessionId: await sessionRow(h, { customerId: kept }) },
        stays,
      ),
    ).toBe("proved");
    const accountId = String((await accountOfBuyer(h, buyer))?.id);
    await sessionRow(h, { accountId, via: "email" });
    await systemRun(h.ambaron.db, (tx) =>
      removeAccountRows(tx, { customerId: buyer, email: undefined }),
    );
    expect(await accountOfBuyer(h, buyer)).toBeUndefined();
    expect(await sessionsOf(h, accountId)).toHaveLength(0);
    const left = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(webAccounts).where(eq(webAccounts.provedEmailKey, gone.toLowerCase())),
    );
    expect(left).toHaveLength(0);
    expect(await accountOfBuyer(h, kept)).toMatchObject({ provedEmail: stays });
  });
});
