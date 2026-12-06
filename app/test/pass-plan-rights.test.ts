// What a migrated database holds asking dealers to (docs/pass.md, "Asking dealers";
// docs/dealers.md): the plan of first emails and its dealers, the action that releases a plan, a
// car's stock number, a dealer who asks who Ambaron is, and the second wave's news. Each rule is
// held by the database for every writer; the run role reads a buyer's own rows and writes none.

import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/db/client.js";
import {
  dealerEmails,
  dealerNews,
  dealerThreads,
  PASS_PLAN_REASONS,
  passes,
  passPlanDealers,
  passPlans,
} from "../src/db/schema/pass.js";
import {
  type ActionStatus,
  actions,
  approvals,
  customers,
  events,
  listings,
  searches,
} from "../src/db/schema.js";
import { customerScope, type Scope, systemRun } from "../src/db/scope.js";
import { ensureDealer } from "../src/dealers/directory.js";
import { OPEN_THREAD_REFUSED, planReasonOf } from "../src/dealers/open-thread.js";
import { openThread } from "../src/dealers/threads.js";
import { freshDatabase, refusal } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

let counter = 0;
const unique = (prefix: string) => {
  counter += 1;
  return `${prefix}${counter}`;
};

const owner = <T>(work: Parameters<typeof systemRun<T>>[1]) => systemRun(database.db, work);

async function newScope(): Promise<Scope> {
  const [customer] = await owner((tx) =>
    tx.insert(customers).values({}).returning({ id: customers.id }),
  );
  return customerScope(database.db, customer?.id ?? "");
}

async function livePass(scope: Scope): Promise<string> {
  const [row] = await owner((tx) =>
    tx
      .insert(passes)
      .values({
        customerId: scope.customerId,
        provider: "stand-in",
        providerSessionId: unique("cs_plan"),
        offeredAt: new Date(),
        status: "live",
        boughtAt: sql`now()`,
        startsAt: sql`now()`,
        endsAt: sql`now() + interval '1 day'`,
        amountPaidCents: 0,
      })
      .returning({ id: passes.id }),
  );
  return row?.id ?? "";
}

/** An ended pass of the buyer's: a buyer has at most one live pass. */
async function endedPass(scope: Scope): Promise<string> {
  const [row] = await owner((tx) =>
    tx
      .insert(passes)
      .values({
        customerId: scope.customerId,
        provider: "stand-in",
        providerSessionId: unique("cs_ended"),
        offeredAt: new Date(),
        status: "ended",
        endReason: "checkout_expired",
        endedAt: new Date(),
      })
      .returning({ id: passes.id }),
  );
  return row?.id ?? "";
}

async function newSearch(scope: Scope): Promise<string> {
  const [row] = await owner((tx) =>
    tx
      .insert(searches)
      .values({ customerId: scope.customerId, makes: ["Honda"], postalCode: "33139" })
      .returning({ id: searches.id }),
  );
  return row?.id ?? "";
}

async function newCar(scope: Scope, searchId: string, stockNumber: string | null = "H12345") {
  const [row] = await owner((tx) =>
    tx
      .insert(listings)
      .values({
        customerId: scope.customerId,
        searchId,
        provider: "stand-in",
        providerRef: unique("ref"),
        vin: unique("1HGRS4H79PA0"),
        year: 2023,
        make: "Honda",
        model: "CR-V",
        stockNumber,
        expiresAt: new Date(Date.now() + 7 * 86_400_000),
      })
      .returning({ id: listings.id }),
  );
  return row?.id ?? "";
}

async function newDealer(): Promise<string> {
  const ref = unique("plan-dealer-");
  const dealer = await ensureDealer(database.db, {
    provider: "stand-in",
    providerRef: ref,
    name: `${ref} Motors`,
    website: `https://${ref}.example/`,
  });
  return dealer.id;
}

