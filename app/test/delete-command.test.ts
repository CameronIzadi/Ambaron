// "delete my data" and "delete my account", texted (docs/account.md, rule 3 and "Delete my data"):
// code answers the whole message with its fixed text and a sealed sign-in link to the account
// page, or with the form that has no link in a thread with no text of ours yet, with no model run,
// once per event and the same way on every try, whatever the month has used and whether or not the
// buyer said STOP; ordinary sentences that hold the words reach the model.

import { count, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DELETE_DATA_NO_LINK_TEXT,
  DELETE_DATA_WORDS,
  deleteDataKey,
  registerDeleteCommands,
} from "../src/account/delete-command.js";
import { DELETE_DATA_TEXT, LINKS_PER_HOUR } from "../src/account/service.js";
import { WELCOME_TEXT } from "../src/account/welcome.js";
import type { MessageGate } from "../src/agent/gates.js";
import { ALERTS_OFF_TEXT } from "../src/alerts/wording.js";
import { allowanceGate, WholeMessageCommands } from "../src/billing/allowance.js";
import { MANAGE_PLAN_LIMIT_TEXT } from "../src/billing/wording.js";
import type { Database } from "../src/db/client.js";
import { actions, runs, signinLinks } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { secretPlaceholder } from "../src/secrets/vault.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const LINK = /https:\/\/ambaron\.test\/sign-in-link\/([A-Za-z0-9_-]{43})/;

/** Where a sign-in text holds its link before the outbox puts the link in. */
const PLACEHOLDER = secretPlaceholder("signin_link");

/** Whether a sent text is DELETE_DATA_TEXT with a real link put in. */
function isDeleteText(body: string | undefined): boolean {
  return LINK.test(body ?? "") && (body ?? "").replace(LINK, PLACEHOLDER) === DELETE_DATA_TEXT;
}

/** The last sign-in link texted to a number. */
function lastLink(t: Harness, phone: string): string {
  const token = t.messaging
    .bodies(phone)
    .map((body) => LINK.exec(body)?.[1])
    .filter((found): found is string => found !== undefined)
    .at(-1);
  if (!token) {
    throw new Error("no sign-in link was texted");
  }
  return token;
}

