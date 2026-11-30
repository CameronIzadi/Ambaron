// Ambaron's own list of dealers (docs/dealers.md, "The dealer list"): what is kept of a dealer,
// the invite link and the three functions the going-live stream's page calls, the confirmation
// email, the two other doors, a withdrawal, and the settings. Nothing reaches the network.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { dealerInvites, dealerOptins, dealers } from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import {
  acceptDealerInvite,
  CONFIRMATION_SUBJECT,
  confirmByHand,
  confirmDealerAddress,
  DEALER_CONFIRM_PATH,
  DEALER_INVITE_PATH,
  ensureDealer,
  logReply,
  makeInvite,
  markAskedAboutFuture,
  OPT_IN_REFUSED,
  openItems,
  readDealerInvite,
  recordThreadOptIn,
  sendDealerConfirmations,
  storeSiteReading,
  withdrawDealer,
} from "../src/dealers/directory.js";
import { FakeDealerEmail } from "../src/dealers/fake.js";
import { reachOf, suppressionsFor } from "../src/dealers/reach.js";
import { openThread } from "../src/dealers/threads.js";
import {
  DOMAIN,
  listApp,
  listedDealer,
  newBuyer,
  readingWith,
  replyFromDealer,
  unique,
} from "./dealer-list-fixtures.js";
import { freshDatabase, harness } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const BASE = "https://ambaron.test";

/** The token in an invite or a confirmation link. */
function tokenOf(link: string, path: string): string {
  const at = link.indexOf(path);
  if (at < 0) {
    throw new Error("the link is not under its path");
  }
  return link.slice(at + path.length);
}

async function dealerNow(id: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(dealers).where(eq(dealers.id, id)),
  );
  return row;
}

async function optinsOf(dealerId: string) {
  return systemRun(database.db, (tx) =>
    tx.select().from(dealerOptins).where(eq(dealerOptins.dealerId, dealerId)),
  );
}

async function invited(options: { address?: string | null } = {}) {
  const { h } = listApp(database);
  const dealer = await listedDealer(h, options);
  const made = await makeInvite(database.db, { dealerId: dealer.id, days: 45, baseUrl: BASE });
  if (made.status !== "made") {
    throw new Error("the invite should be made");
  }
  return { h, dealer, made, token: tokenOf(made.link, DEALER_INVITE_PATH) };
}

const YES = {
  designatedAddress: " Quotes@Bayside.example ",
  agreedByName: "Pat Example",
  agreedByRole: "Internet Sales Director",
  evidence: "address=quotes@bayside.example\nname=Pat Example\nrole=Internet Sales Director\nyes",
};

describe("what the list keeps of a dealer", () => {
  it("keeps the provider's id, name and website, and nothing more of the provider's", async () => {
    const ref = unique("ref-");
    const first = await ensureDealer(database.db, {
      provider: "visor",
      providerRef: ref,
      name: "Bayside Motors",
      website: "https://www.bayside.example/",
    });
    const again = await ensureDealer(database.db, {
      provider: "visor",
      providerRef: ref,
      name: "Bayside Motors of Doral",
      website: "http://user:pass@bayside.example/",
    });
    expect(again.id).toBe(first.id);
    expect(again).toMatchObject({ name: "Bayside Motors of Doral", website: null });
    const columns = Object.keys(again);
    for (const theirs of ["phone", "street", "address", "hours", "salesHours", "makes"]) {
      expect(columns).not.toContain(theirs);
    }
  });

  it("stores a reading once for the dealer, replaces it on a full read, and keeps it when the site refuses later", async () => {
    const { h } = listApp(database);
    const dealer = await listedDealer(h, {
      reading: {
        ...readingWith("Sales@Bayside.example"),
        form: {
          url: "https://dealer.example/contact",
          fields: [
            { kind: "email", label: "Email", required: true },
            { kind: "phone", label: "Phone (required)", required: true },
            { kind: "nonsense" as "other", label: "x".repeat(200), required: true },
          ],
          challenge: true,
          complete: true,
        },
      },
    });
    expect(dealer).toMatchObject({
      publishedAddress: "sales@bayside.example",
      addressKind: "role",
      addressVisible: true,
      addressTitle: "Sales",
      formUrl: "https://dealer.example/contact",
      formChallenge: true,
      siteMaker: "Dealer.com",
      siteState: "read",
    });
    expect(dealer.formFields?.[2]).toMatchObject({ kind: "other", required: true });
    expect(dealer.formFields?.[2]?.label.length).toBeLessThanOrEqual(80);
    await storeSiteReading(database.db, dealer.id, {
      ...readingWith("x@y.example"),
      state: "refused",
      stoppedAt: "home",
      address: null,
    });
    expect(await dealerNow(dealer.id)).toMatchObject({
      siteState: "refused",
      siteRefusedStep: "home",
      publishedAddress: "sales@bayside.example",
    });
    await storeSiteReading(database.db, dealer.id, {
      ...readingWith("x@y.example"),
      address: null,
    });
    expect(await dealerNow(dealer.id)).toMatchObject({
      siteState: "read",
      siteRefusedStep: null,
      publishedAddress: null,
      formUrl: null,
    });
    // An address that is not one the channel writes to, or a page off the public web, is not kept.
    await storeSiteReading(database.db, dealer.id, readingWith("not an address"));
    expect((await dealerNow(dealer.id))?.publishedAddress).toBeNull();
    await storeSiteReading(database.db, dealer.id, {
      ...readingWith("sales@bayside.example"),
      address: {
        address: "sales@bayside.example",
        kind: "role",
        sourceUrl: "http://10.0.0.1/",
        title: null,
      },
    });
    expect((await dealerNow(dealer.id))?.publishedAddress).toBeNull();
  });

  it("records the one time the question about future requests was put", async () => {
    const { h } = listApp(database);
    const dealer = await listedDealer(h);
    expect(await markAskedAboutFuture(database.db, dealer.id)).toBe(true);
    expect(await markAskedAboutFuture(database.db, dealer.id)).toBe(false);
  });
});