/** The plan's outreach.start action, as the owner records one, naming the plan and the pass. */
async function planAction(
  scope: Scope,
  passId: string,
  planId: string,
  status: ActionStatus = "awaiting_approval",
): Promise<string> {
  const [row] = await owner((tx) =>
    tx
      .insert(actions)
      .values({
        customerId: scope.customerId,
        kind: "outreach.start",
        idempotencyKey: unique("plan-key"),
        payload: { passId, planId, dealers: [] },
        status,
        policyReason: "waits for the buyer's tap",
      })
      .returning({ id: actions.id }),
  );
  return row?.id ?? "";
}

/** A link of an action, as Approvals.create stores one: used at `usedAt` when given. */
async function link(scope: Scope, actionId: string, usedAt: Date | null = null): Promise<string> {
  const [row] = await owner((tx) =>
    tx
      .insert(approvals)
      .values({
        customerId: scope.customerId,
        actionId,
        tokenHash: unique("token-hash-"),
        actionDigest: "digest",
        summary: { title: "t", lines: [] },
        expiresAt: new Date(Date.now() + 3_600_000),
        usedAt,
      })
      .returning({ id: approvals.id }),
  );
  return row?.id ?? "";
}

/** The buyer's tap, as Approvals.redeem makes it in their scope: the link used, then the action. */
async function tap(scope: Scope, actionId: string): Promise<void> {
  const linkId = await link(scope, actionId);
  await scope.run(async (tx) => {
    await tx.update(approvals).set({ usedAt: new Date() }).where(eq(approvals.id, linkId));
    await tx.update(actions).set({ status: "approved" }).where(eq(actions.id, actionId));
  });
}

/** A plan made as the owner makes one: its action first, then the plan that action names. */
async function newPlan(scope: Scope, passId: string, searchId: string | null = null) {
  const id = randomUUID();
  const actionId = await planAction(scope, passId, id);
  await owner((tx) =>
    tx.insert(passPlans).values({ id, customerId: scope.customerId, passId, actionId, searchId }),
  );
  return { id, actionId };
}

async function planRow(
  scope: Scope,
  plan: { id: string },
  passId: string,
  over: Partial<typeof passPlanDealers.$inferInsert> = {},
) {
  const [row] = await owner((tx) =>
    tx
      .insert(passPlanDealers)
      .values({
        customerId: scope.customerId,
        planId: plan.id,
        passId,
        dealerId: over.dealerId ?? "",
        wave: 1,
        position: 1,
        ...over,
      })
      .returning(),
  );
  if (!row) {
    throw new Error("the row was not stored");
  }
  return row;
}

const setPlan = (id: string, values: Partial<typeof passPlans.$inferInsert>) =>
  owner((tx) => tx.update(passPlans).set(values).where(eq(passPlans.id, id)));

const setRow = (id: string, values: Partial<typeof passPlanDealers.$inferInsert>) =>
  owner((tx) => tx.update(passPlanDealers).set(values).where(eq(passPlanDealers.id, id)));

async function thread(scope: Scope, passId: string, dealerId: string, wave: 1 | 2 = 1) {
  return owner((tx) =>
    openThread(tx, {
      customerId: scope.customerId,
      counterparty: "dealer",
      theirAddress: `sales@${unique("store")}.example`,
      domain: "deals.example.org",
      about: { passId, listingId: null, dealerId, wave, reachedBy: "published_sales_address" },
    }),
  );
}

async function firstEmail(
  scope: Scope,
  threadId: string,
  planDealerId: string,
  codeKind = "first",
) {
  const [row] = await owner((tx) =>
    tx
      .insert(actions)
      .values({
        customerId: scope.customerId,
        kind: "email.send",
        idempotencyKey: unique("first-email"),
        payload: { threadId, subject: "s", text: "t", codeKind, planDealerId },
        status: "approved",
        policyReason: "for a test",
      })
      .returning({ id: actions.id }),
  );
  return row?.id ?? "";
}