describe("delete my data, texted", () => {
  /** Three texts a month and two of grace, so that a test does not need thirty-five texts. */
  const SMALL = { TEXTS_PER_MONTH_FREE: "3", TEXTS_GRACE_FREE: "2" };

  async function texts(t: Harness, phone: string, bodies: string[]): Promise<void> {
    for (const body of bodies) {
      const result = await t.text(phone, body);
      if (result.status !== "accepted") {
        throw new Error(`a text was not accepted: ${result.status}`);
      }
    }
  }

  async function runCount(t: Harness, phone: string): Promise<number> {
    const scope = await t.scopeFor(phone);
    return (await scope.run((tx) => tx.select({ id: runs.id }).from(runs))).length;
  }

  it("answers each of its words, in any case, with code's text and a sign-in link, and no model run", async () => {
    const t = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(t, phone, ["hello"]);
    const asked = t.model.requests.length;
    const ran = await runCount(t, phone);
    // Three: the chat's limit is three links an hour. Both words, each in another case or spacing.
    for (const words of ["delete my data", " Delete My Data ", "DELETE MY ACCOUNT"]) {
      await texts(t, phone, [words]);
      expect(isDeleteText(t.messaging.bodies(phone).at(-1)), words).toBe(true);
    }
    expect(t.model.requests).toHaveLength(asked);
    expect(await runCount(t, phone)).toBe(ran);
    // Each is a sign-in link of the chat's, recorded as the account service records one.
    const scope = await t.scopeFor(phone);
    const recorded = await scope.run((tx) =>
      tx.select().from(actions).where(sql`${actions.payload}->>'body' = ${DELETE_DATA_TEXT}`),
    );
    expect(recorded).toHaveLength(3);
    for (const row of recorded) {
      expect(row.kind).toBe("signin.link");
      expect(row.status).toBe("sent");
      expect(row.payload).not.toHaveProperty("unasked");
    }
    // The link opens the account page for this buyer, and a fresh session there reaches the page.
    const cookie = await (async () => {
      const tapped = await t.ambaron.http.request(`/sign-in-link/${lastLink(t, phone)}`, {
        method: "POST",
      });
      expect(tapped.headers.get("location")).toBe("/account");
      return String(tapped.headers.get("set-cookie")?.split(";")[0]);
    })();
    const page = await t.ambaron.http.request("/account/delete", { headers: { cookie } });
    expect(await page.text()).toContain('name="confirm"');
  });

  it("lets ordinary sentences that hold the words reach the model", async () => {
    const t = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(t, phone, ["hello"]);
    const sentences = [
      "please delete my data",
      "how do I delete my account?",
      "delete my data and my searches",
      "delete my data.",
      "delete",
    ];
    await texts(t, phone, sentences);
    expect(t.model.requests).toHaveLength(1 + sentences.length);
    expect(t.messaging.bodies(phone).filter((body) => isDeleteText(body))).toEqual([]);
  });

  it("answers a buyer past the allowance and its grace, and does not count against the month", async () => {
    const t = harness(database, { script: replyOnce("ok"), settings: SMALL });
    const phone = newPhone();
    await texts(t, phone, ["text 1", "text 2", "text 3", "text 4", "text 5", "text 6"]);
    const asked = t.model.requests.length;
    const ran = await runCount(t, phone);
    const before = t.messaging.bodies(phone).length;
    await texts(t, phone, ["delete my data"]);
    const after = t.messaging.bodies(phone).slice(before);
    expect(after).toHaveLength(1);
    expect(isDeleteText(after[0])).toBe(true);
    expect(t.model.requests).toHaveLength(asked);
    expect(await runCount(t, phone)).toBe(ran);
  });

  it("answers a buyer who said STOP: it answers their own text", async () => {
    const t = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(t, phone, ["hello", "stop", "delete my data"]);
    const bodies = t.messaging.bodies(phone);
    expect(bodies.slice(0, 2)).toEqual(["ok", ALERTS_OFF_TEXT]);
    expect(isDeleteText(bodies[2])).toBe(true);
    expect(bodies).toHaveLength(3);
  });

  it("is answered after the welcome when it is the buyer's first text of all", async () => {
    const t = harness(database, { script: replyOnce("ok"), welcome: true });
    const phone = newPhone();
    await texts(t, phone, ["delete my data"]);
    const bodies = t.messaging.bodies(phone);
    expect(bodies[0]).toBe(WELCOME_TEXT);
    expect(isDeleteText(bodies[1])).toBe(true);
    expect(bodies).toHaveLength(2);
    expect(t.model.requests).toHaveLength(0);
  });

  it("texts the plan's limit line at the chat's limit on links, and no link", async () => {
    const t = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(t, phone, ["hello"]);
    for (let i = 0; i < LINKS_PER_HOUR; i += 1) {
      await texts(t, phone, ["delete my data"]);
    }
    await texts(t, phone, ["delete my data"]);
    expect(t.messaging.bodies(phone).at(-1)).toBe(MANAGE_PLAN_LIMIT_TEXT);
    expect(t.messaging.bodies(phone).filter((body) => isDeleteText(body))).toHaveLength(
      LINKS_PER_HOUR,
    );
  });

  it("records one text and sends it once when its event is tried a second time", async () => {
    let t: Harness | undefined;
    let tries = 0;
    // The real allowance gate with the real commands, asked once by each try of the runner. The
    // first try dies after the command has recorded and sent its text, as a worker that crashed
    // there would.
    const crashesOnce: MessageGate = {
      name: "the allowance's commands, then a crash on the first try",
      async check(input) {
        if (!t) {
          throw new Error("no app yet");
        }
        const commands = new WholeMessageCommands();
        registerDeleteCommands(commands, { outbox: t.ambaron.outbox, plans: t.ambaron.plans });
        const answer = await allowanceGate({
          outbox: t.ambaron.outbox,
          clock: t.clock,
          config: t.ambaron.config,
          plans: t.ambaron.plans,
          commands,
        }).check(input);
        if (answer !== "handled") {
          return answer;
        }
        tries += 1;
        if (tries === 1) {
          throw new Error("the worker stopped after the command");
        }
        return answer;
      },
    };
    t = harness(database, { script: replyOnce("ok"), gates: [crashesOnce] });
    const phone = newPhone();
    await texts(t, phone, ["hello"]);
    const taken = await t.text(phone, "delete my data");
    if (taken.status !== "accepted") {
      throw new Error("the text was not accepted");
    }
    expect(await t.eventStatus(taken.eventId)).toBe("failed");
    expect(t.messaging.bodies(phone)).toHaveLength(2);
    t.clock.advanceMinutes(1);
    await t.ambaron.runner.processEvent(taken.eventId);
    expect(tries).toBe(2);
    expect(await t.eventStatus(taken.eventId)).toBe("done");
    const bodies = t.messaging.bodies(phone);
    expect(bodies).toHaveLength(2);
    expect(isDeleteText(bodies[1])).toBe(true);
    const scope = await t.scopeFor(phone);
    const keyed = await scope.run((tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.idempotencyKey, deleteDataKey(taken.eventId))),
    );
    expect(keyed).toHaveLength(1);
    const links = await systemRun(t.ambaron.db, (tx) =>
      tx
        .select({ total: count() })
        .from(signinLinks)
        .where(eq(signinLinks.customerId, scope.customerId)),
    );
    expect(links[0]?.total).toBe(1);
    expect(t.model.requests).toHaveLength(1);
  });

  /** The actions recorded under the event's key, as the buyer's scope sees them. */
  async function keyed(t: Harness, phone: string, eventId: string) {
    const scope = await t.scopeFor(phone);
    return scope.run((tx) =>
      tx
        .select()
        .from(actions)
        .where(eq(actions.idempotencyKey, deleteDataKey(eventId))),
    );
  }

  /** The buyer's sign-in links, as the owner sees them. */
  async function links(t: Harness, phone: string): Promise<number> {
    const scope = await t.scopeFor(phone);
    const [row] = await systemRun(t.ambaron.db, (tx) =>
      tx
        .select({ total: count() })
        .from(signinLinks)
        .where(eq(signinLinks.customerId, scope.customerId)),
    );
    return row?.total ?? 0;
  }

  it("answers a known buyer's first text in a new thread with the form that has no link, and no model run", async () => {
    const t = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(t, phone, ["hello"]);
    const asked = t.model.requests.length;
    const taken = await t.text(phone, "delete my data", { channel: "sms" });
    if (taken.status !== "accepted") {
      throw new Error("the text was not accepted");
    }
    expect(await t.eventStatus(taken.eventId)).toBe("done");
    expect(t.messaging.bodies(phone)).toEqual(["ok", DELETE_DATA_NO_LINK_TEXT]);
    expect(DELETE_DATA_NO_LINK_TEXT).not.toMatch(/https?:|\.ai|\.com|\//);
    expect(t.model.requests).toHaveLength(asked);
    const recorded = await keyed(t, phone, taken.eventId);
    expect(recorded.map((row) => [row.kind, row.status])).toEqual([["message.send", "sent"]]);
    expect(await links(t, phone)).toBe(0);
    // Once that text is in the thread, the words once more get the link, as it says.
    await t.text(phone, "delete my data", { channel: "sms" });
    expect(isDeleteText(t.messaging.bodies(phone).at(-1))).toBe(true);
    expect(t.model.requests).toHaveLength(asked);
  });

  /**
   * A gate that asks the app's own allowance gate with the real commands, and fails the first try
   * of an event the command handled, after the command, as a worker that stopped there would.
   */
  function crashingAfterTheCommand(
    get: () => Harness | undefined,
  ): MessageGate & { tries: number } {
    const gate = {
      name: "the allowance's commands, then a crash on the first try",
      tries: 0,
      async check(input: Parameters<MessageGate["check"]>[0]) {
        const t = get();
        if (!t) {
          throw new Error("no app yet");
        }
        const commands = new WholeMessageCommands();
        registerDeleteCommands(commands, { outbox: t.ambaron.outbox, plans: t.ambaron.plans });
        const answer = await allowanceGate({
          outbox: t.ambaron.outbox,
          clock: t.clock,
          config: t.ambaron.config,
          plans: t.ambaron.plans,
          commands,
        }).check(input);
        if (answer !== "handled") {
          return answer;
        }
        gate.tries += 1;
        if (gate.tries === 1) {
          throw new Error("the worker stopped after the command");
        }
        return answer;
      },
    };
    return gate;
  }

  it("keeps the form with no link on a retry, after the first try sent it and the thread changed", async () => {
    let t: Harness | undefined;
    const gate = crashingAfterTheCommand(() => t);
    t = harness(database, { script: replyOnce("ok"), gates: [gate] });
    const phone = newPhone();
    await texts(t, phone, ["hello"]);
    const taken = await t.text(phone, "delete my data", { channel: "sms" });
    if (taken.status !== "accepted") {
      throw new Error("the text was not accepted");
    }
    expect(await t.eventStatus(taken.eventId)).toBe("failed");
    // The first try's text is now in the new thread, so a link could follow it there: the
    // retry still answers from what the first try recorded, and sends nothing more.
    t.clock.advanceMinutes(1);
    await t.ambaron.runner.processEvent(taken.eventId);
    expect(gate.tries).toBe(2);
    expect(await t.eventStatus(taken.eventId)).toBe("done");
    expect(t.messaging.bodies(phone)).toEqual(["ok", DELETE_DATA_NO_LINK_TEXT]);
    expect(await keyed(t, phone, taken.eventId)).toHaveLength(1);
    expect(await links(t, phone)).toBe(0);
    expect(t.model.requests).toHaveLength(1);
  });

  it("sends the recorded link once on a retry when the first try stopped before sending it", async () => {
    const t = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(t, phone, ["hello"]);
    const real = t.ambaron.outbox.dispatch.bind(t.ambaron.outbox);
    const stopped = vi
      .spyOn(t.ambaron.outbox, "dispatch")
      .mockImplementationOnce(async () => {
        throw new Error("the worker stopped before sending");
      })
      .mockImplementation(real);
    const taken = await t.text(phone, "delete my data");
    if (taken.status !== "accepted") {
      throw new Error("the text was not accepted");
    }
    expect(await t.eventStatus(taken.eventId)).toBe("failed");
    expect((await keyed(t, phone, taken.eventId)).map((row) => row.status)).toEqual(["approved"]);
    expect(t.messaging.bodies(phone)).toEqual(["ok"]);
    t.clock.advanceMinutes(1);
    await t.ambaron.runner.processEvent(taken.eventId);
    stopped.mockRestore();
    expect(await t.eventStatus(taken.eventId)).toBe("done");
    const bodies = t.messaging.bodies(phone);
    expect(bodies).toHaveLength(2);
    expect(isDeleteText(bodies[1])).toBe(true);
    expect(await links(t, phone)).toBe(1);
    expect(t.model.requests).toHaveLength(1);
  });

  it("fails the try while its text is in another worker's hands, and sends nothing twice", async () => {
    const t = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(t, phone, ["hello"]);
    const real = t.ambaron.outbox.dispatch.bind(t.ambaron.outbox);
    let held: string | undefined;
    // The first dispatch of the command's link finds it claimed by another worker: the stored
    // action is "sending", and this worker's dispatch has nothing to claim.
    const elsewhere = vi
      .spyOn(t.ambaron.outbox, "dispatch")
      .mockImplementation(async (scope, id) => {
        const [row] = await systemRun(t.ambaron.db, (tx) =>
          tx.select().from(actions).where(eq(actions.id, id)),
        );
        if (held === undefined && row?.kind === "signin.link") {
          held = id;
          await systemRun(t.ambaron.db, (tx) =>
            tx.update(actions).set({ status: "sending" }).where(eq(actions.id, id)),
          );
          return { status: "skipped" };
        }
        return real(scope, id);
      });
    const taken = await t.text(phone, "delete my data");
    if (taken.status !== "accepted") {
      throw new Error("the text was not accepted");
    }
    expect(await t.eventStatus(taken.eventId)).toBe("failed");
    expect(t.messaging.bodies(phone)).toEqual(["ok"]);
    expect(t.model.requests).toHaveLength(1);
    // The other worker's send settles; the retry finds it and sends nothing more.
    await systemRun(t.ambaron.db, (tx) =>
      tx
        .update(actions)
        .set({ status: "sent" })
        .where(eq(actions.id, String(held))),
    );
    t.clock.advanceMinutes(1);
    await t.ambaron.runner.processEvent(taken.eventId);
    elsewhere.mockRestore();
    expect(await t.eventStatus(taken.eventId)).toBe("done");
    expect(t.messaging.bodies(phone)).toEqual(["ok"]);
    expect(await keyed(t, phone, taken.eventId)).toHaveLength(1);
    expect(await links(t, phone)).toBe(1);
    expect(t.model.requests).toHaveLength(1);
  });

  it("keys its text from the event's id", () => {
    expect(deleteDataKey("event-1")).toBe(deleteDataKey("event-1"));
    expect(deleteDataKey("event-1")).not.toBe(deleteDataKey("event-2"));
    expect(DELETE_DATA_WORDS).toEqual(["delete my data", "delete my account"]);
  });
});
