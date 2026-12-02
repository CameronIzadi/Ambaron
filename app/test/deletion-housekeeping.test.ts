// A buyer's deletion carried on by housekeeping (docs/deletion.md, "Carrying on, the hour and the
// thirty days"): a job stopped after any step ends deleted with nothing done twice, the owner is
// told once of one that has not finished in time and it is still carried on, one buyer's waiting
// holds up no other's, and a finished deletion's row goes on its thirtieth day.

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ownerFaults } from "../src/db/schema/live.js";
import { billingAccounts } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { carryFailedLine, type WaitingStep } from "../src/deletion/deletions.js";
import { LAST_TEXT } from "../src/deletion/wording.js";
import {
  bindProviderCustomer,
  customerRow,
  deletionApp,
  deletionRow,
  deletionRows,
  deletionsOf,
  payments,
  textedBuyer,
} from "./deletion-fixtures.js";
import { freshDatabase, type Harness, type TestDatabase } from "./helpers.js";

let database: TestDatabase;
beforeEach(async () => {
  database = await freshDatabase();
});
afterEach(async () => {
  await database.close();
});

const faults = (h: Harness) =>
  systemRun(h.ambaron.db, (tx) =>
    tx
      .select({ fault: ownerFaults.fault, about: ownerFaults.about })
      .from(ownerFaults)
      .where(eq(ownerFaults.fault, "deletion_stuck")),
  );

class Crash extends Error {
  override readonly name = "Crash";
}

describe("a deletion stopped after a step", () => {
  for (const step of ["provider", "last_text", "rows"] as const satisfies readonly WaitingStep[]) {
    it(`after ${step}, is carried on by housekeeping to deleted, with one provider request and one text`, async () => {
      const h = deletionApp(database);
      const buyer = await textedBuyer(h);
      const cus = await bindProviderCustomer(h, buyer);
      const before = h.messaging.bodies(buyer.phone).length;
      let crashed = false;
      const crashing = deletionsOf(h, {
        afterStep: (done) => {
          if (done === step && !crashed) {
            crashed = true;
            throw new Crash("stopped here");
          }
        },
      });
      expect(["started", "deleted"]).toContain(
        (await crashing.deleteBuyer(buyer.customerId)).status,
      );
      const passes = [];
      for (let pass = 0; pass < 3; pass += 1) {
        passes.push(await h.ambaron.deletions.continueAll());
      }
      expect(await customerRow(h, buyer.customerId)).toBeUndefined();
      const [row] = await deletionRows(h);
      expect(row?.step).toBe("done");
      expect(payments(h).deletedAsked).toEqual([cus]);
      expect(h.messaging.bodies(buyer.phone).slice(before)).toEqual([LAST_TEXT]);
      // Nothing was left to carry on once the rows had gone.
      expect(passes.at(-1)?.carried).toBe(0);
    });
  }

  it("between recording the last text and sending it, sends it once when carried on", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const before = h.messaging.bodies(buyer.phone).length;
    const outbox = h.ambaron.outbox;
    const dispatch = outbox.dispatch.bind(outbox);
    let stopped = false;
    outbox.dispatch = (scope, actionId) => {
      if (!stopped) {
        stopped = true;
        return Promise.reject(new Crash("stopped before sending"));
      }
      return dispatch(scope, actionId);
    };
    expect(["started", "deleted"]).toContain(
      (await h.ambaron.deletions.deleteBuyer(buyer.customerId)).status,
    );
    expect(h.messaging.bodies(buyer.phone).slice(before)).toEqual([]);
    expect((await h.ambaron.deletions.continueAll()).finished).toBe(1);
    expect(h.messaging.bodies(buyer.phone).slice(before)).toEqual([LAST_TEXT]);
  });
});