describe("the plan's tables, as the run role sees them", () => {
  it("lets a run read its buyer's own plan and dealers and write none", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    const plan = await newPlan(scope, passId);
    const row = await planRow(scope, plan, passId, { dealerId: await newDealer() });
    expect((await scope.run((tx) => tx.select().from(passPlans))).map((one) => one.id)).toEqual([
      plan.id,
    ]);
    expect(
      (await scope.run((tx) => tx.select().from(passPlanDealers))).map((one) => one.id),
    ).toEqual([row.id]);
    // Another buyer sees none of it.
    const other = await newScope();
    expect(await other.run((tx) => tx.select().from(passPlans))).toEqual([]);
    expect(await other.run((tx) => tx.select().from(passPlanDealers))).toEqual([]);
    for (const attempt of [
      () => scope.run((tx) => tx.update(passPlans).set({ state: "void", endedAt: new Date() })),
      () => scope.run((tx) => tx.delete(passPlans)),
      () =>
        scope.run((tx) =>
          tx.insert(passPlans).values({
            customerId: scope.customerId,
            passId,
            actionId: plan.actionId,
          }),
        ),
      () => scope.run((tx) => tx.update(passPlanDealers).set({ position: 2 })),
      () => scope.run((tx) => tx.delete(passPlanDealers)),
    ]) {
      expect(await refusal(attempt())).toContain("permission denied");
    }
  });

  it("hangs both tables off the buyer's customers row with ON DELETE CASCADE", async () => {
    const result = await owner((tx) =>
      tx.execute(sql`
        select c.conrelid::regclass::text as tab, c.confdeltype as on_delete
          from pg_constraint c
         where c.contype = 'f' and c.confrelid = 'customers'::regclass
           and c.conrelid in ('pass_plans'::regclass, 'pass_plan_dealers'::regclass)
         order by 1`),
    );
    const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as {
      tab: string;
      on_delete: string;
    }[];
    expect(rows).toEqual([
      { tab: "pass_plan_dealers", on_delete: "c" },
      { tab: "pass_plans", on_delete: "c" },
    ]);
  });
});

describe("the action that releases a plan", () => {
  it("is recorded by the owner alone, and moved by anyone else only forward with its payload kept", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    expect(
      await refusal(
        scope.run((tx) =>
          tx.insert(actions).values({
            customerId: scope.customerId,
            kind: "outreach.start",
            idempotencyKey: unique("run-plan"),
            payload: { passId, planId: randomUUID(), dealers: [] },
            status: "approved",
            policyReason: "a run's own word",
          }),
        ),
      ),
    ).toContain("only the owner records a plan of first emails");
    const actionId = await planAction(scope, passId, randomUUID());
    const move = (set: Partial<typeof actions.$inferInsert>) =>
      scope.run((tx) => tx.update(actions).set(set).where(eq(actions.id, actionId)));
    // The run role has no right on a payload at all, and the trigger holds every role but the
    // owner to it besides.
    expect(await refusal(move({ payload: { passId, planId: randomUUID(), dealers: [] } }))).toMatch(
      /permission denied|a plan of first emails keeps its kind, key and payload/,
    );
    expect(await refusal(move({ status: "sending" }))).toContain(
      "a plan of first emails moves only forward",
    );
    // Approved only by the tap: the link used, then the action moved, in one transaction, as
    // Approvals.redeem does it in the buyer's scope.
    await tap(scope, actionId);
    await move({ status: "sending" });
    await move({ status: "sent" });
    expect(await refusal(move({ status: "approved" }))).toContain(
      "a finished plan of first emails is not changed",
    );
  });

  it("is approved by no role but the owner without a used link of its own", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    const actionId = await planAction(scope, passId, randomUUID());
    const approve = () =>
      scope.run((tx) =>
        tx.update(actions).set({ status: "approved" }).where(eq(actions.id, actionId)),
      );
    const refused = "a plan of first emails is approved only by a used link of its own";
    // No link at all.
    expect(await refusal(approve())).toContain(refused);
    // A link that was never used.
    const unused = await link(scope, actionId);
    expect(await refusal(approve())).toContain(refused);
    // A used link of another action of the buyer's does not count.
    const other = await planAction(scope, passId, randomUUID());
    await link(scope, other, new Date());
    expect(await refusal(approve())).toContain(refused);
    // The tap's own path: the link used, then the action approved, in one transaction.
    await scope.run(async (tx) => {
      await tx.update(approvals).set({ usedAt: new Date() }).where(eq(approvals.id, unused));
      await tx.update(actions).set({ status: "approved" }).where(eq(actions.id, actionId));
    });
    const [row] = await owner((tx) =>
      tx.select({ status: actions.status }).from(actions).where(eq(actions.id, actionId)),
    );
    expect(row?.status).toBe("approved");
  });
});

