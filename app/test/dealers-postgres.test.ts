// What only a real Postgres server can show of the dealer list (docs/dealers.md, "The order of
// the locks"): two connections at the same moment. PGlite has one connection, so there every
// transaction already waits for the one before. Skipped unless TEST_DATABASE_URL names a server
// (npm run test:postgres starts one). Nothing reaches the network.

import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEALER_EMAIL_HELD } from "../src/actions/outbox.js";
import { idempotencyKey } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import {
  dealerOptins,
  dealerPendingReports,
  dealerSuppressionSources,
  dealerSuppressions,
  dealers,
  dealerThreads,
} from "../src/db/schema/pass.js";
import { systemRun } from "../src/db/scope.js";
import {
  acceptDealerInvite,
  applyDeliveryReport,
  applyPendingReports,
  DEALER_INVITE_PATH,
  makeInvite,
  sendDealerConfirmations,
} from "../src/dealers/directory.js";
import { FakeDealerEmail } from "../src/dealers/fake.js";
import { lockDealerKeys } from "../src/dealers/locks.js";
import { openDealerThread } from "../src/dealers/open-thread.js";
import { recordDealerEmail } from "../src/dealers/outgoing.js";
import {
  carAt,
  DOMAIN,
  listApp,
  listedDealer,
  livePass,
  newBuyer,
  sendInThread,
  threadWith,
  unique,
} from "./dealer-list-fixtures.js";
import { freshDatabase } from "./helpers.js";

const onServer = Boolean(process.env.TEST_DATABASE_URL);
const YES = { mayContact: async () => true };

let database: Database;
beforeAll(async () => {
  if (onServer) {
    database = await freshDatabase();
  }
});
afterAll(async () => {
  await database?.close();
});

