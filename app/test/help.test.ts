// The fixed answer to HELP (docs/account.md, "The answer to HELP"): a buyer whose whole message is
// a help word is answered by code in fixed words, with no model run, once per event, whatever their
// month has used and whether or not they said STOP.

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HELP_WORDS, helpGate, helpKey, helpText, siteForText } from "../src/account/help.js";
import { WELCOME_TEXT } from "../src/account/welcome.js";
import type { MessageGate } from "../src/agent/gates.js";
import { ALERTS_OFF_TEXT } from "../src/alerts/wording.js";
import { textsRunSince } from "../src/billing/meter.js";
import type { Database } from "../src/db/client.js";
import { actions, runs } from "../src/db/schema.js";
import { freshDatabase, type Harness, harness, newPhone, replyOnce } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

/** The harness's own PUBLIC_BASE_URL. */
const HELP = helpText("https://ambaron.test");

/** Three texts a month and two of grace, so that a test does not need thirty-five texts. */
const SMALL = { TEXTS_PER_MONTH_FREE: "3", TEXTS_GRACE_FREE: "2" };

async function texts(h: Harness, phone: string, bodies: string[]): Promise<void> {
  for (const body of bodies) {
    const result = await h.text(phone, body);
    if (result.status !== "accepted") {
      throw new Error(`a text was not accepted: ${result.status}`);
    }
  }
}

async function runCount(h: Harness, phone: string): Promise<number> {
  const scope = await h.scopeFor(phone);
  return (await scope.run((tx) => tx.select({ id: runs.id }).from(runs))).length;
}

/** The buyer's recorded texts in the help answer's words. */
async function helpActions(h: Harness, phone: string, body = HELP) {
  const scope = await h.scopeFor(phone);
  return scope.run((tx) =>
    tx.select().from(actions).where(sql`${actions.payload}->>'body' = ${body}`),
  );
}

describe("the answer to HELP", () => {
  it("answers help, HELP, ' Help ' and info with the fixed text, and asks no model", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(h, phone, ["hello"]);
    const asked = h.model.requests.length;
    const ran = await runCount(h, phone);
    for (const word of ["help", "HELP", " Help ", "info", "\tInfo\n"]) {
      await texts(h, phone, [word]);
      expect(h.messaging.bodies(phone).at(-1), word).toBe(HELP);
    }
    expect(h.model.requests).toHaveLength(asked);
    expect(await runCount(h, phone)).toBe(ran);
    expect(h.messaging.bodies(phone)).toEqual(["ok", HELP, HELP, HELP, HELP, HELP]);
    // It answers the buyer's own word, so it is not an unasked text and the day's cap does not
    // count it.
    const recorded = await helpActions(h, phone);
    expect(recorded).toHaveLength(5);
    for (const row of recorded) {
      expect(row.status).toBe("sent");
      expect(row.kind).toBe("message.send");
      expect(row.payload).not.toHaveProperty("unasked");
    }
  });

  it("compares the whole message and parses nothing: a longer text goes to the model", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(h, phone, ["help me find a car", "info on the CR-V?", "helpp", "STOP help"]);
    expect(h.messaging.bodies(phone).filter((body) => body === HELP)).toEqual([]);
    expect(h.model.requests).toHaveLength(4);
    expect(HELP_WORDS).toEqual(["help", "info"]);
  });

  it("records the answer once and sends it once when the event is run twice", async () => {
    let h: Harness | undefined;
    const twice: MessageGate = {
      name: "help, asked twice",
      async check(input) {
        if (!h) {
          throw new Error("no app yet");
        }
        const gate = helpGate({
          outbox: h.ambaron.outbox,
          clock: h.clock,
          config: h.ambaron.config,
        });
        await gate.check(input);
        return gate.check(input);
      },
    };
    h = harness(database, { script: replyOnce("ok"), gates: [twice] });
    const phone = newPhone();
    await texts(h, phone, ["help"]);
    expect(h.messaging.bodies(phone)).toEqual([HELP]);
    const recorded = await helpActions(h, phone);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.idempotencyKey).toMatch(/^[0-9a-f]{40}$/);
    expect(h.model.requests).toHaveLength(0);
  });

  it("keys the answer from the event's id", () => {
    expect(helpKey("event-1")).toBe(helpKey("event-1"));
    expect(helpKey("event-1")).not.toBe(helpKey("event-2"));
  });

  it("answers a buyer past the allowance and its grace, and does not count against the month", async () => {
    const h = harness(database, { script: replyOnce("ok"), settings: SMALL });
    const phone = newPhone();
    // Five texts reach the model; the sixth is past the grace and gets the allowance's line.
    await texts(h, phone, ["text 1", "text 2", "text 3", "text 4", "text 5", "text 6"]);
    const scope = await h.scopeFor(phone);
    const counted = await scope.run((tx) => textsRunSince(tx, { since: new Date(0) }));
    const asked = h.model.requests.length;
    const ran = await runCount(h, phone);
    const before = h.messaging.bodies(phone).length;

    await texts(h, phone, ["help"]);
    expect(h.messaging.bodies(phone).slice(before)).toEqual([HELP]);
    expect(h.model.requests).toHaveLength(asked);
    expect(await runCount(h, phone)).toBe(ran);
    expect(await scope.run((tx) => textsRunSince(tx, { since: new Date(0) }))).toBe(counted);
  });

  it("answers a buyer who said STOP", async () => {
    const h = harness(database, { script: replyOnce("ok") });
    const phone = newPhone();
    await texts(h, phone, ["hello", "stop", "help"]);
    expect(h.messaging.bodies(phone)).toEqual(["ok", ALERTS_OFF_TEXT, HELP]);
  });

  it("names the site from PUBLIC_BASE_URL, host and path only, never a typed address", async () => {
    const h = harness(database, {
      script: replyOnce("ok"),
      settings: { PUBLIC_BASE_URL: "https://cars.example.test/start/" },
    });
    const phone = newPhone();
    await texts(h, phone, ["hello", "help"]);
    const said = h.messaging.bodies(phone).at(-1) ?? "";
    expect(said).toBe(helpText("https://cars.example.test/start/"));
    expect(said.endsWith(" Terms and privacy: cars.example.test/start/terms")).toBe(true);
    expect(said).not.toContain("https://");
    expect(said).not.toContain("ambaron.test");

    expect(siteForText("https://ambaron.ai")).toBe("ambaron.ai");
    expect(siteForText("https://ambaron.ai/")).toBe("ambaron.ai");
    expect(siteForText("http://localhost:3000")).toBe("localhost:3000");
    expect(HELP).toBe(
      "Ambaron here, the AI advocate for car buyers. Text me the car you want and I'll watch the listings and text you matches. Message frequency varies. Message and data rates may apply. Reply STOP to stop. Terms and privacy: ambaron.test/terms",
    );
  });

  it("comes after the welcome: a first text of HELP gets the welcome and then this", async () => {
    const h = harness(database, { script: replyOnce("ok"), welcome: true });
    const phone = newPhone();
    await texts(h, phone, ["HELP"]);
    expect(h.messaging.bodies(phone)).toEqual([WELCOME_TEXT, HELP]);
    expect(h.model.requests).toHaveLength(0);
    // A first text of STOP is still the opt-out gate's alone: no welcome and no help.
    const other = newPhone();
    await texts(h, other, ["stop"]);
    expect(h.messaging.bodies(other)).toEqual([ALERTS_OFF_TEXT]);
  });
});
