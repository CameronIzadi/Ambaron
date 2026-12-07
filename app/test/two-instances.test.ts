import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { lastSaid, type ModelRequest, type ModelResponse } from "../src/agent/model.js";
import { call, type Script, ScriptedModel } from "../src/agent/models/scripted.js";
import { type Ambaron, createAmbaron } from "../src/app.js";
import type { FakeMessaging } from "../src/channels/fake.js";
import { loadConfig } from "../src/config.js";
import { ManualClock } from "../src/core/clock.js";
import { createDatabase, type Database } from "../src/db/client.js";
import { events, runs } from "../src/db/schema.js";
import { systemRun } from "../src/db/scope.js";
import { POLL_HEAD_START_SECONDS, STALE_CLAIM_MINUTES } from "../src/events/router.js";
import { Vault } from "../src/secrets/vault.js";
import { freshDatabase, newPhone, startedBy } from "./helpers.js";

// The overlap of a deploy: two servers built as the server builds itself (`background`), on
// one database, each with its own model, its own stand-in texting and its own worker pool,
// and one clock between them. On PGlite the two share its one connection; through
// `npm run test:postgres` each has its own pool of real connections to the one database, as
// two processes have.

let database: Database;
/** Server B's own connections. The same handle as `database` on PGlite, which has one connection. */
let databaseOfB: Database;
beforeAll(async () => {
  const made = await freshDatabase();
  database = made;
  databaseOfB = made.url ? createDatabase({ url: made.url }) : made;
});
afterAll(async () => {
  if (databaseOfB !== database) {
    await databaseOfB.close();
  }
  await database.close();
});