describe("code's own email to a dealer", () => {
  it("is recorded by the owner alone, and no other role gives an email a codeKind", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    const dealerId = await newDealer();
    const threadRow = await thread(scope, passId, dealerId);
    for (const codeKind of ["first", "follow_up", "closing"]) {
      expect(
        await refusal(
          scope.run((tx) =>
            tx.insert(actions).values({
              customerId: scope.customerId,
              kind: "email.send",
              idempotencyKey: unique("run-code-email"),
              payload: { threadId: threadRow.id, subject: "s", text: "t", codeKind },
              status: "approved",
              policyReason: "a run's own word",
            }),
          ),
        ),
      ).toContain("only the owner records code's own email to a dealer");
    }
    // A run's reply, with no codeKind, is the run role's to record, and it cannot be given one.
    const [reply] = await scope.run((tx) =>
      tx
        .insert(actions)
        .values({
          customerId: scope.customerId,
          kind: "email.send",
          idempotencyKey: unique("run-reply"),
          payload: { threadId: threadRow.id, subject: "s", text: "t" },
          status: "approved",
          policyReason: "a run's reply",
        })
        .returning({ id: actions.id }),
    );
    expect(
      await refusal(
        scope.run((tx) =>
          tx
            .update(actions)
            .set({
              payload: { threadId: threadRow.id, subject: "s", text: "t", codeKind: "closing" },
            })
            .where(eq(actions.id, reply?.id ?? "")),
        ),
      ),
    ).toMatch(/permission denied|only the owner records code's own email to a dealer/);
    // The owner records one; the run role may still move it forward, as the outbox's claim does.
    const codeEmail = await firstEmail(scope, threadRow.id, randomUUID(), "closing");
    await scope.run((tx) =>
      tx.update(actions).set({ status: "sending" }).where(eq(actions.id, codeEmail)),
    );
  });
});

