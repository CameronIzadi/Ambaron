// The owner's faults (docs/owner.md): the closed list, and tellOwner, which stores a fault in the
// transaction of the fact that makes it one, once for its name and its id, and refuses an `about`
// that is not of the fault's declared kind.

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { idempotencyKey } from "../src/core/ids.js";
import type { Database } from "../src/db/client.js";
import { ensureCustomerConversation } from "../src/db/queries.js";
import { ownerFaults } from "../src/db/schema/live.js";
import { actions, events } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import {
  isAboutOfKind,
  isDay,
  isOwnerFault,
  OWNER_FAULT_NAMES,
  OWNER_FAULTS,
  type OwnerFault,
} from "../src/owner/faults.js";
import {
  FAULT_REFUSED,
  OwnerFaultRefused,
  ownerFaultList,
  tellOwner,
  tellOwnerNow,
} from "../src/owner/tell.js";
import { freshDatabase, harness, newPhone, refusal, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

async function rowsAbout(about: string) {
  return systemRun(database.db, (tx) =>
    tx.select().from(ownerFaults).where(eq(ownerFaults.about, about)),
  );
}

/** A day no other test of this file uses, so each test reads its own rows. */
let dayCounter = 0;
function freshDay(): string {
  dayCounter += 1;
  const date = new Date(Date.UTC(2030, 0, 1) + dayCounter * 86_400_000);
  return date.toISOString().slice(0, 10);
}

describe("the closed list", () => {
  it("has exactly today's faults, each with its two sentences and the kind of its id", () => {
    expect([...OWNER_FAULT_NAMES]).toEqual([
      "owner_alerts_refused",
      "dealer_confirmation_not_sent",
      "listings_budget_reached",
      "deletion_stuck",
      "refund_returned_by_bank",
      "refund_unknown_after_a_day",
      "provider_balance_short",
      "refund_refused",
      "payment_disputed",
      "payment_missing_at_provider",
      "event_given_up",
    ]);
    for (const name of OWNER_FAULT_NAMES) {
      const entry = OWNER_FAULTS[name];
      // A name the database's CHECK takes.
      expect(name).toMatch(/^[a-z_]{1,60}$/);
      expect(["id", "day"]).toContain(entry.about);
      for (const sentence of [entry.says, entry.toDo]) {
        // Plain, short, ASCII, one line, ending as a sentence does.
        expect(sentence, name).toMatch(/^[\x20-\x7e]{10,160}$/);
        expect(sentence, name).toMatch(/[.]$/);
      }
    }
    expect(OWNER_FAULTS.listings_budget_reached.about).toBe("day");
    expect(OWNER_FAULTS.event_given_up.about).toBe("id");
  });

  it("is the only source of a fault's name: a name not on it does not compile, and is refused at run time", async () => {
    // @ts-expect-error: a name that is not on the list is not an OwnerFault.
    const notOnList: OwnerFault = "refund_failed";
    expect(isOwnerFault(notOnList)).toBe(false);
    for (const odd of ["constructor", "toString", "__proto__", "", 7, null, undefined]) {
      expect(isOwnerFault(odd), String(odd)).toBe(false);
    }
    await expect(
      tellOwnerNow(database.db, { fault: notOnList, about: randomUUID() }),
    ).rejects.toThrow(new OwnerFaultRefused(FAULT_REFUSED.notOnList));
  });

  it("reads a day only when it exists, and an id only as the database writes a uuid", () => {
    for (const day of ["2026-12-01", "2028-02-29", "1999-12-31"]) {
      expect(isDay(day), day).toBe(true);
    }
    for (const day of ["2026-02-29", "2026-13-01", "2026-00-10", "2026-12-32", "2026-1-01"]) {
      expect(isDay(day), day).toBe(false);
    }
    expect(isAboutOfKind("id", "00000000-0000-4000-8000-000000000001")).toBe(true);
    expect(isAboutOfKind("id", "00000000-0000-4000-8000-00000000000A")).toBe(false);
    expect(isAboutOfKind("id", "{00000000-0000-4000-8000-000000000001}")).toBe(false);
    expect(isAboutOfKind("day", 20261201)).toBe(false);
  });
});

describe("tellOwner", () => {
  /** What must never leave the server as a fault's id, for either kind. */
  const NEVER = [
    "+15555550123",
    "(555) 555-0123",
    "pat@example.org",
    "the buyer wrote this",
    "cus_ABC123def456",
    "pi_3Nk2Lm4Op5Qr6St7",
    "",
    " 2026-12-01",
    "2026-12-01\n",
    `${randomUUID()} `,
  ];

  it("refuses an about that is a number, an address, free text or a provider's id, and one of the other kind", async () => {
    for (const about of NEVER) {
      await expect(
        tellOwnerNow(database.db, { fault: "dealer_confirmation_not_sent", about }),
        about,
      ).rejects.toThrow(new OwnerFaultRefused(FAULT_REFUSED.notAnId));
      await expect(
        tellOwnerNow(database.db, { fault: "listings_budget_reached", about }),
        about,
      ).rejects.toThrow(new OwnerFaultRefused(FAULT_REFUSED.notADay));
    }
    // A uuid for a day's fault, and a day for an id's.
    await expect(
      tellOwnerNow(database.db, { fault: "listings_budget_reached", about: randomUUID() }),
    ).rejects.toThrow(new OwnerFaultRefused(FAULT_REFUSED.notADay));
    await expect(
      tellOwnerNow(database.db, { fault: "deletion_stuck", about: "2026-12-01" }),
    ).rejects.toThrow(new OwnerFaultRefused(FAULT_REFUSED.notAnId));
    // Its words name nothing that was given.
    for (const words of Object.values(FAULT_REFUSED)) {
      expect(words).not.toMatch(/@|\+1|cus_|pi_/);
    }
  });

  it("is refused by the database too when written past the function, for every such about", async () => {
    // The CHECK holds the shape: a uuid or a day, and nothing else. Which kind each fault takes
    // is the function's to hold, since the database does not keep the list.
    for (const about of NEVER) {
      const said = await refusal(
        systemRun(database.db, (tx) =>
          tx.insert(ownerFaults).values({ fault: "dealer_confirmation_not_sent", about }),
        ),
      );
      expect(said, about).toContain("owner_faults_check");
    }
  });

  it("stores the fault with its fact or not at all: a transaction that throws after it leaves none", async () => {
    const about = randomUUID();
    await expect(
      systemRun(database.db, async (tx) => {
        await tellOwner(tx, { fault: "deletion_stuck", about });
        throw new Error("the fact's own write failed");
      }),
    ).rejects.toThrow("the fact's own write failed");
    expect(await rowsAbout(about)).toEqual([]);
    // And with its fact, it is there.
    await systemRun(database.db, (tx) => tellOwner(tx, { fault: "deletion_stuck", about }));
    expect(await rowsAbout(about)).toMatchObject([
      { fault: "deletion_stuck", about, state: "stored", refusal: null, settledAt: null },
    ]);
  });

  it("stores once for its name and its id, and the same id under another name apart", async () => {
    const about = randomUUID();
    for (let i = 0; i < 3; i += 1) {
      await tellOwnerNow(database.db, { fault: "dealer_confirmation_not_sent", about });
    }
    await systemRun(database.db, async (tx) => {
      await tellOwner(tx, { fault: "dealer_confirmation_not_sent", about });
      await tellOwner(tx, { fault: "dealer_confirmation_not_sent", about });
    });
    expect(await rowsAbout(about)).toHaveLength(1);
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about });
    expect((await rowsAbout(about)).map((row) => row.fault).sort()).toEqual([
      "dealer_confirmation_not_sent",
      "deletion_stuck",
    ]);
    const day = freshDay();
    await tellOwnerNow(database.db, { fault: "listings_budget_reached", about: day });
    await tellOwnerNow(database.db, { fault: "listings_budget_reached", about: day });
    expect(await rowsAbout(day)).toHaveLength(1);
  });

  it("stores a stored fault waiting for its email, and the refused alert's own fault as listed, already settled", async () => {
    const about = randomUUID();
    await tellOwnerNow(database.db, { fault: "owner_alerts_refused", about });
    const [row] = await rowsAbout(about);
    expect(row).toMatchObject({ fault: "owner_alerts_refused", state: "listed", refusal: null });
    expect(row?.settledAt).toBeInstanceOf(Date);
    // Settled by the database's own clock, as it was stored.
    const [times] = await systemRun(database.db, (tx) =>
      tx
        .select({ same: sql<boolean>`${ownerFaults.settledAt} = ${ownerFaults.storedAt}` })
        .from(ownerFaults)
        .where(eq(ownerFaults.about, about)),
    );
    expect(times?.same).toBe(true);
  });
});

