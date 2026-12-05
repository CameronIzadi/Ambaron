// Ambaron's own list of dealers (docs/dealers.md, "The dealer list"): what is kept of a dealer,
// the invite link and the three functions the going-live stream's page calls, the confirmation
// email and its setting, the logged reply and the thread's yes, a withdrawal. Nothing reaches the
// network.

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import { ownerFaults } from "../src/db/schema/live.js";
import {
  dealerEmails,
  dealerInvites,
  dealerOptins,
  dealerSendReceipts,
  dealers,
} from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import {
  acceptDealerInvite,
  applyDeliveryReport,
  CONFIRMATION_SUBJECT,
  confirmByHand,
  confirmDealerAddress,
  DEALER_CONFIRM_PATH,
  DEALER_INVITE_PATH,
  ensureDealer,
  logReply,
  makeInvite,
  markFutureQuestion,
  OPT_IN_REFUSED,
  openItems,
  REPLY_HELD,
  readDealerConfirmation,
  readDealerInvite,
  recordThreadOptIn,
  sendDealerConfirmations,
  storeSiteReading,
  withdrawDealer,
} from "../src/dealers/directory.js";
import { FakeDealerEmail } from "../src/dealers/fake.js";
import { StandInMailServers } from "../src/dealers/mail-servers.js";
import { type DealerRow, reachOf, suppressionsFor } from "../src/dealers/reach.js";
import {
  boundThread,
  DOMAIN,
  listApp,
  listedDealer,
  newBuyer,
  readingWith,
  replyFromDealer,
  sendInThread,
  unique,
} from "./dealer-list-fixtures.js";
import { freshDatabase, harness } from "./helpers.js";
import { rawMail } from "./mail-fixtures.js";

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

/** The owner's faults stored about one row (docs/owner.md). */
async function ownerFaultsAbout(about: string) {
  return systemRun(database.db, (tx) =>
    tx
      .select({ fault: ownerFaults.fault, state: ownerFaults.state })
      .from(ownerFaults)
      .where(eq(ownerFaults.about, about)),
  );
}

/** The domain of a listed dealer's own website. */
function siteDomain(dealer: DealerRow): string {
  return new URL(dealer.website ?? "https://none.example/").hostname;
}

async function invited(options: { address?: string | null } = {}) {
  const { h } = listApp(database);
  const dealer = await listedDealer(h, options);
  const invitedAddress = `sales@${siteDomain(dealer)}`;
  const made = await makeInvite(database.db, {
    dealerId: dealer.id,
    invitedAddress,
    days: 45,
    baseUrl: BASE,
  });
  if (made.status !== "made") {
    throw new Error("the invite should be made");
  }
  return { h, dealer, made, invitedAddress, token: tokenOf(made.link, DEALER_INVITE_PATH) };
}

const YES = {
  designatedAddress: " Quotes@Bayside.example ",
  agreedByName: "Pat Example",
  agreedByRole: "Internet Sales Director",
  evidence: "address=quotes@bayside.example\nname=Pat Example\nrole=Internet Sales Director\nyes",
};

function deps(adapter: FakeDealerEmail, otherDomain: "send" | "hold" = "send") {
  return {
    adapter,
    baseUrl: BASE,
    domain: DOMAIN,
    localPart: "dealers",
    confirmDays: 14,
    otherDomain,
  };
}

/** The confirmation emails the stand-in was asked to send to one address, at the adapter's call. */
function sentTo(fake: FakeDealerEmail, address: string) {
  return fake.sent.filter((sent) => sent.email.to === address);
}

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
            { kind: "email", label: null, required: true },
            { kind: "phone", label: null, required: true },
            { kind: "nonsense" as "other", label: "x".repeat(200), required: true },
          ],
          challenge: true,
          complete: true,
        },
      },
    });
    const stored = await dealerNow(dealer.id);
    expect(stored).toMatchObject({
      publishedAddress: "sales@bayside.example",
      addressKind: "role",
      addressVisible: true,
      addressTitle: "Sales",
      formUrl: "https://dealer.example/contact",
      formChallenge: true,
      formComplete: true,
      siteMaker: "Dealer.com",
      siteState: "read",
    });
    expect(stored?.formFields?.[2]).toMatchObject({ kind: "other", required: true });
    expect(stored?.formFields?.[2]?.label?.length).toBeLessThanOrEqual(40);
    await storeSiteReading(
      database.db,
      dealer.id,
      {
        ...readingWith("x@y.example"),
        state: "refused",
        stoppedAt: "home",
        address: null,
      },
      { mailServers: new StandInMailServers() },
    );
    expect(await dealerNow(dealer.id)).toMatchObject({
      siteState: "refused",
      siteRefusedStep: "home",
      publishedAddress: "sales@bayside.example",
    });
    await storeSiteReading(
      database.db,
      dealer.id,
      {
        ...readingWith("x@y.example"),
        address: null,
      },
      { mailServers: new StandInMailServers() },
    );
    expect(await dealerNow(dealer.id)).toMatchObject({
      siteState: "read",
      siteRefusedStep: null,
      publishedAddress: null,
      formUrl: null,
    });
    // An address that is not one the channel writes to, or a page off the public web, is not kept.
    await storeSiteReading(database.db, dealer.id, readingWith("not an address"), {
      mailServers: new StandInMailServers(),
    });
    expect((await dealerNow(dealer.id))?.publishedAddress).toBeNull();
    await storeSiteReading(
      database.db,
      dealer.id,
      {
        ...readingWith("sales@bayside.example"),
        address: {
          address: "sales@bayside.example",
          kind: "role",
          sourceUrl: "http://10.0.0.1/",
          title: null,
        },
      },
      { mailServers: new StandInMailServers() },
    );
    expect((await dealerNow(dealer.id))?.publishedAddress).toBeNull();
  });
});