function gate(): { opened: Promise<void>; open(): void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

async function rows<T>(query: ReturnType<typeof sql>): Promise<T[]> {
  return (await database.db.execute(query)) as unknown as T[];
}

async function waitingForLock(): Promise<number> {
  const [row] = await rows<{ waiting: number }>(sql`
    select count(*)::int as waiting from pg_locks
    where locktype = 'advisory' and not granted
      and database = (select oid from pg_database where datname = current_database())`);
  return row?.waiting ?? 0;
}

async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting until ${what}`);
}

describe.skipIf(!onServer)("the dealer list on a real Postgres server", () => {
  it("does not send an email whose address said no while its claim waited for the dealer's lock", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const address = `${unique("sales")}@race.example`;
    const dealer = await listedDealer(h, { address });
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, address);
    const recorded = await buyer.scope.run((tx) =>
      recordDealerEmail(
        tx,
        {
          outbox: h.ambaron.outbox,
          channelOn: true,
          outreach: YES,
          emailsPerDay: h.ambaron.config.DEALER_EMAILS_PER_THREAD_PER_DAY,
        },
        {
          customerId: buyer.scope.customerId,
          idempotencyKey: idempotencyKey("dealer-postgres-test", unique("k")),
          threadId: thread.id,
          subject: "Out-the-door price request",
          text: "Hello,\n\nCould you send an itemized out-the-door price?\n",
        },
      ),
    );
    if (recorded.status !== "recorded") {
      throw new Error("the email should be recorded");
    }
    // A no being written: the dealer's and the address's locks, as every suppression takes them.
    const held = gate();
    const letGo = gate();
    const no = systemRun(database.db, async (tx) => {
      await lockDealerKeys(tx, { dealerIds: [dealer.id], addresses: [address] });
      await tx.insert(dealerSuppressions).values({ scope: "address", address, reason: "opt_out" });
      held.open();
      await letGo.opened;
    });
    await held.opened;
    const claim = h.ambaron.outbox.dispatch(buyer.scope, recorded.action.id);
    try {
      await until(async () => (await waitingForLock()) >= 1, "the claim waits for the no");
    } finally {
      letGo.open();
      await no;
    }
    expect(await claim).toEqual({ status: "failed", error: DEALER_EMAIL_HELD.suppressed });
    expect(fake.sent.filter((one) => one.email.to === address)).toEqual([]);
  });

  it("opens one thread when two openings for one dealer come at once, and one of two when the wave has room for one", async () => {
    const { h } = listApp(database, { PASS_WAVE_SIZE: "1", PASS_SECOND_WAVE_MIN_QUOTES: "1" });
    const open = (buyer: Awaited<ReturnType<typeof newBuyer>>, listingId: string) =>
      openDealerThread(
        h.ambaron.db,
        { settings: h.ambaron.config, domain: DOMAIN, now: h.clock.now() },
        { customerId: buyer.scope.customerId, listingId, wave: 1 },
      );
    const threadsOf = (buyer: Awaited<ReturnType<typeof newBuyer>>) =>
      systemRun(database.db, (tx) =>
        tx
          .select({ id: dealerThreads.id })
          .from(dealerThreads)
          .where(eq(dealerThreads.customerId, buyer.scope.customerId)),
      );
    const first = await newBuyer(h);
    await livePass(h, first.scope);
    const listingId = await carAt(h, first, await listedDealer(h));
    const same = await Promise.all([open(first, listingId), open(first, listingId)]);
    expect(same.map((one) => one.status).sort()).toEqual(["exists", "opened"]);
    expect(await threadsOf(first)).toHaveLength(1);
    const second = await newBuyer(h);
    await livePass(h, second.scope);
    const a = await carAt(h, second, await listedDealer(h));
    const b = await carAt(h, second, await listedDealer(h));
    const two = await Promise.all([open(second, a), open(second, b)]);
    expect(two.map((one) => one.status).sort()).toEqual(["opened", "refused"]);
    expect(await threadsOf(second)).toHaveLength(1);
  });

  it("refuses an acceptance whose invite was replaced while it waited for the dealer's lock", async () => {
    const { h } = listApp(database);
    const dealer = await listedDealer(h);
    const made = await makeInvite(database.db, {
      dealerId: dealer.id,
      invitedAddress: `owner@${unique("store")}.example`,
      days: 45,
      baseUrl: "https://ambaron.test",
    });
    if (made.status !== "made") {
      throw new Error("the invite should be made");
    }
    const token = made.link.slice(
      made.link.indexOf(DEALER_INVITE_PATH) + DEALER_INVITE_PATH.length,
    );
    // A replacement holding the dealer's lock: it withdraws the open invite, as makeInvite does.
    const held = gate();
    const letGo = gate();
    const replacement = systemRun(database.db, async (tx) => {
      await lockDealerKeys(tx, { dealerIds: [dealer.id] });
      await tx.execute(
        sql`update dealer_invites set withdrawn_at = now() where dealer_id = ${dealer.id} and withdrawn_at is null`,
      );
      held.open();
      await letGo.opened;
    });
    await held.opened;
    const acceptance = acceptDealerInvite(database.db, {
      token,
      designatedAddress: `quotes@${unique("store")}.example`,
      agreedByName: "Pat",
      agreedByRole: "Internet Sales Director",
      evidence: "yes",
    });
    try {
      await until(async () => (await waitingForLock()) >= 1, "the acceptance waits");
    } finally {
      letGo.open();
      await replacement;
    }
    expect(await acceptance).toEqual({ status: "invalid" });
    expect(
      await systemRun(database.db, (tx) =>
        tx.select().from(dealerOptins).where(eq(dealerOptins.dealerId, dealer.id)),
      ),
    ).toEqual([]);
  });

  it("sends a confirmation once when two servers' housekeeping claim it at the same moment", async () => {
    const { h } = listApp(database);
    const dealer = await listedDealer(h);
    const store = unique("store");
    const made = await makeInvite(database.db, {
      dealerId: dealer.id,
      invitedAddress: `owner@${store}.example`,
      days: 45,
      baseUrl: "https://ambaron.test",
    });
    if (made.status !== "made") {
      throw new Error("the invite should be made");
    }
    const token = made.link.slice(
      made.link.indexOf(DEALER_INVITE_PATH) + DEALER_INVITE_PATH.length,
    );
    const address = `quotes@${store}.example`;
    expect(
      await acceptDealerInvite(database.db, {
        token,
        designatedAddress: address,
        agreedByName: "Pat",
        agreedByRole: "Internet Sales Director",
        evidence: "yes",
      }),
    ).toEqual({ status: "accepted", confirmation: "channel_off" });
    const adapter = new FakeDealerEmail();
    const deps = {
      adapter,
      baseUrl: "https://ambaron.test",
      domain: DOMAIN,
      localPart: "dealers",
      confirmDays: 14,
      otherDomain: "send" as const,
    };
    await Promise.all([
      sendDealerConfirmations(database.db, deps),
      sendDealerConfirmations(database.db, deps),
    ]);
    expect(adapter.sent.filter((one) => one.email.to === address)).toHaveLength(1);
  });

  it("stores a report delivered twice at once once, and applies a held report once when two workers take it", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const address = `${unique("sales")}@replay.example`;
    const dealer = await listedDealer(h, { address });
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, dealer, address);
    const ref = `stand-in-${unique("replayed")}`;
    const report = () =>
      applyDeliveryReport(database.db, fake.name, {
        providerRef: ref,
        kind: "complaint",
        permanent: false,
      });
    expect((await Promise.all([report(), report()])).sort()).toEqual(["duplicate", "held"]);
    // Its email is then sent under that reference, which applies it once.
    fake.nextRefs.push(ref);
    const sent = await sendInThread(h, buyer.scope, thread.id);
    expect(sent.status).toBe("sent");
    const sources = () =>
      systemRun(database.db, (tx) =>
        tx
          .select({ id: dealerSuppressionSources.id })
          .from(dealerSuppressionSources)
          .where(eq(dealerSuppressionSources.reportRef, `${fake.name}:${ref}`)),
      ).then((found) => found.length);
    const once = await sources();
    expect(once).toBeGreaterThanOrEqual(1);
    // Made due again, as a report whose application was cut off is: two workers find it at once,
    // and only one of them takes it.
    await systemRun(database.db, (tx) =>
      tx
        .update(dealerPendingReports)
        .set({ appliedAt: null, claimedAt: null, nextTryAt: sql`now()` })
        .where(eq(dealerPendingReports.providerRef, ref)),
    );
    const workers = await Promise.all([
      applyPendingReports(database.db),
      applyPendingReports(database.db),
    ]);
    expect(workers.map((one) => one.applied).sort()).toEqual([0, 1]);
    expect(await sources()).toBeGreaterThanOrEqual(once);
    const [stored] = await systemRun(database.db, (tx) =>
      tx.select().from(dealerPendingReports).where(eq(dealerPendingReports.providerRef, ref)),
    );
    expect(stored?.appliedAt).not.toBeNull();
    expect(
      await systemRun(database.db, (tx) =>
        tx
          .select({ id: dealerSuppressions.id })
          .from(dealerSuppressions)
          .where(eq(dealerSuppressions.address, address)),
      ),
    ).toHaveLength(1);
  });

  it("takes every dealer's lock before the address and the rows when a permanent bounce clears another dealer's address", async () => {
    const { h, fake } = listApp(database, {}, YES);
    const address = `${unique("sales")}@shared.example`;
    // Two dealers publish one address, and the second has also agreed to it.
    const first = await listedDealer(h, { address });
    const second = await listedDealer(h, { address });
    await systemRun(database.db, (tx) =>
      tx.execute(sql`update dealers set agreed_address = ${address}, agreed_via = 'invite',
        agreed_at = now(), agreed_optin_id = gen_random_uuid() where id = ${second.id}`),
    );
    const buyer = await newBuyer(h);
    const thread = await threadWith(h, buyer.scope, first, address);
    const ref = `stand-in-${unique("bounced")}`;
    fake.nextRefs.push(ref);
    expect((await sendInThread(h, buyer.scope, thread.id)).status).toBe("sent");
    // A stop link's press for the second dealer: its lock, then its row, as applyStopLink takes them.
    const held = gate();
    const letGo = gate();
    const press = systemRun(database.db, async (tx) => {
      await lockDealerKeys(tx, { dealerIds: [second.id] });
      held.open();
      await letGo.opened;
      await tx.execute(sql`update dealers set agreed_address = null, agreed_via = null,
        agreed_at = null, agreed_optin_id = null where id = ${second.id}`);
    });
    await held.opened;
    const bounce = applyDeliveryReport(database.db, fake.name, {
      providerRef: ref,
      kind: "bounce",
      permanent: true,
      recipients: [address],
    });
    try {
      await until(async () => (await waitingForLock()) >= 1, "the bounce waits for the press");
    } finally {
      letGo.open();
    }
    // Taken the other way round (the address and the rows first, the dealer's lock last), the two
    // deadlock and the server cancels one of them.
    await expect(press).resolves.toBeUndefined();
    await expect(bounce).resolves.toBe("applied");
    const after = await systemRun(database.db, (tx) =>
      tx
        .select({ published: dealers.publishedAddress })
        .from(dealers)
        .where(inArray(dealers.id, [first.id, second.id])),
    );
    expect(after).toEqual([{ published: null }, { published: null }]);
  });
});