describe("housekeeping's pass", () => {
  it("carries the oldest first, and one buyer's waiting holds up no other's", async () => {
    const h = deletionApp(database);
    const waiting = await textedBuyer(h);
    await bindProviderCustomer(h, waiting);
    const after = await textedBuyer(h);
    payments(h).failing = true;
    expect(await h.ambaron.deletions.deleteBuyer(waiting.customerId)).toMatchObject({
      waitingOn: "provider",
    });
    h.clock.advanceMinutes(1);
    // The second buyer's job stops after the door's first step, and is left to housekeeping.
    const stopping = deletionsOf(h, {
      afterStep: () => {
        throw new Crash("stopped here");
      },
    });
    expect(["started", "deleted"]).toContain((await stopping.deleteBuyer(after.customerId)).status);
    const pass = await h.ambaron.deletions.continueAll();
    expect(pass).toEqual({ carried: 2, finished: 1, stuck: 0, removed: 0 });
    expect(await customerRow(h, after.customerId)).toBeUndefined();
    expect(await customerRow(h, waiting.customerId)).toBeDefined();
  });

  it("carries on every unfinished deletion each pass: ten older ones waiting keep no eleventh behind them", async () => {
    const h = deletionApp(database);
    const fake = payments(h);
    const ids: string[] = [];
    const buyers = [];
    for (let at = 0; at < 11; at += 1) {
      const buyer = await textedBuyer(h);
      const cus = `cus_waiting${at}`;
      await systemRun(h.ambaron.db, (tx) =>
        tx.insert(billingAccounts).values({
          customerId: buyer.customerId,
          provider: fake.name,
          providerCustomerId: cus,
          status: "none",
        }),
      );
      fake.unknownCustomers.add(cus);
      expect(await h.ambaron.deletions.deleteBuyer(buyer.customerId)).toMatchObject({
        waitingOn: "provider",
      });
      ids.push(cus);
      buyers.push(buyer);
      h.clock.advanceMinutes(1);
    }
    // The newest one's provider customer is now gone.
    const last = ids.at(-1) ?? "";
    fake.unknownCustomers.delete(last);
    fake.deletedCustomers.add(last);
    const pass = await h.ambaron.deletions.continueAll();
    expect(pass).toMatchObject({ carried: 11, finished: 1 });
    expect(await customerRow(h, buyers.at(-1)?.customerId ?? "")).toBeUndefined();
    expect(await customerRow(h, buyers[0]?.customerId ?? "")).toBeDefined();
  });

  it("gives a sign of progress after each deletion it carries on, for the health check", async () => {
    const h = deletionApp(database);
    const [first, second] = [await textedBuyer(h), await textedBuyer(h)];
    for (const buyer of [first, second]) {
      await bindProviderCustomer(h, buyer);
    }
    payments(h).failing = true;
    await h.ambaron.deletions.deleteBuyer(first.customerId);
    await h.ambaron.deletions.deleteBuyer(second.customerId);
    let signs = 0;
    await deletionsOf(h, {
      onProgress: () => {
        signs += 1;
      },
    }).continueAll();
    expect(signs).toBe(2);
  });

  it("logs a deletion it could not carry on in fixed words with its id, and goes on to the next", async () => {
    const lines: string[] = [];
    const h = deletionApp(database);
    const [first, second] = [await textedBuyer(h), await textedBuyer(h)];
    // Both doors closed, and each job stopped after its first step.
    const stopOnce = () =>
      deletionsOf(h, {
        afterStep: () => {
          throw new Crash("stopped here");
        },
      });
    expect(["started", "deleted"]).toContain(
      (await stopOnce().deleteBuyer(first.customerId)).status,
    );
    const [broken] = await deletionRows(h);
    h.clock.advanceMinutes(1);
    expect(["started", "deleted"]).toContain(
      (await stopOnce().deleteBuyer(second.customerId)).status,
    );
    // The first one's job fails each time it is carried on; the second still finishes.
    const pass = await deletionsOf(h, {
      log: (line) => lines.push(line),
      afterStep: (_step, id) => {
        if (id === broken?.id) {
          throw new Crash("fails again");
        }
      },
    }).continueAll();
    expect(lines).toContain(carryFailedLine(broken?.id ?? "", new Crash("x")));
    expect(carryFailedLine(broken?.id ?? "", new Crash("x"))).toBe(
      `deletion ${broken?.id}: could not be carried on, and the next housekeeping carries it on (Crash)`,
    );
    expect(pass).toMatchObject({ carried: 1, finished: 1 });
    expect(await customerRow(h, second.customerId)).toBeUndefined();
    expect(await customerRow(h, first.customerId)).toBeDefined();
  });

  it("tells the owner once of a deletion not finished past the hour, in the step that marks it, and still carries it on", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const cus = await bindProviderCustomer(h, buyer);
    payments(h).failing = true;
    const answer = await h.ambaron.deletions.deleteBuyer(buyer.customerId);
    if (answer.status !== "started") {
      throw new Error("expected the deletion to wait");
    }
    expect(h.ambaron.config.DELETION_STUCK_MINUTES).toBe(60);
    h.clock.advanceMinutes(59);
    await h.ambaron.housekeeping();
    expect(await faults(h)).toEqual([]);
    expect((await deletionRow(h, answer.deletionId))?.stuckAt).toBeNull();
    h.clock.advanceMinutes(2);
    const markedAt = h.clock.now();
    const pass = await h.ambaron.housekeeping();
    expect(pass.deletions.stuck).toBe(1);
    expect(await faults(h)).toEqual([{ fault: "deletion_stuck", about: answer.deletionId }]);
    expect((await deletionRow(h, answer.deletionId))?.stuckAt).toEqual(markedAt);
    for (let more = 0; more < 5; more += 1) {
      h.clock.advanceMinutes(1);
      await h.ambaron.deletions.continueAll();
    }
    expect(await faults(h)).toHaveLength(1);
    expect((await deletionRow(h, answer.deletionId))?.stuckAt).toEqual(markedAt);
    // The provider answers again: the job finishes, and the fault stays as it was stored.
    payments(h).failing = false;
    h.clock.advanceMinutes(1);
    expect((await h.ambaron.deletions.continueAll()).finished).toBe(1);
    expect(payments(h).deletedCustomers.has(cus)).toBe(true);
    expect(await customerRow(h, buyer.customerId)).toBeUndefined();
    expect(await faults(h)).toHaveLength(1);
  });

  it("deletes a finished deletion's row, with its hash, on the thirtieth day and not the twenty-ninth", async () => {
    const h = deletionApp(database);
    const buyer = await textedBuyer(h);
    const answer = await h.ambaron.deletions.deleteBuyer(buyer.customerId);
    expect(answer).toMatchObject({ status: "deleted" });
    const [row] = await deletionRows(h);
    expect(row?.phoneHash).toMatch(/^[0-9a-f]{64}$/);
    h.clock.advanceMinutes(29 * 24 * 60);
    expect((await h.ambaron.deletions.continueAll()).removed).toBe(0);
    expect(await deletionRows(h)).toHaveLength(1);
    h.clock.advanceMinutes(24 * 60 - 1);
    expect((await h.ambaron.deletions.continueAll()).removed).toBe(0);
    h.clock.advanceMinutes(1);
    expect((await h.ambaron.deletions.continueAll()).removed).toBe(1);
    expect(await deletionRows(h)).toEqual([]);
  });
});