describe("an invite link", () => {
  it("is made for one dealer, names nothing of it, and is read back as that dealership", async () => {
    const { dealer, made, token } = await invited();
    expect(made.link.startsWith(`${BASE}${DEALER_INVITE_PATH}`)).toBe(true);
    expect(made.link).not.toContain(dealer.providerRef);
    expect(made.link.toLowerCase()).not.toContain("motors");
    const [stored] = await systemRun(database.db, (tx) =>
      tx.select().from(dealerInvites).where(eq(dealerInvites.dealerId, dealer.id)),
    );
    // Only the hash is kept.
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(await readDealerInvite(database.db, token)).toEqual({
      status: "valid",
      dealershipName: dealer.name,
      expiresAt: made.expiresAt,
    });
    const days = (made.expiresAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(44.9);
    expect(days).toBeLessThan(45.1);
  });

  it("is accepted once, and is then invalid, as unknown, expired and withdrawn ones are", async () => {
    const { dealer, token } = await invited();
    expect(await acceptDealerInvite(database.db, { token, ...YES })).toEqual({
      status: "accepted",
    });
    expect(await acceptDealerInvite(database.db, { token, ...YES })).toEqual({ status: "invalid" });
    expect(await readDealerInvite(database.db, token)).toEqual({ status: "invalid" });
    const [optin] = await optinsOf(dealer.id);
    expect(optin).toMatchObject({
      door: "invite",
      designatedAddress: "quotes@bayside.example",
      agreedByName: "Pat Example",
      agreedByRole: "Internet Sales Director",
      status: "unconfirmed",
      confirmation: "pending",
    });
    expect(optin?.evidence).toContain("role=Internet Sales Director");

    expect(await readDealerInvite(database.db, "x".repeat(43))).toEqual({ status: "invalid" });
    expect(await readDealerInvite(database.db, "not/a token")).toEqual({ status: "invalid" });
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
    expect(await readDealerInvite(database.db, expired.token)).toEqual({ status: "invalid" });
    expect(await acceptDealerInvite(database.db, { token: expired.token, ...YES })).toEqual({
      status: "invalid",
    });
    // A new invite withdraws the one before.
    const older = await invited();
    const newer = await makeInvite(database.db, {
      dealerId: older.dealer.id,
      days: 45,
      baseUrl: BASE,
    });
    expect(newer.status).toBe("made");
    expect(await readDealerInvite(database.db, older.token)).toEqual({ status: "invalid" });
    expect(await acceptDealerInvite(database.db, { token: older.token, ...YES })).toEqual({
      status: "invalid",
    });
  });

  it("gives one opt-in when the same invite is submitted twice at once", async () => {
    const { dealer, token } = await invited();
    const both = await Promise.all([
      acceptDealerInvite(database.db, { token, ...YES }),
      acceptDealerInvite(database.db, { token, ...YES }),
    ]);
    expect(both.map((answer) => answer.status).sort()).toEqual(["accepted", "invalid"]);
    expect(await optinsOf(dealer.id)).toHaveLength(1);
  });

  it("refuses in fixed words, without using the invite up, a bad address, a missing name and a dealer that said no", async () => {
    const { h, dealer, token } = await invited();
    for (const [input, reason] of [
      [{ ...YES, designatedAddress: "quotes at bayside" }, OPT_IN_REFUSED.address],
      [{ ...YES, designatedAddress: "<a@b.example>" }, OPT_IN_REFUSED.address],
      [{ ...YES, agreedByName: "  " }, OPT_IN_REFUSED.missing],
      [{ ...YES, agreedByRole: "" }, OPT_IN_REFUSED.missing],
    ] as const) {
      expect(await acceptDealerInvite(database.db, { token, ...input })).toEqual({
        status: "refused",
        reason,
      });
    }
    // An address that said no, for any buyer, is refused too.
    const quiet = await listedDealer(h);
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`insert into dealer_suppressions (scope, address, reason) values ('address', 'stopped@bayside.example', 'opt_out')`,
      ),
    );
    expect(
      await acceptDealerInvite(database.db, {
        token,
        ...YES,
        designatedAddress: "stopped@bayside.example",
      }),
    ).toEqual({ status: "refused", reason: OPT_IN_REFUSED.suppressed });
    expect(await optinsOf(dealer.id)).toEqual([]);
    expect((await readDealerInvite(database.db, token)).status).toBe("valid");
    expect(await acceptDealerInvite(database.db, { token, ...YES })).toEqual({
      status: "accepted",
    });
    // A dealer that said no gets no invite at all.
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`insert into dealer_suppressions (scope, dealer_id, reason) values ('dealer', ${quiet.id}, 'opt_out')`,
      ),
    );
    expect(await makeInvite(database.db, { dealerId: quiet.id, days: 45, baseUrl: BASE })).toEqual({
      status: "refused",
      reason: "the dealer asked not to be contacted",
    });
  });
});