/** A promise and the function that settles it. */
function gate(): { opened: Promise<void>; open(): void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

async function until(condition: () => Promise<boolean> | boolean, what: string): Promise<void> {
  // A minute: on a busy machine a real server answers slowly, and a wait that gives up
  // early fails a test whose code is right.
  for (let tries = 0; tries < 2_400; tries += 1) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting until ${what}`);
}

/** Answers each run once, with the buyer's words that started it. */
const echo = (request: ModelRequest): ModelResponse =>
  lastSaid(request)?.role === "tool"
    ? { toolCalls: [] }
    : {
        toolCalls: [
          call("reply_to_customer", { text: `Re: ${startedBy(request)}`, finished: true }),
        ],
      };

/** Like echo, but its first answer waits until the gate opens: a run blocked in the model. */
function heldEcho(held: { opened: Promise<void> }): Script {
  let first = true;
  return async (request) => {
    if (first && lastSaid(request)?.role !== "tool") {
      first = false;
      await held.opened;
    }
    return echo(request);
  };
}

interface Server {
  name: string;
  ambaron: Ambaron;
  model: ScriptedModel;
  messaging: FakeMessaging;
}

/** Every text either server sent, in the order they went out. */
let sent: { server: string; to: string; body: string }[] = [];
/** Every line either server logged. The tests expect none. */
let logged: string[] = [];
let built: Server[] = [];
let gates: { open(): void }[] = [];

let textCounter = 0;

/** Two servers on the test database, as during a deploy, sharing one clock and one vault key. */
function twoServers(scripts: { a: Script; b: Script }): {
  a: Server;
  b: Server;
  clock: ManualClock;
} {
  const clock = new ManualClock();
  // Both servers have the same AMBARON_VAULT_KEY in production.
  const vault = Vault.ephemeral();
  const config = loadConfig({
    AMBARON_ENV: "test",
    PUBLIC_BASE_URL: "https://ambaron.test",
    SIGNUP_REQUIRED: "off",
    CONTACT_CARD: "off",
    MODEL_TALK: "gpt-6.1-sol",
    QUEUE_WORKERS: "4",
  } as NodeJS.ProcessEnv);
  const make = (name: string, script: Script): Server => {
    const model = new ScriptedModel(script);
    const ambaron = createAmbaron(config, {
      database: name === "B" ? databaseOfB : database,
      model,
      clock,
      vault,
      // As in the test harness: the scripted model answers a first text itself.
      nothingSaidLine: false,
      welcome: false,
      // Every buyer here may text Ambaron (src/account/members-gate.ts).
      mayTextFor: async () => true,
      background: {
        pollEveryMs: 10,
        housekeepingEveryMs: 60_000,
        log: (line) => logged.push(`${name}: ${line}`),
      },
    });
    if (!ambaron.fakes || !ambaron.pool) {
      throw new Error("expected the stand-in providers and a worker pool");
    }
    const { messaging } = ambaron.fakes;
    messaging.whileSending = async (message) => {
      sent.push({ server: name, to: message.to, body: message.body });
    };
    const server = { name, ambaron, model, messaging };
    built.push(server);
    return server;
  };
  return { a: make("A", scripts.a), b: make("B", scripts.b), clock };
}

afterEach(async () => {
  for (const held of gates) {
    held.open();
  }
  await Promise.all(built.map((server) => server.ambaron.stop(5_000)));
  await Promise.all(built.map((server) => server.ambaron.pool?.idle()));
  built = [];
  gates = [];
  sent = [];
  logged = [];
});

/** A text from a buyer, delivered to one server as the texting provider would. */
async function deliver(server: Server, from: string, body: string) {
  textCounter += 1;
  const result = await server.ambaron.router.ingestExternal({
    type: "message.received",
    source: "test",
    externalId: `two-instances-${textCounter}`,
    channel: "imessage",
    from,
    body,
  });
  if (result.status !== "accepted") {
    throw new Error("expected the text to be accepted");
  }
  return result;
}

async function eventRow(eventId: string) {
  const [row] = await systemRun(database.db, (tx) =>
    tx.select().from(events).where(eq(events.id, eventId)),
  );
  return row;
}

async function runsOf(eventId: string): Promise<number> {
  const found = await systemRun(database.db, (tx) =>
    tx.select({ id: runs.id }).from(runs).where(eq(runs.eventId, eventId)),
  );
  return found.length;
}

/** Waits until the server's pool has finished looks that began after this call. */
async function pollsPass(server: Server, looks = 3): Promise<void> {
  const pool = server.ambaron.pool;
  if (!pool) {
    throw new Error("expected a worker pool");
  }
  const from = pool.polls;
  await until(() => pool.polls >= from + looks, `${server.name} has looked ${looks} more times`);
}

describe("two servers on one database", () => {
  it("runs every buyer's texts once, in order, whichever server each was delivered to", async () => {
    const { a, b, clock } = twoServers({ a: echo, b: echo });
    a.ambaron.start();
    b.ambaron.start();
    const buyers = [newPhone(), newPhone(), newPhone()];
    const eventIds: string[] = [];
    let turn = 0;
    for (let text = 0; text < 3; text += 1) {
      for (const phone of buyers) {
        const server = turn % 2 === 0 ? a : b;
        turn += 1;
        eventIds.push((await deliver(server, phone, `text ${text}`)).eventId);
      }
    }
    // Past the head start, so each server's poll may also pick up what the other stored.
    clock.advanceMinutes(1);
    await until(async () => {
      const rows = await systemRun(database.db, (tx) =>
        tx.select({ status: events.status }).from(events).where(inArray(events.id, eventIds)),
      );
      return rows.length === eventIds.length && rows.every((row) => row.status === "done");
    }, "every event is done");
    await Promise.all([a.ambaron.pool?.idle(), b.ambaron.pool?.idle()]);

    for (const eventId of eventIds) {
      expect(await runsOf(eventId)).toBe(1);
      expect((await eventRow(eventId))?.attempts).toBe(1);
    }
    expect(sent).toHaveLength(eventIds.length);
    for (const phone of buyers) {
      expect(sent.filter((entry) => entry.to === phone).map((entry) => entry.body)).toEqual([
        "Re: text 0",
        "Re: text 1",
        "Re: text 2",
      ]);
    }
    expect(logged).toEqual([]);
  });

  it("runs a text whose job was lost on the server that stored it, from the other server's poll, after the head start", async () => {
    const { a, b, clock } = twoServers({ a: echo, b: echo });
    // A stores the text and dies before its job is noted: A never polls, and its queue forgets.
    const lost = a.ambaron.pool;
    if (!lost) {
      throw new Error("expected a worker pool");
    }
    lost.enqueue = async () => {};
    b.ambaron.start();
    const phone = newPhone();
    const { eventId } = await deliver(a, phone, "anything under 20k?");

    // Within the head start B leaves it to A.
    await pollsPass(b);
    expect(await eventRow(eventId)).toMatchObject({ status: "received", attempts: 0 });
    expect(await runsOf(eventId)).toBe(0);

    clock.advanceMinutes((POLL_HEAD_START_SECONDS + 1) / 60);
    await until(async () => (await eventRow(eventId))?.status === "done", "B has run the event");
    await b.ambaron.pool?.idle();
    expect(await eventRow(eventId)).toMatchObject({ status: "done", attempts: 1 });
    expect(await runsOf(eventId)).toBe(1);
    expect(sent).toEqual([{ server: "B", to: phone, body: "Re: anything under 20k?" }]);
    expect(logged).toEqual([]);
  });

  it("lets go of a run at the deadline of a graceful stop, and the other server finishes it", async () => {
    const held = gate();
    gates.push(held);
    const { a, b, clock } = twoServers({ a: heldEcho(held), b: echo });
    a.ambaron.start();
    b.ambaron.start();
    const phone = newPhone();
    const { eventId } = await deliver(a, phone, "is the blue one still there?");
    await until(() => a.model.requests.length === 1, "A's run waits on the model");

    expect(await a.ambaron.stop(50)).toEqual({
      stillRunning: 1,
      released: 1,
      kept: 0,
      housekeepingCutOff: false,
    });
    expect(a.ambaron.stopping()).toBe(true);
    expect(await eventRow(eventId)).toMatchObject({ status: "received", attempts: 1 });

    clock.advanceMinutes((POLL_HEAD_START_SECONDS + 1) / 60);
    await until(async () => (await eventRow(eventId))?.status === "done", "B has run the event");
    await b.ambaron.pool?.idle();
    expect(await eventRow(eventId)).toMatchObject({ status: "done", attempts: 2 });
    expect(sent).toEqual([{ server: "B", to: phone, body: "Re: is the blue one still there?" }]);

    // A's run, let go of at last, finds its claim gone and changes nothing.
    held.open();
    await a.ambaron.pool?.idle();
    expect(await eventRow(eventId)).toMatchObject({ status: "done", attempts: 2 });
    expect(await runsOf(eventId)).toBe(2);
    expect(sent).toHaveLength(1);
    expect(a.messaging.sent).toHaveLength(0);
    expect(logged).toEqual([]);
  });

  it("finishes the event a stopping server holds, and leaves the buyer's next one to the other server", async () => {
    const held = gate();
    gates.push(held);
    const { a, b, clock } = twoServers({ a: heldEcho(held), b: echo });
    a.ambaron.start();
    b.ambaron.start();
    const phone = newPhone();
    const first = await deliver(a, phone, "one");
    await until(() => a.model.requests.length === 1, "A's run waits on the model");
    const second = await deliver(a, phone, "two");

    const stopping = a.ambaron.stop(5_000);
    held.open();
    expect(await stopping).toEqual({
      stillRunning: 0,
      released: 0,
      kept: 0,
      housekeepingCutOff: false,
    });
    expect(await eventRow(first.eventId)).toMatchObject({ status: "done", attempts: 1 });
    expect(await eventRow(second.eventId)).toMatchObject({ status: "received", attempts: 0 });

    clock.advanceMinutes((POLL_HEAD_START_SECONDS + 1) / 60);
    await until(
      async () => (await eventRow(second.eventId))?.status === "done",
      "B has run the second event",
    );
    await b.ambaron.pool?.idle();
    expect(sent).toEqual([
      { server: "A", to: phone, body: "Re: one" },
      { server: "B", to: phone, body: "Re: two" },
    ]);
    expect(await runsOf(second.eventId)).toBe(1);
    expect(logged).toEqual([]);
  });

  it("takes over a crashed server's run only once its claim is stale", async () => {
    const held = gate();
    gates.push(held);
    const { a, b, clock } = twoServers({ a: heldEcho(held), b: echo });
    // A is never started: it takes the text, its job runs, and then it is as good as dead.
    b.ambaron.start();
    const phone = newPhone();
    const { eventId } = await deliver(a, phone, "call me about the RAV4");
    await until(() => a.model.requests.length === 1, "A's run waits on the model");

    await pollsPass(b);
    clock.advanceMinutes(STALE_CLAIM_MINUTES - 1);
    await pollsPass(b);
    expect(await eventRow(eventId)).toMatchObject({ status: "processing", attempts: 1 });
    expect(b.model.requests).toHaveLength(0);

    clock.advanceMinutes(2);
    await until(async () => (await eventRow(eventId))?.status === "done", "B has taken it over");
    await b.ambaron.pool?.idle();
    expect(await eventRow(eventId)).toMatchObject({ status: "done", attempts: 2 });
    expect(sent).toEqual([{ server: "B", to: phone, body: "Re: call me about the RAV4" }]);

    held.open();
    await a.ambaron.pool?.idle();
    expect(await eventRow(eventId)).toMatchObject({ status: "done", attempts: 2 });
    expect(sent).toHaveLength(1);
    expect(logged).toEqual([]);
  });

  it("answers the texting route before the run has finished", async () => {
    const held = gate();
    gates.push(held);
    const { a } = twoServers({ a: heldEcho(held), b: echo });
    a.ambaron.start();
    const phone = newPhone();
    // Were the route held for the run, this would wait on the model for ever and the test
    // would time out.
    const response = await a.ambaron.http.request("/dev/text", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: phone, body: "what about the CX-5?", externalId: "route-1" }),
    });
    expect(response.status).toBe(200);
    const answer = (await response.json()) as { status: string; eventId: string };
    expect(answer.status).toBe("accepted");
    expect(["received", "processing"]).toContain((await eventRow(answer.eventId))?.status);
    await until(() => a.model.requests.length === 1, "the run waits on the model");
    expect(await eventRow(answer.eventId)).toMatchObject({ status: "processing" });
    expect(sent).toEqual([]);

    held.open();
    await until(async () => (await eventRow(answer.eventId))?.status === "done", "the run ends");
    await a.ambaron.pool?.idle();
    expect(sent).toEqual([{ server: "A", to: phone, body: "Re: what about the CX-5?" }]);
    expect(logged).toEqual([]);
  });

  it("answers a webhook's ingest before the run has finished", async () => {
    const held = gate();
    gates.push(held);
    const { a } = twoServers({ a: heldEcho(held), b: echo });
    a.ambaron.start();
    const phone = newPhone();
    const { eventId } = await deliver(a, phone, "and the grey CR-V?");
    await until(() => a.model.requests.length === 1, "the run waits on the model");
    expect(await eventRow(eventId)).toMatchObject({ status: "processing" });
    expect(sent).toEqual([]);

    held.open();
    await until(async () => (await eventRow(eventId))?.status === "done", "the run ends");
    await a.ambaron.pool?.idle();
    expect(sent).toEqual([{ server: "A", to: phone, body: "Re: and the grey CR-V?" }]);
    expect(logged).toEqual([]);
  });
});
