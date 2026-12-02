// The outbox's seam for a plan of first emails (docs/pass.md, "Asking dealers"): an approved
// outreach.start action sends nothing; the outbox asks the injected releasePlan to release its
// plan and settles the action by what it answered. With nothing injected, every one fails in fixed
// words, so none is ever taken for sent without a release. No text goes to the buyer either way.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  OUTREACH_NOT_RELEASED,
  Outbox,
  type OutboxDeps,
  type PlanRelease,
} from "../src/actions/outbox.js";
import type { Database } from "../src/db/client.js";
import { passes } from "../src/db/schema/pass.js";
import { actions } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { freshDatabase, type Harness, harness, newPhone } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

async function setUp(releasePlan?: OutboxDeps["releasePlan"]) {
  const h = harness(database);
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  const deps = (h.ambaron.outbox as unknown as { deps: OutboxDeps }).deps;
  const outbox = new Outbox({ ...deps, releasePlan });
  const textsBefore = h.messaging.bodies().length;
  return { h, scope, outbox, textsBefore };
}

/** An approved plan of first emails, as the owner records one and the buyer's tap approves it. */
async function approvedPlan(h: Harness, scope: Scope, payload?: Record<string, unknown>) {
  const [pass] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(passes)
      .values({
        customerId: scope.customerId,
        provider: "stand-in",
        providerSessionId: `cs_release_${randomUUID()}`,
        offeredAt: new Date(),
        status: "live",
        boughtAt: sql`now()`,
        startsAt: sql`now()`,
        endsAt: sql`now() + interval '1 day'`,
        amountPaidCents: 0,
      })
      .returning({ id: passes.id }),
  );
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx
      .insert(actions)
      .values({
        customerId: scope.customerId,
        kind: "outreach.start",
        idempotencyKey: `plan-${randomUUID()}`,
        payload: payload ?? {
          passId: pass?.id,
          planId: randomUUID(),
          dealers: [
            {
              planDealerId: randomUUID(),
              dealerId: randomUUID(),
              listingId: randomUUID(),
              wave: 1,
              subject: "Out-the-door price request: 2023 Honda CR-V EX-L, stock H12345",
              text: "Hello,\n\nCould you send an itemized out-the-door price?\n",
            },
          ],
        },
        status: "approved",
        createdAt: h.clock.now(),
        updatedAt: h.clock.now(),
        policyReason: "the buyer tapped the link",
      })
      .returning(),
  );
  if (!row) {
    throw new Error("the plan's action was not stored");
  }
  return row;
}

async function statusOf(h: Harness, id: string) {
  const [row] = await systemRun(h.ambaron.db, (tx) =>
    tx.select().from(actions).where(eq(actions.id, id)),
  );
  return row;
}

describe("an approved plan of first emails, sent by the outbox", () => {
  it("fails in fixed words, releasing nothing, when nothing can release a plan", async () => {
    const s = await setUp(undefined);
    const action = await approvedPlan(s.h, s.scope);
    expect(await s.outbox.dispatch(s.scope, action.id)).toEqual({
      status: "failed",
      error: OUTREACH_NOT_RELEASED,
    });
    expect(OUTREACH_NOT_RELEASED).toBe("the plan could not be released");
    expect(await statusOf(s.h, action.id)).toMatchObject({ status: "failed" });
    expect(s.h.messaging.bodies().length).toBe(s.textsBefore);
  });

  it("releases its plan once and is settled as sent, with no text to the buyer", async () => {
    const releasePlan = vi.fn(async (): Promise<PlanRelease> => ({ status: "released" }));
    const s = await setUp(releasePlan);
    const action = await approvedPlan(s.h, s.scope);
    expect(await s.outbox.dispatch(s.scope, action.id)).toMatchObject({ status: "sent" });
    expect(releasePlan).toHaveBeenCalledTimes(1);
    expect(releasePlan).toHaveBeenCalledWith(action.id);
    // Sent once: a second dispatch finds nothing approved and asks for no second release.
    await s.outbox.dispatch(s.scope, action.id);
    expect(releasePlan).toHaveBeenCalledTimes(1);
    expect(await statusOf(s.h, action.id)).toMatchObject({ status: "sent" });
    expect(s.h.messaging.bodies().length).toBe(s.textsBefore);
  });

  it("is released however long it waited after the tap: the six hours do not apply to it", async () => {
    const releasePlan = vi.fn(async (): Promise<PlanRelease> => ({ status: "released" }));
    const s = await setUp(releasePlan);
    const action = await approvedPlan(s.h, s.scope);
    // The server was down for seven hours after the buyer's tap.
    s.h.clock.advanceMinutes(7 * 60);
    expect(await s.outbox.dispatch(s.scope, action.id)).toMatchObject({ status: "sent" });
    expect(releasePlan).toHaveBeenCalledWith(action.id);
    expect(await statusOf(s.h, action.id)).toMatchObject({ status: "sent" });
    expect(s.h.messaging.bodies().length).toBe(s.textsBefore);
  });

  it("fails in the release's own fixed words when the release was refused", async () => {
    const reason = "the Buying Pass is no longer live, so the plan was not released";
    const s = await setUp(async () => ({ status: "refused", reason }));
    const action = await approvedPlan(s.h, s.scope);
    expect(await s.outbox.dispatch(s.scope, action.id)).toEqual({
      status: "failed",
      error: reason,
    });
    expect(s.h.messaging.bodies().length).toBe(s.textsBefore);
  });

  it("is unknown, and never released again by the outbox, when the release threw", async () => {
    const releasePlan = vi.fn(async (): Promise<PlanRelease> => {
      throw new Error("the connection was lost");
    });
    const s = await setUp(releasePlan);
    const action = await approvedPlan(s.h, s.scope);
    expect(await s.outbox.dispatch(s.scope, action.id)).toMatchObject({ status: "unknown" });
    await s.outbox.dispatch(s.scope, action.id);
    expect(releasePlan).toHaveBeenCalledTimes(1);
    expect(s.h.messaging.bodies().length).toBe(s.textsBefore);
  });

  it("fails before any release when its payload is not a plan's strict shape", async () => {
    const releasePlan = vi.fn(async (): Promise<PlanRelease> => ({ status: "released" }));
    const s = await setUp(releasePlan);
    const action = await approvedPlan(s.h, s.scope, {
      passId: randomUUID(),
      planId: randomUUID(),
      dealers: [],
    });
    expect(await s.outbox.dispatch(s.scope, action.id)).toMatchObject({ status: "failed" });
    expect(releasePlan).not.toHaveBeenCalled();
  });
});