describe("the stored list the command reads", () => {
  it("is every fault, newest first", async () => {
    const first: string = randomUUID();
    const second: string = randomUUID();
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about: first });
    await tellOwnerNow(database.db, { fault: "deletion_stuck", about: second });
    await systemRun(database.db, (tx) =>
      tx
        .update(ownerFaults)
        .set({ storedAt: sql`now() - interval '1 minute'` })
        .where(eq(ownerFaults.about, first)),
    );
    const { rows: list } = await ownerFaultList(database.db);
    const order = list.map((row) => row.about).filter((about) => [first, second].includes(about));
    expect(order).toEqual([second, first]);
    expect(Object.keys(list[0] ?? {}).sort()).toEqual(
      ["about", "fault", "refusal", "state", "storedAt"].sort(),
    );
  });
});

describe("an event given up on (event_given_up)", () => {
  const APOLOGY = "Sorry, I hit a problem with your last message. Could you send it again?";

  /** A buyer whose text failed its first two tries, with its third due now. */
  async function failedTwice() {
    let down = true;
    const reply = replyOnce("ok");
    const h = harness(database, {
      queueMode: "manual",
      script: (request, turn) => {
        if (down || typeof reply !== "function") {
          throw new Error("the model is down");
        }
        return reply(request, turn);
      },
    });
    const phone = newPhone();
    const text = await h.text(phone, "hello");
    if (text.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.ambaron.inlineQueue?.pending.splice(0);
    for (const wait of [0, 30, 240]) {
      h.clock.advanceMinutes(wait / 60);
      if (wait < 240) {
        await expect(h.ambaron.runner.processEvent(text.eventId)).rejects.toThrow(
          "the model is down",
        );
      }
    }
    return {
      h,
      phone,
      ...text,
      up: () => {
        down = false;
      },
    };
  }

  async function faultsAbout(about: string) {
    return systemRun(database.db, (tx) =>
      tx.select().from(ownerFaults).where(eq(ownerFaults.about, about)),
    );
  }

  async function eventRow(h: { ambaron: { db: typeof database.db } }, id: string) {
    const [row] = await systemRun(h.ambaron.db, (tx) =>
      tx.select().from(events).where(eq(events.id, id)),
    );
    return row;
  }

  it("is stored once with the drop, beside the apology recorded exactly as before", async () => {
    const { h, phone, eventId, customerId } = await failedTwice();
    await expect(h.ambaron.runner.processEvent(eventId)).rejects.toThrow("the model is down");

    const row = await eventRow(h, eventId);
    expect(row?.status).toBe("dropped");
    expect(row?.attempts).toBe(3);
    expect(row?.error).toBe("the model is down");
    const faults = await faultsAbout(eventId);
    expect(faults.map((fault) => [fault.fault, fault.about, fault.state])).toEqual([
      ["event_given_up", eventId, "stored"],
    ]);

    // The apology: its kind, key, payload, grant's reason and status as the run role wrote them.
    const [apology] = await systemRun(h.ambaron.db, (tx) =>
      tx
        .select()
        .from(actions)
        .where(
          and(
            eq(actions.customerId, customerId),
            eq(actions.idempotencyKey, idempotencyKey("apology", eventId)),
          ),
        ),
    );
    const conversationId = await (await h.scopeFor(phone)).run((tx) =>
      ensureCustomerConversation(tx, customerId),
    );
    expect(apology?.kind).toBe("message.send");
    expect(apology?.runId).toBeNull();
    expect(apology?.payload).toEqual({ conversationId, body: APOLOGY, notice: true });
    expect(apology?.policyReason).toBe("a notice that an event could not be handled");
    expect(apology?.status).toBe("sent");
    expect(h.messaging.bodies(phone)).toEqual([APOLOGY]);

    // The same event cannot store a second: a dropped event is never claimed again, and the
    // fault is once for its id.
    expect((await h.ambaron.runner.processEvent(eventId)).status).toBe("skipped");
    await tellOwnerNow(database.db, { fault: "event_given_up", about: eventId });
    expect(await faultsAbout(eventId)).toHaveLength(1);
  });

  it("is stored for an event whose runs kept dying, and for a kind that owes the buyer no text", async () => {
    const h = harness(database, { queueMode: "manual", script: replyOnce("ok") });
    const phone = newPhone();
    const text = await h.text(phone, "hello");
    if (text.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.ambaron.inlineQueue?.pending.splice(0);
    // Three runs claimed it and died, and the third's claim has gone stale.
    const stale = new Date(h.clock.now().getTime() - 11 * 60_000);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(events)
        .set({ status: "processing", attempts: 3, claimedAt: stale })
        .where(eq(events.id, text.eventId)),
    );
    expect((await h.ambaron.runner.processEvent(text.eventId)).status).toBe("dropped");
    expect((await eventRow(h, text.eventId))?.error).toBe("its runs kept dying");
    expect((await faultsAbout(text.eventId)).map((fault) => fault.fault)).toEqual([
      "event_given_up",
    ]);

    // A search.found event owes the buyer nothing: it is dropped in silence, and the owner
    // is still told.
    const found = await h.ambaron.router.ingest({
      type: "search.found",
      source: "check",
      externalId: `given-up-${randomUUID()}`,
      customerId: text.customerId,
      searchId: randomUUID(),
      checkCount: 1,
      items: [{ listingId: randomUUID(), kind: "new" }],
    });
    if (found.status !== "accepted") {
      throw new Error("expected the event to be stored");
    }
    h.ambaron.inlineQueue?.pending.splice(0);
    await systemRun(h.ambaron.db, (tx) =>
      tx
        .update(events)
        .set({ status: "processing", attempts: 3, claimedAt: stale })
        .where(eq(events.id, found.eventId)),
    );
    expect((await h.ambaron.runner.processEvent(found.eventId)).status).toBe("dropped");
    expect((await faultsAbout(found.eventId)).map((fault) => fault.fault)).toEqual([
      "event_given_up",
    ]);
    // Only the buyer's text owed them the apology.
    expect(h.messaging.bodies(phone)).toEqual([APOLOGY]);
  });

  it("stores neither the drop nor the fault when the give-up's transaction fails", async () => {
    const { h, eventId, up } = await failedTwice();
    const record = vi
      .spyOn(h.ambaron.outbox, "record")
      .mockRejectedValueOnce(new Error("the apology could not be written"));
    await expect(h.ambaron.runner.processEvent(eventId)).rejects.toThrow(
      "the apology could not be written",
    );
    record.mockRestore();
    const row = await eventRow(h, eventId);
    expect(row?.status).toBe("processing");
    expect(row?.error).toBe("the model is down");
    expect(await faultsAbout(eventId)).toEqual([]);

    // Its claim goes stale, the next claim finds its tries spent, and the give-up is made then,
    // once, with its fault.
    up();
    h.clock.advanceMinutes(11);
    expect((await h.ambaron.runner.processEvent(eventId)).status).toBe("dropped");
    expect((await faultsAbout(eventId)).map((fault) => fault.fault)).toEqual(["event_given_up"]);
  });

  it("writes nothing for a run that was replaced before its give-up", async () => {
    // A gate that lets another worker take the event over, and then fails the try: the
    // give-up's own transaction is the next write, and its fence finds the claim gone.
    let eventId = "";
    const h = harness(database, {
      queueMode: "manual",
      gates: [
        {
          name: "takes over",
          check: async () => {
            await systemRun(database.db, (tx) =>
              tx.update(events).set({ attempts: 4 }).where(eq(events.id, eventId)),
            );
            throw new Error("the gate failed");
          },
        },
      ],
    });
    const phone = newPhone();
    const text = await h.text(phone, "hello");
    if (text.status !== "accepted") {
      throw new Error("expected the text to be accepted");
    }
    h.ambaron.inlineQueue?.pending.splice(0);
    eventId = text.eventId;
    await systemRun(h.ambaron.db, (tx) =>
      tx.update(events).set({ status: "failed", attempts: 2 }).where(eq(events.id, eventId)),
    );
    const record = vi.spyOn(h.ambaron.outbox, "record");
    expect((await h.ambaron.runner.processEvent(eventId)).status).toBe("skipped");
    expect(record).not.toHaveBeenCalled();
    record.mockRestore();
    const row = await eventRow(h, eventId);
    expect(row?.status).toBe("processing");
    expect(row?.error).toBeNull();
    expect(await faultsAbout(eventId)).toEqual([]);
    expect(h.messaging.bodies(phone)).toEqual([]);
  });
});
