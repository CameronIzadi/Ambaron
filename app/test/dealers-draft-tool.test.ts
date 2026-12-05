// draft_reply in a dealer's run, through the app as wired (src/dealers/run-tools.ts): its fixed
// refusals, and code's check of the body with the slots and names read from stored rows. Storing a
// draft for the buyer's YES is not built yet, so a draft that passes is refused at that one step
// and nothing is stored or sent. Every buyer, dealer and car is invented; nothing reaches a network
// or a model.

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Script } from "../src/agent/models/scripted.js";
import type { Database } from "../src/db/client.js";
import { dealers, dealerThreads } from "../src/db/schema/pass.js";
import { actions, runSteps, runs, searches } from "../src/db/schema.js";
import { type Scope, systemRun } from "../src/db/scope.js";
import { DRAFT_REFUSALS } from "../src/dealers/draft.js";
import { openThread } from "../src/dealers/threads.js";
import { givePass } from "./dealer-run-fixtures.js";
import {
  freshDatabase,
  type Harness,
  harness,
  newPhone,
  setCard,
  type Turn,
  toolOutputs,
} from "./helpers.js";
import { addListing, unique } from "./quote-fixtures.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const PASS_VERDICTS = { spam: "pass", virus: "pass", spf: "pass", dkim: "pass", dmarc: "pass" };
const NOT_CLASSED = "record what this email is with record_dealer_reply first. Nothing was done.";
const NOT_BUILT =
  "a drafted reply cannot be stored for the buyer yet in this build. Nothing was stored or sent.";

/** A script that answers a dealer's run by a phrase of the dealer's email, on its first step. */
function byDealerEmail(turns: Record<string, () => ReturnType<typeof call>[]>): Script {
  return (request) => {
    const last = [...request.messages].reverse().find((message) => message.role === "user");
    const text = last && "content" in last ? String(last.content) : "";
    const key = Object.keys(turns).find((phrase) => text.includes(phrase));
    const turn: Turn | undefined = key
      ? (_request, outputs) => (outputs.length === 0 ? turns[key]?.() : undefined)
      : undefined;
    return { toolCalls: turn?.(request, toolOutputs(request)) ?? [] };
  };
}

interface Setup {
  h: Harness;
  scope: Scope;
  ourAddress: string;
  theirAddress: string;
}

/** A dealer and an open thread of the buyer's pass with it, about a stored car of the buyer's. */
async function openPassThread(scope: Scope, passId: string, name: string) {
  const theirAddress = `${unique("sales")}@${name.toLowerCase().replaceAll(" ", "-")}.example`;
  const [dealer] = await systemRun(database.db, (tx) =>
    tx
      .insert(dealers)
      .values({
        provider: "stand-in",
        providerRef: unique("dealer"),
        name,
        publishedAddress: theirAddress,
        addressKind: "role",
        addressVisible: true,
        addressMail: "accepts",
        addressMailCheckedAt: new Date(),
      })
      .returning({ id: dealers.id }),
  );
  const { listingId, searchId } = await addListing(database, scope.customerId, {
    dealerName: name,
  });
  await systemRun(database.db, (tx) =>
    tx.update(searches).set({ status: "active" }).where(eq(searches.id, searchId)),
  );
  const thread = await systemRun(database.db, async (tx) => {
    const opened = await openThread(tx, {
      customerId: scope.customerId,
      counterparty: "dealer",
      theirAddress,
      domain: "deals.example.org",
    });
    await tx
      .update(dealerThreads)
      .set({
        passId,
        listingId,
        dealerId: dealer?.id ?? null,
        wave: 1,
        reachedBy: "published_sales_address",
      })
      .where(eq(dealerThreads.id, opened.id));
    return opened;
  });
  return { ourAddress: thread.ourAddress, theirAddress };
}

/** A greeted buyer named on their card, with a live pass and threads with two dealers. */
async function setUp(turns: Record<string, () => ReturnType<typeof call>[]>): Promise<Setup> {
  const h = harness(database, {
    script: byDealerEmail(turns),
    settings: { DEALER_EMAIL: "stand-in" },
  });
  const phone = newPhone();
  await h.text(phone, "hi");
  const scope = await h.scopeFor(phone);
  await setCard(scope, { name: "Priya Ramaswamy" });
  const passId = await givePass(database, scope.customerId);
  // Another dealer of the same pass, whose name no draft may hold.
  await openPassThread(scope, passId, "Kendall Toyota Rival");
  const thread = await openPassThread(scope, passId, "Coral Springs Honda");
  return { h, scope, ...thread };
}