describe("a plan", () => {
  it("is made waiting, about its own outreach.start action that names it and its pass", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    const otherPass = await livePass(await newScope());
    const insert = (values: Partial<typeof passPlans.$inferInsert> & { actionId: string }) =>
      owner((tx) =>
        tx.insert(passPlans).values({ customerId: scope.customerId, passId, ...values }),
      );
    // An action that names another plan, or is no plan's action, makes no plan.
    const elsewhere = await planAction(scope, passId, randomUUID());
    expect(await refusal(insert({ actionId: elsewhere }))).toContain(
      "a plan is released by its own outreach.start action",
    );
    const id = randomUUID();
    const action = await planAction(scope, passId, id);
    expect(await refusal(insert({ id, actionId: action, state: "released" }))).toContain(
      "a plan is made waiting",
    );
    // Another buyer's pass is never this buyer's plan's pass.
    expect(await refusal(insert({ id, actionId: action, passId: otherPass }))).toMatch(
      /pass_plans_pass_same_customer|a plan is released by its own/,
    );
    await insert({ id, actionId: action });
  });

  it("is one in force for a pass, and moves only forward with the times of its state", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    const plan = await newPlan(scope, passId);
    expect(await refusal(newPlan(scope, passId))).toContain("pass_plans_one_in_force");
    // The times go with the state.
    expect(await refusal(setPlan(plan.id, { state: "released" }))).toContain("pass_plans_check");
    expect(await refusal(setPlan(plan.id, { releasedAt: new Date() }))).toContain(
      "a plan's times change only with its state",
    );
    await setPlan(plan.id, { state: "released", releasedAt: new Date() });
    expect(await refusal(setPlan(plan.id, { state: "waiting", releasedAt: null }))).toContain(
      "a plan moves only forward",
    );
    expect(await refusal(setPlan(plan.id, { state: "replaced", endedAt: new Date() }))).toMatch(
      /pass_plans_check|a plan moves only forward/,
    );
    await setPlan(plan.id, { state: "void", endedAt: new Date() });
    expect(await refusal(setPlan(plan.id, { state: "released", endedAt: null }))).toContain(
      "a plan moves only forward",
    );
    // Once it is void, a new plan may be made for the pass.
    const next = await newPlan(scope, passId);
    await setPlan(next.id, { state: "replaced", endedAt: new Date() });
    expect(await refusal(setPlan(next.id, { state: "void" }))).toContain(
      "a plan moves only forward",
    );
  });

  it("keeps what it is about, and loses only its search's link when the search goes", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    const searchId = await newSearch(scope);
    const plan = await newPlan(scope, passId, searchId);
    for (const change of [
      { passId: await livePass(await newScope()) },
      { actionId: await planAction(scope, passId, plan.id) },
      { madeAt: new Date(0) },
      { searchId: await newSearch(scope) },
    ]) {
      expect(await refusal(setPlan(plan.id, change)), Object.keys(change)[0]).toMatch(
        /a plan keeps what it is about|same_customer/,
      );
    }
    await owner((tx) => tx.delete(searches).where(eq(searches.id, searchId)));
    const [kept] = await owner((tx) =>
      tx.select().from(passPlans).where(eq(passPlans.id, plan.id)),
    );
    expect(kept).toMatchObject({ searchId: null, state: "waiting" });
  });
});