describe("the confirmation email", () => {
  /** An invite accepted with an address of its own, so each test finds its own email. */
  async function accepted() {
    const made = await invited({ address: null });
    const address = `${unique("quotes")}@bayside.example`;
    expect(
      await acceptDealerInvite(database.db, {
        token: made.token,
        ...YES,
        designatedAddress: address,
      }),
    ).toEqual({ status: "accepted" });
    return { ...made, address };
  }

  function deps(adapter: FakeDealerEmail) {
    return {
      adapter,
      baseUrl: BASE,
      domain: DOMAIN,
      localPart: "dealers",
      confirmDays: 14,
    };
  }

  it("is recorded before it is sent, sent once from our fixed address, and holds no person's name", async () => {
    const { dealer, address } = await accepted();
    const fake = new FakeDealerEmail();
    const done = await sendDealerConfirmations(database.db, deps(fake));
    expect(done.sent).toBeGreaterThanOrEqual(1);
    const mine = fake.sent.filter((sent) => sent.email.to === address);
    expect(mine.length).toBeGreaterThanOrEqual(1);
    const email = mine.at(-1)?.email;
    expect(email).toMatchObject({
      from: `dealers@${DOMAIN}`,
      counterparty: "dealer",
      subject: CONFIRMATION_SUBJECT,
    });
    expect(email?.text).toContain(`Someone at ${dealer.name} asked`);
    expect(email?.text).toContain(`${BASE}${DEALER_CONFIRM_PATH}`);
    expect(email?.text).not.toContain("Pat");
    const [optin] = await optinsOf(dealer.id);
    expect(optin).toMatchObject({ confirmation: "sent", status: "unconfirmed" });
    expect(optin?.confirmationMessageId).toBeTruthy();
    // Once: a second pass sends nothing more for it.
    const before = fake.sent.length;
    await sendDealerConfirmations(database.db, deps(fake));
    expect(fake.sent.filter((sent) => sent.email.to === address)).toHaveLength(mine.length);
    expect(fake.sent.length).toBe(before);
  });

  it("is never sent again after an unknown outcome, nor after a refusal", async () => {
    const unknown = await accepted();
    const fake = new FakeDealerEmail();
    fake.mode = "unknown";
    await sendDealerConfirmations(database.db, deps(fake));
    expect((await optinsOf(unknown.dealer.id))[0]?.confirmation).toBe("unknown");
    fake.mode = "ok";
    await sendDealerConfirmations(database.db, deps(fake));
    expect(fake.sent.filter((sent) => sent.email.to === unknown.address)).toEqual([]);
    expect((await optinsOf(unknown.dealer.id))[0]?.confirmation).toBe("unknown");
    const refused = await accepted();
    fake.mode = "refuse";
    await sendDealerConfirmations(database.db, deps(fake));
    expect((await optinsOf(refused.dealer.id))[0]?.confirmation).toBe("failed");
    // Both are listed for Cameron, with what to do.
    const open = await openItems(database.db);
    const why = open.unconfirmed
      .filter((row) => [unknown.dealer.name, refused.dealer.name].includes(row.dealer))
      .map((row) => row.why);
    expect(why).toEqual([
      "its confirmation email may not have gone out: make a new invite, or confirm it by hand",
      "its confirmation email failed: make a new invite, or confirm it by hand",
    ]);
  });

  it("waits, pending, while the dealer channel is off", async () => {
    const h = harness(database, { settings: { DEALER_EMAIL: "off" } });
    expect(h.ambaron.fakeDealerEmail).toBeUndefined();
    const dealer = await listedDealer(h);
    const made = await makeInvite(database.db, { dealerId: dealer.id, days: 45, baseUrl: BASE });
    if (made.status !== "made") {
      throw new Error("made");
    }
    await acceptDealerInvite(database.db, {
      token: tokenOf(made.link, DEALER_INVITE_PATH),
      ...YES,
    });
    await h.ambaron.housekeeping();
    expect((await optinsOf(dealer.id))[0]?.confirmation).toBe("pending");
  });

  it("confirms the address with its link, and only then is the address used for anyone", async () => {
    const { dealer, address } = await accepted();
    const fake = new FakeDealerEmail();
    // Unconfirmed, it is used for nobody.
    const before = await dealerNow(dealer.id);
    expect(before?.agreedAddress).toBeNull();
    expect(before && reachOf(before, [])).toMatchObject({ kind: "not_reachable" });
    await sendDealerConfirmations(database.db, deps(fake));
    const text = fake.sent.find((sent) => sent.email.to === address)?.email.text;
    const link = /https:\/\/\S+/.exec(text ?? "")?.[0] ?? "";
    const token = tokenOf(link, DEALER_CONFIRM_PATH);
    expect(await confirmDealerAddress(database.db, token)).toEqual({
      status: "confirmed",
      dealershipName: dealer.name,
    });
    const after = await dealerNow(dealer.id);
    expect(after).toMatchObject({ agreedAddress: address, agreedVia: "invite" });
    expect(after && reachOf(after, [])).toEqual({
      kind: "agreed_address",
      address: address,
    });
    expect((await optinsOf(dealer.id))[0]).toMatchObject({
      status: "confirmed",
      confirmedHow: "link",
    });
    // A second click finds nothing to confirm.
    expect(await confirmDealerAddress(database.db, token)).toEqual({ status: "invalid" });
  });

  it("is confirmed by nothing but the POST's function: a GET of the link confirms nothing", async () => {
    const { h } = listApp(database);
    const { dealer, address } = await accepted();
    const fake = new FakeDealerEmail();
    await sendDealerConfirmations(database.db, deps(fake));
    const text = fake.sent.find((sent) => sent.email.to === address)?.email.text;
    const link = /https:\/\/\S+/.exec(text ?? "")?.[0] ?? "";
    const response = await h.ambaron.http.request(new URL(link).pathname);
    expect(response.status).toBe(404);
    expect((await optinsOf(dealer.id))[0]?.status).toBe("unconfirmed");
    expect((await dealerNow(dealer.id))?.agreedAddress).toBeNull();
  });

  it("refuses an expired link, and a link once the address said no", async () => {
    const expiring = await accepted();
    const fake = new FakeDealerEmail();
    await sendDealerConfirmations(database.db, deps(fake));
    const linkOf = (address: string) =>
      /https:\/\/\S+/.exec(
        fake.sent.filter((sent) => sent.email.to === address).at(-1)?.email.text ?? "",
      )?.[0] ?? "";
    const first = tokenOf(linkOf(expiring.address), DEALER_CONFIRM_PATH);
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerOptins)
        .set({ confirmExpiresAt: sql`now() - interval '1 minute'` })
        .where(eq(dealerOptins.dealerId, expiring.dealer.id)),
    );
    expect(await confirmDealerAddress(database.db, first)).toEqual({ status: "invalid" });
    const silenced = await accepted();
    await sendDealerConfirmations(database.db, deps(fake));
    const second = tokenOf(linkOf(silenced.address), DEALER_CONFIRM_PATH);
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`insert into dealer_suppressions (scope, address, reason) values ('address', ${silenced.address}, 'opt_out')`,
      ),
    );
    expect(await confirmDealerAddress(database.db, second)).toEqual({ status: "invalid" });
    expect((await dealerNow(silenced.dealer.id))?.agreedAddress).toBeNull();
  });
});