function deliver(s: Setup, text: string) {
  return s.h.ambaron.router.ingestExternal({
    type: "dealer.message",
    source: "stand-in",
    externalId: `email-${randomUUID()}`,
    to: s.ourAddress,
    from: s.theirAddress,
    subject: "Re: 2023 Honda CR-V EX-L",
    text,
    attachments: [],
    messageId: `<${randomUUID()}@coral-springs-honda.example>`,
    verdicts: PASS_VERDICTS,
  });
}

/** The outputs of the buyer's dealer runs' tool calls, in order. */
const outputsOf = (s: Setup) =>
  systemRun(database.db, async (tx) => {
    const steps = await tx
      .select({ content: runSteps.content })
      .from(runSteps)
      .innerJoin(runs, eq(runs.id, runSteps.runId))
      .where(
        and(
          eq(runSteps.customerId, s.scope.customerId),
          eq(runs.trust, "dealer"),
          eq(runSteps.kind, "tool_result"),
        ),
      )
      .orderBy(runSteps.step);
    return steps.map((row) => (row.content as { output?: Record<string, unknown> }).output);
  });

const emailActionsOf = (s: Setup) =>
  systemRun(database.db, (tx) =>
    tx
      .select()
      .from(actions)
      .where(and(eq(actions.customerId, s.scope.customerId), eq(actions.kind, "email.send"))),
  );

const refusal = (error: string) => ({ ok: false, error });

describe("draft_reply in a dealer's run", () => {
  it("refuses before the class, then each draft code's check refuses, and stores nothing", async () => {
    const draft = (body: string) => call("draft_reply", { body });
    const s = await setUp({
      "Does the car come": () => [
        draft("Thank you for your note. Is the protection package optional?"),
        call("record_dealer_reply", { kind: "needs_free_text" }),
        draft("Can you do it for thirty one? That is 31 thousand."),
        draft("   "),
        draft("Kendall Toyota Rival quoted less than you for this car."),
        draft("The buyer, Priya Ramaswamy, would like to know more."),
        draft("Thank you for the note about the {{color}} of this car."),
        draft("Thank you for your note about the {{car}}. Is the protection package optional?"),
        call("finish", { reason: "drafted" }),
      ],
    });
    await deliver(s, "Does the car come with the protection package, or is it optional for you?");
    const outputs = await outputsOf(s);
    expect(outputs.slice(0, 8)).toEqual([
      refusal(NOT_CLASSED),
      { ok: true, status: "recorded", class: "needs_free_text" },
      refusal(DRAFT_REFUSALS.number),
      refusal(DRAFT_REFUSALS.empty),
      refusal(DRAFT_REFUSALS.name),
      refusal(DRAFT_REFUSALS.name),
      refusal(`slot color: ${DRAFT_REFUSALS.unknown_slot}`),
      refusal(NOT_BUILT),
    ]);
    expect(s.h.ambaron.fakeDealerEmail?.sent ?? []).toEqual([]);
    expect(await emailActionsOf(s)).toEqual([]);
  });

  it("is never the answer to a question who Ambaron is", async () => {
    const s = await setUp({
      "who is this": () => [
        call("record_dealer_reply", { kind: "asked_about_ambaron" }),
        call("draft_reply", { body: "Thank you for asking about us and the buyer." }),
        call("finish", { reason: "done" }),
      ],
    });
    await deliver(s, "Sorry, who is this and who are you writing for?");
    const outputs = await outputsOf(s);
    expect(outputs[1]).toEqual(
      refusal(
        "an email of this class is answered by code's fixed reply or by none, never by a draft. Nothing was stored.",
      ),
    );
  });

  it("is the run's one reply: never after a fixed reply", async () => {
    const s = await setUp({
      "price in person": () => [
        call("record_dealer_reply", { kind: "visit_required" }),
        call("reply_to_dealer", { kind: "ask_again" }),
        call("draft_reply", { body: "Thank you. Could you put the price in writing instead?" }),
        call("finish", { reason: "done" }),
      ],
    });
    await deliver(s, "We only give a price in person. Come on down.");
    const outputs = await outputsOf(s);
    expect(outputs[1]).toMatchObject({ ok: true, status: "sent" });
    expect(outputs[2]).toEqual(
      refusal(
        "this run has already written to the dealer. One reply a run: nothing more was sent.",
      ),
    );
    expect(s.h.ambaron.fakeDealerEmail?.sent ?? []).toHaveLength(1);
  });
});