describe("a dealer of a plan", () => {
  it("is added planned, once, to a waiting plan of its own pass, in wave 1 or 2 from position 1", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    const plan = await newPlan(scope, passId);
    const dealerId = await newDealer();
    await planRow(scope, plan, passId, { dealerId });
    for (const [over, words] of [
      [{ dealerId }, "pass_plan_dealers_plan_dealer"],
      [{ dealerId: await newDealer(), position: 1 }, "pass_plan_dealers_plan_position"],
      [{ dealerId: await newDealer(), position: 2, wave: 3 }, "pass_plan_dealers_check"],
      [{ dealerId: await newDealer(), position: 0 }, "pass_plan_dealers_check"],
      [
        { dealerId: await newDealer(), position: 3, state: "asked" as const },
        "a dealer of a plan is added planned",
      ],
      [
        { dealerId: await newDealer(), position: 4, passId: await endedPass(scope) },
        "pass_plan_dealers_plan_same_customer",
      ],
    ] as const) {
      expect(await refusal(planRow(scope, plan, over.passId ?? passId, over)), words).toContain(
        words,
      );
    }
    await setPlan(plan.id, { state: "released", releasedAt: new Date() });
    expect(
      await refusal(planRow(scope, plan, passId, { dealerId: await newDealer(), position: 5 })),
    ).toContain("a dealer is added only to a plan waiting");
  });

  it("is asked only under a released plan, in its own pass's and dealer's thread, by code's first email for it", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    const plan = await newPlan(scope, passId);
    const dealerId = await newDealer();
    const row = await planRow(scope, plan, passId, { dealerId });
    const mine = await thread(scope, passId, dealerId);
    const ask = (threadId: string, actionId: string) =>
      setRow(row.id, {
        state: "asked",
        threadId,
        firstEmailActionId: actionId,
        decidedAt: new Date(),
      });
    const email = await firstEmail(scope, mine.id, row.id);
    expect(await refusal(ask(mine.id, email))).toContain(
      "a dealer is asked only under a released plan",
    );
    await setPlan(plan.id, { state: "released", releasedAt: new Date() });
    // Another dealer's thread, a reply that is not code's first email, and a first email of
    // another row are each refused.
    const elsewhere = await thread(scope, passId, await newDealer());
    expect(
      await refusal(ask(elsewhere.id, await firstEmail(scope, elsewhere.id, row.id))),
    ).toContain("a dealer is asked in a thread of its own pass and dealer");
    expect(
      await refusal(ask(mine.id, await firstEmail(scope, mine.id, row.id, "follow_up"))),
    ).toContain("a dealer is asked by code's first email for its own row and thread");
    expect(await refusal(ask(mine.id, await firstEmail(scope, mine.id, randomUUID())))).toContain(
      "a dealer is asked by code's first email for its own row and thread",
    );
    expect(
      await refusal(setRow(row.id, { state: "asked", threadId: mine.id, decidedAt: new Date() })),
    ).toMatch(/pass_plan_dealers_check|code's first email for its own row and thread/);
    await ask(mine.id, email);
    // Once decided it is not changed.
    expect(
      await refusal(
        setRow(row.id, { state: "not_asked", reason: "pass_ended", firstEmailActionId: null }),
      ),
    ).toContain("a dealer of a plan, once decided, is not changed");
  });

  it("is not asked only with one of the fixed reasons, and then stays so", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    const plan = await newPlan(scope, passId);
    const row = await planRow(scope, plan, passId, { dealerId: await newDealer() });
    expect(await refusal(setRow(row.id, { state: "not_asked", decidedAt: new Date() }))).toContain(
      "pass_plan_dealers_check",
    );
    expect(
      await refusal(
        setRow(row.id, {
          state: "not_asked",
          reason: "dealer_was_rude" as "car_gone",
          decidedAt: new Date(),
        }),
      ),
    ).toContain("pass_plan_dealers_check");
    expect(await refusal(setRow(row.id, { reason: "car_gone" }))).toContain(
      "pass_plan_dealers_check",
    );
    await setRow(row.id, { state: "not_asked", reason: "plan_replaced", decidedAt: new Date() });
    expect(
      await refusal(setRow(row.id, { state: "planned", reason: null, decidedAt: null })),
    ).toContain("a dealer of a plan, once decided, is not changed");
  });

  it("keeps what it is about, and loses only its car's link when the car's row is swept", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    const plan = await newPlan(scope, passId);
    const listingId = await newCar(scope, await newSearch(scope));
    const row = await planRow(scope, plan, passId, { dealerId: await newDealer(), listingId });
    for (const change of [
      { dealerId: await newDealer() },
      { wave: 2 },
      { position: 7 },
      { listingId: await newCar(scope, await newSearch(scope)) },
    ]) {
      expect(await refusal(setRow(row.id, change)), Object.keys(change)[0]).toContain(
        "a dealer of a plan keeps what it is about",
      );
    }
    await owner((tx) => tx.delete(listings).where(eq(listings.id, listingId)));
    const [kept] = await owner((tx) =>
      tx.select().from(passPlanDealers).where(eq(passPlanDealers.id, row.id)),
    );
    expect(kept).toMatchObject({ listingId: null, state: "planned" });
  });
});

describe("a car's stock number", () => {
  it("is 1 to 40 letters, digits and dashes, or none, whoever stores it", async () => {
    const scope = await newScope();
    const searchId = await newSearch(scope);
    for (const kept of ["H12345", "A-1", "x".repeat(40), null]) {
      await newCar(scope, searchId, kept);
    }
    for (const bad of ["", "H 12345", "H12345\n", "x".repeat(41), "H12345;", "<b>"]) {
      expect(await refusal(newCar(scope, searchId, bad)), JSON.stringify(bad)).toContain(
        "listings_stock_number_check",
      );
    }
    // A run that stores its search's first results may store one too, in the same form.
    expect(
      await refusal(
        scope.run((tx) =>
          tx.insert(listings).values({
            customerId: scope.customerId,
            searchId,
            provider: "stand-in",
            providerRef: unique("ref"),
            vin: unique("RUNVIN"),
            year: 2023,
            make: "Honda",
            model: "CR-V",
            stockNumber: "H 1",
            expiresAt: new Date(Date.now() + 86_400_000),
          }),
        ),
      ),
    ).toContain("listings_stock_number_check");
  });
});