describe("the other doors, and a withdrawal", () => {
  it("confirms a logged reply at once, with who said yes, when, and the reply's words", async () => {
    const { h } = listApp(database);
    const dealer = await listedDealer(h);
    const at = new Date("2026-12-02T19:30:00Z");
    expect(
      await logReply(database.db, {
        dealerId: dealer.id,
        address: "Leads@Dealer.example",
        name: "Sam Example",
        role: "BDC Director",
        at,
        words: "Yes, send them to leads@dealer.example.",
      }),
    ).toEqual({ status: "confirmed", address: "leads@dealer.example" });
    expect(await dealerNow(dealer.id)).toMatchObject({
      agreedAddress: "leads@dealer.example",
      agreedVia: "logged_reply",
    });
    expect((await optinsOf(dealer.id))[0]).toMatchObject({
      door: "logged_reply",
      status: "confirmed",
      confirmedHow: "on_record",
      agreedAt: at,
      agreedByName: "Sam Example",
      evidence: "Yes, send them to leads@dealer.example.",
      confirmation: null,
    });
  });

  it("confirms by hand the latest unconfirmed opt-in, and withdrawing clears the agreed address", async () => {
    const { dealer, token } = await invited();
    await acceptDealerInvite(database.db, { token, ...YES });
    expect(await confirmByHand(database.db, dealer.id)).toEqual({
      status: "confirmed",
      address: "quotes@bayside.example",
    });
    expect((await optinsOf(dealer.id))[0]?.confirmedHow).toBe("by_hand");
    expect(await confirmByHand(database.db, dealer.id)).toEqual({ status: "none" });
    expect(await withdrawDealer(database.db, dealer.id)).toEqual({ optins: 1 });
    const after = await dealerNow(dealer.id);
    expect(after).toMatchObject({ agreedAddress: null, agreedVia: null, agreedOptinId: null });
    expect((await optinsOf(dealer.id))[0]).toMatchObject({
      status: "withdrawn",
      withdrawnReason: "by_cameron",
    });
    // It withdrew, and said no to nothing: a withdrawal adds no suppression.
    expect(after && (await systemRun(database.db, (tx) => suppressionsFor(tx, after)))).toEqual([]);
  });

  it("takes a yes given in a buyer's thread from the thread's own sender, confirmed at once, with the email kept for the owner only", async () => {
    const { h, fake } = listApp(database);
    const dealer = await listedDealer(h, { address: "sales@dealer.example" });
    const buyer = await newBuyer(h);
    const thread = await buyer.scope.run((tx) =>
      openThread(tx, {
        customerId: buyer.scope.customerId,
        counterparty: "dealer",
        theirAddress: "sales@dealer.example",
        domain: DOMAIN,
      }),
    );
    await systemRun(database.db, (tx) =>
      tx.execute(sql`update dealer_threads set dealer_id = ${dealer.id} where id = ${thread.id}`),
    );
    expect((await replyFromDealer(h, fake, thread, "Yes, that's fine.")).status).toBe(200);
    const [email] = await systemRun(database.db, (tx) =>
      tx.execute(sql`select id from dealer_emails where thread_id = ${thread.id}`),
    ).then(
      (result) =>
        (Array.isArray(result) ? result : (result as { rows: { id: string }[] }).rows) as {
          id: string;
        }[],
    );
    expect(
      await recordThreadOptIn(database.db, {
        customerId: buyer.scope.customerId,
        emailId: email?.id ?? "",
      }),
    ).toEqual({ status: "confirmed", address: "sales@dealer.example" });
    expect(await dealerNow(dealer.id)).toMatchObject({
      agreedAddress: "sales@dealer.example",
      agreedVia: "thread",
    });
    expect((await optinsOf(dealer.id))[0]).toMatchObject({
      door: "thread",
      evidenceEmailId: email?.id,
      customerId: buyer.scope.customerId,
    });
    // Another buyer's email is no yes for this one.
    const other = await newBuyer(h);
    expect(
      await recordThreadOptIn(database.db, {
        customerId: other.scope.customerId,
        emailId: email?.id ?? "",
      }),
    ).toEqual({ status: "not_a_dealer_reply" });
  });
});