describe("an invite link", () => {
  it("is made for one dealer to an address Cameron writes to, names nothing of it, and is read back as that dealership", async () => {
    const { dealer, made, token, invitedAddress } = await invited();
    expect(made.link.startsWith(`${BASE}${DEALER_INVITE_PATH}`)).toBe(true);
    expect(made.link).not.toContain(dealer.providerRef);
    const [stored] = await systemRun(database.db, (tx) =>
      tx.select().from(dealerInvites).where(eq(dealerInvites.dealerId, dealer.id)),
    );
    // Only the hash is kept, with the address it was sent to.
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(stored?.invitedAddress).toBe(invitedAddress);
    expect(await readDealerInvite(database.db, token)).toEqual({
      status: "valid",
      dealershipName: dealer.name,
      expiresAt: made.expiresAt,
    });
    const days = (made.expiresAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(44.9);
    expect(days).toBeLessThan(45.1);
  });

  it("says whether a link was made, replaced (the earlier no longer works), or not made for a store that opted in", async () => {
    const first = await invited();
    const again = await makeInvite(database.db, {
      dealerId: first.dealer.id,
      invitedAddress: first.invitedAddress,
      days: 45,
      baseUrl: BASE,
    });
    expect(again.status).toBe("replaced");
    expect(await readDealerInvite(database.db, first.token)).toEqual({ status: "invalid" });
    await logReplyAndConfirm(first.dealer.id, first.invitedAddress);
    const opted = await makeInvite(database.db, {
      dealerId: first.dealer.id,
      invitedAddress: first.invitedAddress,
      days: 45,
      baseUrl: BASE,
    });
    expect(opted).toMatchObject({ status: "already_opted_in", dealershipName: first.dealer.name });
    const forced = await makeInvite(database.db, {
      dealerId: first.dealer.id,
      invitedAddress: first.invitedAddress,
      days: 45,
      baseUrl: BASE,
      again: true,
    });
    // The link made just before is still open, so this one replaces it.
    expect(forced.status).toBe("replaced");
    expect(
      await makeInvite(database.db, {
        dealerId: first.dealer.id,
        invitedAddress: "not an address",
        days: 45,
        baseUrl: BASE,
      }),
    ).toEqual({
      status: "refused",
      reason: "the address to invite is not one Ambaron can send to",
    });
  });

  it("is accepted once, and is then invalid, as unknown, malformed, expired and withdrawn ones are", async () => {
    const { dealer, token } = await invited();
    expect(await acceptDealerInvite(database.db, { token, ...YES })).toEqual({
      status: "accepted",
      confirmation: "channel_off",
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
      // On neither the invited address's domain nor the website's: marked, whatever the setting.
      otherDomain: true,
    });
    expect(optin?.evidence).toContain("role=Internet Sales Director");
    for (const bad of ["x".repeat(43), "not/a token", "", "a".repeat(200)]) {
      expect(await readDealerInvite(database.db, bad), bad).toEqual({ status: "invalid" });
      expect(await acceptDealerInvite(database.db, { token: bad, ...YES }), bad).toEqual({
        status: "invalid",
      });
      expect(await confirmDealerAddress(database.db, bad), bad).toEqual({ status: "invalid" });
    }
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
    const withdrawn = await invited();
    await withdrawDealer(database.db, withdrawn.dealer.id);
    expect(await acceptDealerInvite(database.db, { token: withdrawn.token, ...YES })).toEqual({
      status: "invalid",
    });
  });

  it("says what became of the confirmation email, from what it wrote: queued, held for the owner, or waiting for the channel", async () => {
    const other = { ...YES, designatedAddress: `${unique("quotes")}@bayside.example` };
    // The channel on, sending to any domain: recorded pending, and the channel sends it.
    const queued = await invited();
    expect(
      await acceptDealerInvite(
        database.db,
        { token: queued.token, ...other },
        { otherDomain: "send", channelOn: true },
      ),
    ).toEqual({ status: "accepted", confirmation: "queued" });
    expect((await optinsOf(queued.dealer.id))[0]?.confirmation).toBe("pending");
    // Another domain with hold: held here, as housekeeping would hold it, whether or not the
    // channel is on.
    for (const channelOn of [true, false]) {
      const held = await invited();
      expect(
        await acceptDealerInvite(
          database.db,
          { token: held.token, ...YES, designatedAddress: `${unique("quotes")}@bayside.example` },
          { otherDomain: "hold", channelOn },
        ),
      ).toEqual({ status: "accepted", confirmation: "held" });
      expect((await optinsOf(held.dealer.id))[0]).toMatchObject({
        confirmation: "held",
        otherDomain: true,
      });
    }
    // The website's own domain with hold: not held.
    const onSite = await invited();
    expect(
      await acceptDealerInvite(
        database.db,
        {
          token: onSite.token,
          ...YES,
          designatedAddress: `${unique("quotes")}@${siteDomain(onSite.dealer)}`,
        },
        { otherDomain: "hold", channelOn: true },
      ),
    ).toEqual({ status: "accepted", confirmation: "queued" });
    // The channel off: recorded, and nothing is sent until it is on.
    const off = await invited();
    expect(
      await acceptDealerInvite(
        database.db,
        { token: off.token, ...YES, designatedAddress: `${unique("quotes")}@bayside.example` },
        { otherDomain: "send", channelOn: false },
      ),
    ).toEqual({ status: "accepted", confirmation: "channel_off" });
    expect((await optinsOf(off.dealer.id))[0]?.confirmation).toBe("pending");
    // The app's bound function, with the stand-in channel on and the default setting.
    const bound = await invited();
    expect(
      await bound.h.ambaron.dealerInvitePage.acceptDealerInvite({
        token: bound.token,
        ...YES,
        designatedAddress: `${unique("quotes")}@bayside.example`,
      }),
    ).toEqual({ status: "accepted", confirmation: "queued" });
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

  it("refuses in fixed words, without using the invite up, a bad address, one of our own domain, a missing name and a no", async () => {
    const { h, dealer, token } = await invited();
    for (const [input, reason] of [
      [{ ...YES, designatedAddress: "quotes at bayside" }, OPT_IN_REFUSED.address],
      [{ ...YES, designatedAddress: "<a@b.example>" }, OPT_IN_REFUSED.address],
      [{ ...YES, designatedAddress: `dealers@${DOMAIN}` }, OPT_IN_REFUSED.address],
      [{ ...YES, agreedByName: "  " }, OPT_IN_REFUSED.missing],
      [{ ...YES, agreedByRole: "" }, OPT_IN_REFUSED.missing],
    ] as const) {
      expect(
        await acceptDealerInvite(database.db, { token, ...input }, { ourMailDomain: DOMAIN }),
      ).toEqual({ status: "refused", reason });
    }
    // The app's bound function refuses our own domain without being told it.
    expect(
      await h.ambaron.dealerInvitePage.acceptDealerInvite({
        token,
        ...YES,
        designatedAddress: `anything@${DOMAIN}`,
      }),
    ).toEqual({ status: "refused", reason: OPT_IN_REFUSED.address });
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
      confirmation: "channel_off",
    });
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`insert into dealer_suppressions (scope, dealer_id, reason) values ('dealer', ${quiet.id}, 'opt_out')`,
      ),
    );
    expect(
      await makeInvite(database.db, {
        dealerId: quiet.id,
        invitedAddress: "a@quiet.example",
        days: 45,
        baseUrl: BASE,
      }),
    ).toEqual({ status: "refused", reason: "the dealer asked not to be contacted" });
  });
});