describe("a dealer who asks who Ambaron is, and the second wave's news", () => {
  it("takes asked_about_ambaron as a thread's reply and an inbound email's class", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    const mine = await thread(scope, passId, await newDealer());
    await owner((tx) =>
      tx
        .update(dealerThreads)
        .set({ reply: "asked_about_ambaron" })
        .where(eq(dealerThreads.id, mine.id)),
    );
    const [event] = await owner((tx) =>
      tx
        .insert(events)
        .values({
          customerId: scope.customerId,
          type: "dealer.message",
          source: "test",
          dedupeKey: unique("dealer-mail"),
          trust: "dealer",
          payload: {},
        })
        .returning({ id: events.id }),
    );
    const [email] = await owner((tx) =>
      tx
        .insert(dealerEmails)
        .values({
          eventId: event?.id ?? "",
          customerId: scope.customerId,
          threadId: mine.id,
          direction: "in",
          fromAddress: mine.theirAddress,
          toAddress: mine.ourAddress,
          subject: "Who is this?",
          text: "Who are you?",
          verdicts: { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "pass" },
          senderMatches: true,
          afterClose: false,
          replyClass: "asked_about_ambaron",
        })
        .returning({ id: dealerEmails.id }),
    );
    expect(email?.id).toBeDefined();
  });

  it("records the second wave's news about a thread of the second wave and no email, once for that thread", async () => {
    const scope = await newScope();
    const passId = await livePass(scope);
    const first = await thread(scope, passId, await newDealer(), 1);
    const second = await thread(scope, passId, await newDealer(), 2);
    const news = (threadId: string, kind: "second_wave" | "car_gone" = "second_wave") =>
      owner((tx) =>
        tx
          .insert(dealerNews)
          .values({ customerId: scope.customerId, threadId, emailId: null, kind }),
      );
    expect(await refusal(news(first.id))).toContain(
      "the second wave's news is about a thread of the second wave",
    );
    // Every other kind is still about an inbound email.
    expect(await refusal(news(second.id, "car_gone"))).toMatch(
      /dealer_news_values_check|news is about an inbound email of its own thread/,
    );
    await news(second.id);
    expect(await refusal(news(second.id))).toContain("dealer_news_second_wave_thread");
    // The run role reads it and writes none.
    expect((await scope.run((tx) => tx.select().from(dealerNews))).map((row) => row.kind)).toEqual([
      "second_wave",
    ]);
  });
});

describe("the reason a plan's dealer is not asked", () => {
  it("is a code of its own for each refusal of openDealerThread but the closed second wave and the lock", () => {
    const codes = Object.values(OPEN_THREAD_REFUSED).map((refusal) => planReasonOf(refusal));
    // Neither ends a plan's row: the second wave may open later, and the lock may be lifted once
    // (docs/pass.md, "The accepted-quote lock": the row is left planned).
    expect(planReasonOf(OPEN_THREAD_REFUSED.secondWaveClosed)).toBeUndefined();
    expect(planReasonOf(OPEN_THREAD_REFUSED.accepted)).toBeUndefined();
    const given = codes.filter((code) => code !== undefined);
    expect(given.length).toBe(Object.keys(OPEN_THREAD_REFUSED).length - 2);
    expect(new Set(given).size).toBe(given.length);
    for (const code of given) {
      expect(PASS_PLAN_REASONS).toContain(code);
    }
  });
});
