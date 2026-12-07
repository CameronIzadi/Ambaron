import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WELCOME_TEXT } from "../src/account/welcome.js";
import { createAmbaron } from "../src/app.js";
import { FakeMessaging } from "../src/channels/fake.js";
import { loadConfig } from "../src/config.js";
import type { Database } from "../src/db/client.js";
import { freshDatabase, newPhone } from "./helpers.js";

let database: Database;
beforeAll(async () => {
  database = await freshDatabase();
});
afterAll(async () => {
  await database.close();
});

const devConfig = () =>
  loadConfig({ AMBARON_ENV: "development", SIGNUP_REQUIRED: "off" } as NodeJS.ProcessEnv);
const productionConfig = () =>
  loadConfig({
    AMBARON_ENV: "production",
    BUYER_MAIL: "ses",
    SES_REGION: "us-east-1",
    SES_ACCESS_KEY_ID: "AKIAUNUSEDUNUSED0000",
    SES_SECRET_ACCESS_KEY: "unused-secret",
    BUYER_MAIL_FROM: "signin@example.org",
    ALERT_MAIL_POSTAL_ADDRESS: "100 Example Street, Miami, FL 33101",
    DATABASE_URL: "postgres://unused",
    AMBARON_VAULT_KEY: Buffer.alloc(32, 7).toString("base64"),
    OPENAI_API_KEY: "unused",
    CLIENT_ADDRESS_HEADER: "true-client-ip",
    PUBLIC_BASE_URL: "https://ambaron.test",
  } as NodeJS.ProcessEnv);

describe("web server", () => {
  it("answers the health check", async () => {
    const ambaron = createAmbaron(devConfig(), { database, mayTextFor: async () => true });
    const response = await ambaron.http.request("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("runs a text end to end through the development endpoints, with the demo model", async () => {
    const ambaron = createAmbaron(devConfig(), { database, mayTextFor: async () => true });
    const phone = newPhone();
    const sent = await ambaron.http.request("/dev/text", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: phone, body: "Hi, I'm Maya" }),
    });
    expect(sent.status).toBe(200);
    const taken = (await sent.json()) as { status: string; customerId: string };
    expect(taken.status).toBe("accepted");

    const outbox = (await (await ambaron.http.request("/dev/outbox")).json()) as {
      texts: { to: string; body: string }[];
    };
    expect(Object.keys(outbox)).toEqual(["texts"]);
    // Code's welcome opens the thread, and the demo model answers what the buyer said.
    expect(outbox.texts).toEqual([
      { to: phone, channel: "imessage", body: WELCOME_TEXT },
      { to: phone, channel: "imessage", body: "Nice to meet you, Maya. What can I do for you?" },
    ]);

    const reported = await ambaron.http.request("/dev/outside-report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        customerId: taken.customerId,
        summary: "Your order has shipped and should arrive on Thursday.",
      }),
    });
    expect(reported.status).toBe(200);
    expect(((await reported.json()) as { status: string }).status).toBe("accepted");
    const after = (await (await ambaron.http.request("/dev/outbox")).json()) as {
      texts: { body: string }[];
    };
    expect(after.texts.at(-1)?.body).toBe("Your order has shipped and should arrive on Thursday.");
  });

  it("lets the stand-in hear each development text once: a replayed message id does not lift its opt-out block", async () => {
    const ambaron = createAmbaron(devConfig(), { database, mayTextFor: async () => true });
    const messaging = ambaron.fakes?.messaging as FakeMessaging;
    const phone = newPhone();
    const deliver = () =>
      ambaron.http.request("/dev/text", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: phone, body: "hello", externalId: "dev-replay-1" }),
      });
    messaging.optOutAtProvider(phone);
    const first = await deliver();
    expect(((await first.json()) as { status: string }).status).toBe("accepted");
    // The new message lifted the block, as the provider would.
    expect(messaging.optedOutAtProvider.has(phone)).toBe(false);
    // The buyer opts out at the provider again; a replay of the same message is a duplicate,
    // and lifts nothing.
    messaging.optOutAtProvider(phone);
    const replay = await deliver();
    expect(((await replay.json()) as { status: string }).status).toBe("duplicate");
    expect(messaging.optedOutAtProvider.has(phone)).toBe(true);
  });

  it("rejects a malformed report on the development endpoint", async () => {
    const ambaron = createAmbaron(devConfig(), { database, mayTextFor: async () => true });
    for (const body of ["not json", JSON.stringify({ summary: "no customer" })]) {
      const response = await ambaron.http.request("/dev/outside-report", { method: "POST", body });
      expect(response.status, body).toBe(400);
    }
    // A customer id that is not an id is refused before anything is stored.
    const response = await ambaron.http.request("/dev/outside-report", {
      method: "POST",
      body: JSON.stringify({ customerId: "nobody", summary: "hello" }),
    });
    expect(response.status).toBe(400);
  });

  it("rejects a malformed development request", async () => {
    const ambaron = createAmbaron(devConfig(), { database, mayTextFor: async () => true });
    const response = await ambaron.http.request("/dev/text", { method: "POST", body: "not json" });
    expect(response.status).toBe(400);
  });

  it("refuses to start in production on stand-in providers", () => {
    expect(() => createAmbaron(productionConfig(), { database })).toThrow(
      /needs a real texting provider/,
    );
  });

  it("has no development endpoints in production", async () => {
    const ambaron = createAmbaron(productionConfig(), {
      database,
      adapters: { messaging: new FakeMessaging() },
    });
    expect((await ambaron.http.request("/dev/outbox")).status).toBe(404);
    expect((await ambaron.http.request("/dev/text", { method: "POST" })).status).toBe(404);
    expect((await ambaron.http.request("/dev/outside-report", { method: "POST" })).status).toBe(
      404,
    );
    expect((await ambaron.http.request("/health")).status).toBe(200);
  });
});