/** A logged reply on the invite's own domain, confirmed by the dealer's click. */
async function logReplyAndConfirm(dealerId: string, invitedAddress: string) {
  await logReply(database.db, {
    dealerId,
    address: invitedAddress,
    from: invitedAddress,
    name: "Sam Example",
    role: "BDC Director",
    at: new Date(),
    words: "yes",
  });
  const fake = new FakeDealerEmail();
  await sendDealerConfirmations(database.db, deps(fake));
  const text = sentTo(fake, invitedAddress).at(-1)?.email.text ?? "";
  const link = /https:\/\/\S+/.exec(text)?.[0] ?? "";
  expect(await confirmDealerAddress(database.db, tokenOf(link, DEALER_CONFIRM_PATH))).toMatchObject(
    { status: "confirmed" },
  );
}

describe("the confirmation email", () => {
  /** An invite accepted with an address of its own, so each test finds its own email. */
  async function accepted(options: { onSite?: boolean } = {}) {
    const made = await invited({ address: null });
    const address = options.onSite
      ? `${unique("quotes")}@${siteDomain(made.dealer)}`
      : `${unique("quotes")}@bayside.example`;
    expect(
      await acceptDealerInvite(database.db, {
        token: made.token,
        ...YES,
        designatedAddress: address,
      }),
    ).toEqual({ status: "accepted", confirmation: "channel_off" });
    return { ...made, address };
  }

  it("is recorded before it is sent, sent once from our fixed address, holds no person's name, and leaves a receipt", async () => {
    const { dealer, address } = await accepted();
    const [before] = await optinsOf(dealer.id);
    expect(before?.confirmation).toBe("pending");
    const fake = new FakeDealerEmail();
    await sendDealerConfirmations(database.db, deps(fake));
    // At the adapter's call.
    const calls = sentTo(fake, address);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.email).toMatchObject({
      from: `dealers@${DOMAIN}`,
      counterparty: "dealer",
      subject: CONFIRMATION_SUBJECT,
    });
    expect(calls[0]?.email.text).toContain(`Someone at ${dealer.name} asked`);
    expect(calls[0]?.email.text).toContain(`${BASE}${DEALER_CONFIRM_PATH}`);
    expect(calls[0]?.email.text).not.toContain("Pat");
    const [optin] = await optinsOf(dealer.id);
    expect(optin).toMatchObject({
      confirmation: "sent",
      status: "unconfirmed",
      confirmationProviderRef: calls[0]?.result.providerRef,
    });
    const [receipt] = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(dealerSendReceipts)
        .where(eq(dealerSendReceipts.optinId, optin?.id ?? "")),
    );
    expect(receipt).toMatchObject({
      kind: "confirmation",
      recipient: address,
      state: "sent",
      providerRef: calls[0]?.result.providerRef,
    });
    // Once: a second pass sends nothing more for it.
    await sendDealerConfirmations(database.db, deps(fake));
    expect(sentTo(fake, address)).toHaveLength(1);
  });

  it("is read by its link's page, which confirms nothing and writes nothing, and answers one invalid for every token that will not confirm", async () => {
    const { dealer, address } = await accepted();
    // Not yet sent: its link does not exist, so nothing is valid.
    const [pending] = await optinsOf(dealer.id);
    expect(pending?.confirmTokenHash).toBeNull();
    const fake = new FakeDealerEmail();
    await sendDealerConfirmations(database.db, deps(fake));
    const text = sentTo(fake, address).at(-1)?.email.text ?? "";
    const token = tokenOf(/https:\/\/\S+/.exec(text)?.[0] ?? "", DEALER_CONFIRM_PATH);
    const [before] = await optinsOf(dealer.id);
    const read = await readDealerConfirmation(database.db, token);
    expect(read).toEqual({
      status: "valid",
      dealershipName: dealer.name,
      address,
      expiresAt: before?.confirmExpiresAt,
    });
    // Read twice, and nothing of the opt-in or the dealer changed.
    await readDealerConfirmation(database.db, token);
    expect(await optinsOf(dealer.id)).toEqual([before]);
    expect((await dealerNow(dealer.id))?.agreedAddress).toBeNull();
    // The app's page reads it the same.
    const { h } = listApp(database);
    expect(await h.ambaron.dealerInvitePage.readDealerConfirmation(token)).toEqual(read);
    for (const bad of ["x".repeat(43), "not/a token", "", "a".repeat(200), "b".repeat(43)]) {
      expect(await readDealerConfirmation(database.db, bad), bad).toEqual({ status: "invalid" });
    }
    // A no given since: invalid, as confirming would refuse it.
    await systemRun(database.db, (tx) =>
      tx.execute(
        sql`insert into dealer_suppressions (scope, address, reason) values ('address', ${address}, 'opt_out')`,
      ),
    );
    expect(await readDealerConfirmation(database.db, token)).toEqual({ status: "invalid" });
    // Used: confirmed once, then invalid.
    const used = await accepted();
    await sendDealerConfirmations(database.db, deps(fake));
    const usedToken = tokenOf(
      /https:\/\/\S+/.exec(sentTo(fake, used.address).at(-1)?.email.text ?? "")?.[0] ?? "",
      DEALER_CONFIRM_PATH,
    );
    expect((await readDealerConfirmation(database.db, usedToken)).status).toBe("valid");
    expect(await confirmDealerAddress(database.db, usedToken)).toMatchObject({
      status: "confirmed",
    });
    expect(await readDealerConfirmation(database.db, usedToken)).toEqual({ status: "invalid" });
    // Expired.
    const expired = await accepted();
    await sendDealerConfirmations(database.db, deps(fake));
    const expiredToken = tokenOf(
      /https:\/\/\S+/.exec(sentTo(fake, expired.address).at(-1)?.email.text ?? "")?.[0] ?? "",
      DEALER_CONFIRM_PATH,
    );
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerOptins)
        .set({ confirmExpiresAt: sql`now() - interval '1 minute'` })
        .where(eq(dealerOptins.dealerId, expired.dealer.id)),
    );
    expect(await readDealerConfirmation(database.db, expiredToken)).toEqual({ status: "invalid" });
    // Withdrawn with its dealer.
    const withdrawn = await accepted();
    await sendDealerConfirmations(database.db, deps(fake));
    const withdrawnToken = tokenOf(
      /https:\/\/\S+/.exec(sentTo(fake, withdrawn.address).at(-1)?.email.text ?? "")?.[0] ?? "",
      DEALER_CONFIRM_PATH,
    );
    await withdrawDealer(database.db, withdrawn.dealer.id);
    expect(await readDealerConfirmation(database.db, withdrawnToken)).toEqual({
      status: "invalid",
    });
  });

  it("goes to an address on another domain with DEALER_CONFIRM_OTHER_DOMAIN=send, and waits for Cameron with hold", async () => {
    const sendFake = new FakeDealerEmail();
    const toSend = await accepted();
    await sendDealerConfirmations(database.db, deps(sendFake, "send"));
    expect(sentTo(sendFake, toSend.address)).toHaveLength(1);
    const holdFake = new FakeDealerEmail();
    const toHold = await accepted();
    const onSite = await accepted({ onSite: true });
    await sendDealerConfirmations(database.db, deps(holdFake, "hold"));
    expect(sentTo(holdFake, toHold.address)).toEqual([]);
    expect((await optinsOf(toHold.dealer.id))[0]).toMatchObject({
      confirmation: "held",
      otherDomain: true,
    });
    // An address on the dealer's own website's domain goes, whatever the setting.
    expect(sentTo(holdFake, onSite.address)).toHaveLength(1);
    expect((await optinsOf(onSite.dealer.id))[0]?.otherDomain).toBe(false);
    const open = await openItems(database.db);
    expect(open.unconfirmed.find((row) => row.address === toHold.address)).toMatchObject({
      otherDomain: true,
      confirmation: "held",
    });
  });

  it("is never sent again after an unknown outcome, nor after a refusal, nor once six hours have passed", async () => {
    const unknown = await accepted();
    const fake = new FakeDealerEmail();
    fake.mode = "unknown";
    await sendDealerConfirmations(database.db, deps(fake));
    expect((await optinsOf(unknown.dealer.id))[0]?.confirmation).toBe("unknown");
    fake.mode = "ok";
    await sendDealerConfirmations(database.db, deps(fake));
    expect(sentTo(fake, unknown.address)).toEqual([]);
    const refused = await accepted();
    fake.mode = "refuse";
    await sendDealerConfirmations(database.db, deps(fake));
    expect((await optinsOf(refused.dealer.id))[0]?.confirmation).toBe("failed");
    fake.mode = "ok";
    const stale = await accepted();
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerOptins)
        .set({ createdAt: sql`now() - interval '6 hours 1 minute'` })
        .where(eq(dealerOptins.dealerId, stale.dealer.id)),
    );
    await sendDealerConfirmations(database.db, deps(fake));
    expect(sentTo(fake, stale.address)).toEqual([]);
    expect((await optinsOf(stale.dealer.id))[0]?.confirmation).toBe("failed");
    // Each is listed for Cameron, with what to do.
    const open = await openItems(database.db);
    const why = (address: string) => open.unconfirmed.find((row) => row.address === address)?.why;
    expect(why(unknown.address)).toBe(
      "its confirmation email may not have gone out: make a new invite, or confirm it by hand",
    );
    for (const address of [refused.address, stale.address]) {
      expect(why(address)).toBe(
        "its confirmation email failed or was not sent in time: make a new invite, or confirm it by hand",
      );
    }
    // And the owner is told of each, once, by the opt-in's id (docs/owner.md).
    for (const made of [unknown, refused, stale]) {
      const optin = (await optinsOf(made.dealer.id))[0]?.id ?? "";
      expect(await ownerFaultsAbout(optin), made.address).toEqual([
        { fault: "dealer_confirmation_not_sent", state: "stored" },
      ]);
    }
    await sendDealerConfirmations(database.db, deps(fake));
    const optin = (await optinsOf(unknown.dealer.id))[0]?.id ?? "";
    expect(await ownerFaultsAbout(optin)).toHaveLength(1);
  });

  it("tells the owner of a send a crash cut off, once, in the step that makes it unknown, and of no sent one", async () => {
    const cutOff = await accepted();
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerOptins)
        .set({ confirmation: "sending", confirmationClaimedAt: sql`now() - interval '16 minutes'` })
        .where(eq(dealerOptins.dealerId, cutOff.dealer.id)),
    );
    const fake = new FakeDealerEmail();
    await sendDealerConfirmations(database.db, deps(fake));
    const [row] = await optinsOf(cutOff.dealer.id);
    expect(row?.confirmation).toBe("unknown");
    expect(sentTo(fake, cutOff.address)).toEqual([]);
    expect(await ownerFaultsAbout(row?.id ?? "")).toEqual([
      { fault: "dealer_confirmation_not_sent", state: "stored" },
    ]);
    await sendDealerConfirmations(database.db, deps(fake));
    expect(await ownerFaultsAbout(row?.id ?? "")).toHaveLength(1);
    // A confirmation that went out raises nothing; nor does one held for Cameron by design.
    const sent = await accepted();
    await sendDealerConfirmations(database.db, deps(fake));
    const [sentRow] = await optinsOf(sent.dealer.id);
    expect(sentRow?.confirmation).toBe("sent");
    expect(await ownerFaultsAbout(sentRow?.id ?? "")).toEqual([]);
    const held = await accepted();
    await sendDealerConfirmations(database.db, deps(new FakeDealerEmail(), "hold"));
    const [heldRow] = await optinsOf(held.dealer.id);
    expect(heldRow?.confirmation).toBe("held");
    expect(await ownerFaultsAbout(heldRow?.id ?? "")).toEqual([]);
  });

  it("waits, pending, while the dealer channel is off, through housekeeping's own entry", async () => {
    const h = harness(database, { settings: { DEALER_EMAIL: "off" } });
    expect(h.ambaron.fakeDealerEmail).toBeUndefined();
    const dealer = await listedDealer(h);
    const made = await makeInvite(database.db, {
      dealerId: dealer.id,
      invitedAddress: `sales@${siteDomain(dealer)}`,
      days: 45,
      baseUrl: BASE,
    });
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

  it("is sent by housekeeping's own entry when the channel is on", async () => {
    const { h, fake } = listApp(database);
    const dealer = await listedDealer(h, { address: null });
    const made = await makeInvite(database.db, {
      dealerId: dealer.id,
      invitedAddress: `sales@${siteDomain(dealer)}`,
      days: 45,
      baseUrl: BASE,
    });
    if (made.status !== "made") {
      throw new Error("made");
    }
    const address = `${unique("q")}@${siteDomain(dealer)}`;
    await h.ambaron.dealerInvitePage.acceptDealerInvite({
      token: tokenOf(made.link, DEALER_INVITE_PATH),
      ...YES,
      designatedAddress: address,
    });
    await h.ambaron.housekeeping();
    expect(sentTo(fake, address)).toHaveLength(1);
  });

  it("confirms the address with its link, and only then is the address used for anyone", async () => {
    const { dealer, address } = await accepted();
    const fake = new FakeDealerEmail();
    const before = await dealerNow(dealer.id);
    expect(before?.agreedAddress).toBeNull();
    expect(before && reachOf(before, [])).toMatchObject({ kind: "not_reachable" });
    await sendDealerConfirmations(database.db, deps(fake));
    const link = /https:\/\/\S+/.exec(sentTo(fake, address)[0]?.email.text ?? "")?.[0] ?? "";
    const token = tokenOf(link, DEALER_CONFIRM_PATH);
    expect(await confirmDealerAddress(database.db, token)).toEqual({
      status: "confirmed",
      dealershipName: dealer.name,
    });
    const after = await dealerNow(dealer.id);
    expect(after).toMatchObject({ agreedAddress: address, agreedVia: "invite" });
    expect(after && reachOf(after, [])).toEqual({ kind: "agreed_address", address });
    expect((await optinsOf(dealer.id))[0]).toMatchObject({
      status: "confirmed",
      confirmedHow: "link",
    });
    expect(await confirmDealerAddress(database.db, token)).toEqual({ status: "invalid" });
  });

  it("is confirmed by nothing but the POST's function: a GET of the link through the HTTP app confirms nothing", async () => {
    const { h } = listApp(database);
    const { dealer, address } = await accepted();
    const fake = new FakeDealerEmail();
    await sendDealerConfirmations(database.db, deps(fake));
    const link = /https:\/\/\S+/.exec(sentTo(fake, address)[0]?.email.text ?? "")?.[0] ?? "";
    for (const method of ["GET", "HEAD"]) {
      const response = await h.ambaron.http.request(new URL(link).pathname, { method });
      if (method === "GET") {
        // The page a mail scanner opens: one button whose form posts to its own address, no script.
        expect(response.status, method).toBe(200);
        const html = await response.text();
        expect(html).toContain('<form method="post">');
        expect(html).not.toMatch(/<script/i);
      } else {
        expect(response.status, method).toBeLessThan(500);
      }
    }
    expect((await optinsOf(dealer.id))[0]?.status).toBe("unconfirmed");
    expect((await dealerNow(dealer.id))?.agreedAddress).toBeNull();
  });

  it("refuses an expired link, and a link once the address said no", async () => {
    const expiring = await accepted();
    const fake = new FakeDealerEmail();
    await sendDealerConfirmations(database.db, deps(fake));
    const linkOf = (address: string) =>
      /https:\/\/\S+/.exec(sentTo(fake, address).at(-1)?.email.text ?? "")?.[0] ?? "";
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

  it("withdraws its opt-in and suppresses its address, never the dealer, on a complaint about it", async () => {
    const { dealer, address } = await accepted();
    const fake = new FakeDealerEmail();
    await sendDealerConfirmations(database.db, deps(fake));
    const ref = sentTo(fake, address)[0]?.result.providerRef ?? "";
    expect(
      await applyDeliveryReport(database.db, fake.name, {
        providerRef: ref,
        kind: "complaint",
        permanent: false,
      }),
    ).toBe("applied");
    expect((await optinsOf(dealer.id))[0]).toMatchObject({
      status: "withdrawn",
      withdrawnReason: "complaint",
    });
    const fresh = await dealerNow(dealer.id);
    const nos = fresh ? await systemRun(database.db, (tx) => suppressionsFor(tx, fresh)) : [];
    expect(nos.filter((row) => row.scope === "dealer")).toEqual([]);
    const byAddress = await systemRun(database.db, (tx) =>
      tx.execute(sql`select reason from dealer_suppressions where address = ${address}`),
    );
    const rows = (
      Array.isArray(byAddress) ? byAddress : (byAddress as { rows: unknown[] }).rows
    ) as {
      reason: string;
    }[];
    expect(rows.map((row) => row.reason)).toEqual(["complaint"]);
  });
});

describe("a logged reply", () => {
  it("does not confirm: its email goes by itself only to an address on the invited address's or the website's domain", async () => {
    const onInvited = await invited({ address: null });
    const invitedDomain = "bayside-group.example";
    await makeInvite(database.db, {
      dealerId: onInvited.dealer.id,
      invitedAddress: `pat@${invitedDomain}`,
      days: 45,
      baseUrl: BASE,
    });
    const viaInvited = await logReply(database.db, {
      dealerId: onInvited.dealer.id,
      address: `Leads@${invitedDomain}`,
      from: "someone@elsewhere.example",
      name: "Sam Example",
      role: "BDC Director",
      at: new Date("2026-11-28T19:30:00Z"),
      words: "Yes, send them to leads@ that domain.",
    });
    expect(viaInvited).toMatchObject({ status: "recorded", confirmation: "pending" });
    const onWebsite = await invited({ address: null });
    const viaWebsite = await logReply(database.db, {
      dealerId: onWebsite.dealer.id,
      address: `leads@${siteDomain(onWebsite.dealer)}`,
      from: `leads@${siteDomain(onWebsite.dealer)}`,
      name: "Sam Example",
      role: "BDC Director",
      at: new Date(),
      words: "yes",
    });
    expect(viaWebsite).toMatchObject({ status: "recorded", confirmation: "pending" });
    const fake = new FakeDealerEmail();
    await sendDealerConfirmations(database.db, deps(fake, "hold"));
    expect(sentTo(fake, `leads@${invitedDomain}`)).toHaveLength(1);
    expect(sentTo(fake, `leads@${siteDomain(onWebsite.dealer)}`)).toHaveLength(1);
    for (const dealer of [onInvited.dealer, onWebsite.dealer]) {
      const [optin] = await optinsOf(dealer.id);
      expect(optin).toMatchObject({ door: "logged_reply", status: "unconfirmed" });
      expect((await dealerNow(dealer.id))?.agreedAddress).toBeNull();
    }
    const [stored] = await optinsOf(onInvited.dealer.id);
    expect(stored).toMatchObject({
      replyFrom: "someone@elsewhere.example",
      evidence: "Yes, send them to leads@ that domain.",
      agreedAt: new Date("2026-11-28T19:30:00Z"),
    });
  });

  it("sends nothing and confirms nothing for a stranger's reply naming an address on the stranger's own domain", async () => {
    const { dealer } = await invited({ address: null });
    const logged = await logReply(database.db, {
      dealerId: dealer.id,
      address: "quotes@stranger.example",
      from: "boss@stranger.example",
      name: "Not The Dealer",
      role: "Manager",
      at: new Date(),
      words: "Yes, send them to quotes@stranger.example",
    });
    expect(logged).toEqual({
      status: "recorded",
      address: "quotes@stranger.example",
      confirmation: "held",
      why: REPLY_HELD.otherDomain,
      otherDomain: true,
    });
    for (const setting of ["send", "hold"] as const) {
      const fake = new FakeDealerEmail();
      await sendDealerConfirmations(database.db, deps(fake, setting));
      expect(sentTo(fake, "quotes@stranger.example"), setting).toEqual([]);
    }
    expect((await optinsOf(dealer.id))[0]).toMatchObject({
      status: "unconfirmed",
      confirmation: "held",
    });
    const row = (await openItems(database.db)).unconfirmed.find(
      (one) => one.address === "quotes@stranger.example",
    );
    expect(row).toMatchObject({
      replyFrom: "boss@stranger.example",
      otherDomain: true,
      why: REPLY_HELD.otherDomain,
    });
  });

  it("waits for Cameron when the store has no invite at all", async () => {
    const { h } = listApp(database);
    const dealer = await listedDealer(h, { address: null });
    const logged = await logReply(database.db, {
      dealerId: dealer.id,
      address: `leads@${siteDomain(dealer)}`,
      from: `leads@${siteDomain(dealer)}`,
      name: "Sam",
      role: "BDC",
      at: new Date(),
      words: "yes",
    });
    expect(logged).toMatchObject({ confirmation: "held", why: REPLY_HELD.noInvite });
  });

  it("is confirmed by hand, and a withdrawal clears the agreed address and adds no no", async () => {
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
    expect(after && (await systemRun(database.db, (tx) => suppressionsFor(tx, after)))).toEqual([]);
  });
});

describe("a yes given in a buyer's thread", () => {
  async function threadWithQuestion(options: { ask?: boolean; address?: string } = {}) {
    const { h, fake } = listApp(database, {}, { mayContact: async () => true });
    const address = options.address ?? "sales@dealer.example";
    const dealer = await listedDealer(h, { address });
    const buyer = await newBuyer(h);
    const thread = await boundThread(h.ambaron.db, buyer.scope.customerId, {
      theirAddress: address,
      dealer,
    });
    const sent = await sendInThread(h, buyer.scope, thread.id);
    expect(sent.status).toBe("sent");
    const [out] = await systemRun(database.db, (tx) =>
      tx
        .select()
        .from(dealerEmails)
        .where(eq(dealerEmails.actionId, sent.actionId ?? "")),
    );
    if (options.ask !== false) {
      expect(
        await markFutureQuestion(database.db, {
          customerId: buyer.scope.customerId,
          emailId: out?.id ?? "",
        }),
      ).toBe(true);
    }
    return { h, fake, dealer, buyer, thread };
  }

  async function inboundId(threadId: string) {
    const rows = await systemRun(database.db, (tx) =>
      tx.select().from(dealerEmails).where(eq(dealerEmails.threadId, threadId)),
    );
    return rows.filter((row) => row.direction === "in").at(-1)?.id ?? "";
  }

  it("is taken from the dealership's authenticated sender, after the question, once, confirmed on the record", async () => {
    const { h, fake, dealer, buyer, thread } = await threadWithQuestion();
    h.clock.advanceMinutes(5);
    await replyFromDealer(h, fake, thread, "Yes, that's fine.", "Pat <sales@dealer.example>");
    const emailId = await inboundId(thread.id);
    // Its caller decides it was a yes; without that, nothing.
    expect(
      await recordThreadOptIn(database.db, {
        customerId: buyer.scope.customerId,
        emailId,
        saidYes: false,
      }),
    ).toEqual({ status: "not_a_dealer_yes" });
    expect(
      await recordThreadOptIn(database.db, {
        customerId: buyer.scope.customerId,
        emailId,
        saidYes: true,
      }),
    ).toEqual({ status: "confirmed", address: "sales@dealer.example" });
    expect(await dealerNow(dealer.id)).toMatchObject({
      agreedAddress: "sales@dealer.example",
      agreedVia: "thread",
    });
    expect((await optinsOf(dealer.id))[0]).toMatchObject({
      door: "thread",
      confirmedHow: "on_record",
      evidenceEmailId: emailId,
      customerId: buyer.scope.customerId,
    });
    // One opt-in for one evidence email.
    expect(
      await recordThreadOptIn(database.db, {
        customerId: buyer.scope.customerId,
        emailId,
        saidYes: true,
      }),
    ).toEqual({ status: "exists" });
    // Another buyer's email is no yes for this one.
    const other = await newBuyer(h);
    expect(
      await recordThreadOptIn(database.db, {
        customerId: other.scope.customerId,
        emailId,
        saidYes: true,
      }),
    ).toEqual({ status: "not_a_dealer_yes" });
  });

  it("is not taken with no question put, from a stranger, or from a failed verdict", async () => {
    const unasked = await threadWithQuestion({ ask: false });
    await replyFromDealer(unasked.h, unasked.fake, unasked.thread, "Yes", "sales@dealer.example");
    expect(
      await recordThreadOptIn(database.db, {
        customerId: unasked.buyer.scope.customerId,
        emailId: await inboundId(unasked.thread.id),
        saidYes: true,
      }),
    ).toEqual({ status: "not_a_dealer_yes" });
    const stranger = await threadWithQuestion();
    stranger.h.clock.advanceMinutes(5);
    await replyFromDealer(stranger.h, stranger.fake, stranger.thread, "Yes", "a@stranger.example");
    expect(
      await recordThreadOptIn(database.db, {
        customerId: stranger.buyer.scope.customerId,
        emailId: await inboundId(stranger.thread.id),
        saidYes: true,
      }),
    ).toEqual({ status: "not_a_dealer_yes" });
    const spoofed = await threadWithQuestion();
    spoofed.h.clock.advanceMinutes(5);
    const { body } = spoofed.fake.receive(
      rawMail({
        to: spoofed.thread.ourAddress,
        text: "Yes",
        from: "sales@dealer.example",
      }),
      [spoofed.thread.ourAddress],
      { at: spoofed.h.clock.now(), verdicts: { dmarc: "FAIL" } },
    );
    await spoofed.h.ambaron.http.request("/webhooks/dealer-email", {
      method: "POST",
      body,
      headers: { "content-type": "text/plain; charset=UTF-8" },
    });
    expect(
      await recordThreadOptIn(database.db, {
        customerId: spoofed.buyer.scope.customerId,
        emailId: await inboundId(spoofed.thread.id),
        saidYes: true,
      }),
    ).toEqual({ status: "not_a_dealer_yes" });
  });

  it("on a dealer's free mail address, is taken only from that exact address", async () => {
    const own = `${unique("storesales")}@gmail.com`;
    const other = await threadWithQuestion({ address: own });
    other.h.clock.advanceMinutes(5);
    await replyFromDealer(
      other.h,
      other.fake,
      other.thread,
      "Yes",
      `${unique("someone")}@gmail.com`,
    );
    expect(
      await recordThreadOptIn(database.db, {
        customerId: other.buyer.scope.customerId,
        emailId: await inboundId(other.thread.id),
        saidYes: true,
      }),
    ).toEqual({ status: "not_a_dealer_yes" });
    const exact = await threadWithQuestion({ address: `${unique("storesales")}@gmail.com` });
    exact.h.clock.advanceMinutes(5);
    await replyFromDealer(exact.h, exact.fake, exact.thread, "Yes", exact.thread.theirAddress);
    expect(
      (
        await recordThreadOptIn(database.db, {
          customerId: exact.buyer.scope.customerId,
          emailId: await inboundId(exact.thread.id),
          saidYes: true,
        })
      ).status,
    ).toBe("confirmed");
  });
});
